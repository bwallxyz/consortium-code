/**
 * Consortium Session Bridge
 *
 * Connects OpenCode's in-memory Bus / SyncEvent event system to Consortium's
 * real-time Socket.IO session relay with E2E encryption.
 *
 * The bridge is intentionally a plain TypeScript class (not an Effect service)
 * so it can be instantiated from both Effect-based OpenCode internals and
 * vanilla async code in the CLI entry-point.
 *
 * Protocol parity: every Socket.IO event name, payload shape, and encryption
 * step mirrors the behaviour of `packages/consortium-cli/src/api/apiSession.ts`
 * so that the Consortium web/mobile clients see no difference between this
 * bridge and the existing CLI adapter.
 *
 * @module consortium/bridge
 */

import { io, type Socket } from "socket.io-client"
import { randomUUID } from "node:crypto"
import {
  encrypt,
  decrypt,
  encodeBase64,
  decodeBase64,
  type EncryptionVariant,
} from "./encryption"
import type {
  ACPMessageData,
  ConsortiumBridgeOptions,
  ConsortiumUserMessage,
  ServerUpdate,
} from "./types"

// ---------------------------------------------------------------------------
// Logging helper — thin wrapper so we can easily swap in OpenCode's Log later.
// ---------------------------------------------------------------------------

import { appendFileSync } from "node:fs"
import { join } from "node:path"

const DEBUG = !!process.env.DEBUG
const LOG_PATH = join(process.env.CONSORTIUM_HOME_DIR ?? join(process.env.HOME ?? "/tmp", ".consortium"), "logs", "bridge.log")

function log(level: "debug" | "info" | "warn" | "error", msg: string, data?: unknown) {
  if (level === "debug" && !DEBUG) return
  const prefix = `[${new Date().toISOString()}] [ConsortiumBridge] [${level.toUpperCase()}]`
  const line = data !== undefined ? `${prefix} ${msg} ${JSON.stringify(data)}` : `${prefix} ${msg}`
  try { appendFileSync(LOG_PATH, line + "\n") } catch {}
}

// ---------------------------------------------------------------------------
// ConsortiumBridge
// ---------------------------------------------------------------------------

export class ConsortiumBridge {
  // -- Socket.IO connection --------------------------------------------------
  private socket: Socket | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null

  // -- Encryption ------------------------------------------------------------
  private encryptionKey!: Uint8Array
  private encryptionVariant!: EncryptionVariant

  // -- Session state ---------------------------------------------------------
  private sessionId = ""
  private thinking = false
  private disposed = false

  // -- Inbound message handling ----------------------------------------------
  private pendingMessages: ConsortiumUserMessage[] = []
  private userMessageCallback: ((msg: ConsortiumUserMessage) => void) | null = null

  // -- Outbound buffering ----------------------------------------------------
  private outboundBuffer: Array<unknown> = []

  // -- Metadata --------------------------------------------------------------
  private metadataVersion = 0

  // -- RPC handlers ----------------------------------------------------------
  private rpcAbortHandler: (() => Promise<void> | void) | null = null
  private rpcKillHandler: (() => Promise<void> | void) | null = null

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Connect to the Consortium server, join the session room, and start the
   * keep-alive heartbeat.
   *
   * This must be called exactly once before any other method.
   */
  connect(opts: ConsortiumBridgeOptions): void {
    if (this.socket) {
      throw new Error("ConsortiumBridge.connect() called twice — call dispose() first")
    }

    this.sessionId = opts.sessionId
    this.encryptionKey = opts.encryptionKey
    this.encryptionVariant = opts.encryptionVariant

    // Create Socket.IO connection — matches consortium-cli exactly.
    this.socket = io(opts.serverUrl, {
      auth: {
        token: opts.token,
        clientType: "session-scoped" as const,
        sessionId: this.sessionId,
      },
      path: "/v1/updates",
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      transports: ["websocket"],
      withCredentials: true,
      autoConnect: false,
    })

    // ----- Socket event handlers -------------------------------------------

    this.socket.on("connect", () => {
      log("info", "Socket connected")
      // (Re-)register session-scoped RPC methods. The server drops
      // registrations when a socket disconnects, so this must run on every
      // connect, not just the first one.
      this.registerRpcMethods()
      // Flush buffered messages
      while (this.outboundBuffer.length > 0) {
        const buffered = this.outboundBuffer.shift()!
        this.emitEncryptedMessage(buffered)
      }
    })

    this.socket.on("disconnect", (reason) => {
      log("debug", "Socket disconnected", reason)
    })

    this.socket.on("connect_error", (error) => {
      log("warn", "Socket connection error", error.message)
    })

    this.socket.on("error", (error) => {
      log("error", "Socket error", error)
    })

    // Server-initiated graceful shutdown — close transport to trigger reconnect.
    this.socket.on("server-shutting-down" as any, (_data: { reason: string; timestamp: number }) => {
      log("info", "Server shutting down — triggering reconnect")
      this.socket?.io.engine?.close()
    })

    // Inbound updates (new messages from web/mobile clients).
    this.socket.on("update", (data: ServerUpdate) => {
      this.handleServerUpdate(data)
    })

    // RPC requests from web/mobile (abort, kill-session, etc.).
    this.socket.on("rpc-request" as any, async (data: { method: string; params: string }, callback: (response: string) => void) => {
      const response = await this.handleRpcRequest(data.method, data.params)
      callback(response)
    })

    // Connect and start heartbeat.
    this.socket.connect()
    this.startKeepAlive()
  }

  /**
   * Tear down the socket, timers, and callbacks. Safe to call multiple times.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    this.stopKeepAlive()

    if (this.socket) {
      try {
        this.sendSessionDeath()
        // Give the server a moment to process the death event.
        await this.flush()
      } catch {
        // Best-effort — we are shutting down.
      }
      this.socket.removeAllListeners()
      this.socket.close()
      this.socket = null
    }

    this.outboundBuffer = []
    this.userMessageCallback = null
    this.rpcAbortHandler = null
    this.rpcKillHandler = null
  }

  // -------------------------------------------------------------------------
  // OpenCode Bus subscription
  // -------------------------------------------------------------------------

  /**
   * Subscribe to **all** OpenCode Bus events and relay relevant ones to
   * Consortium as ACP messages.
   *
   * This uses the static `Bus.subscribeAll` helper which works outside of
   * the Effect runtime.
   *
   * @param bus - The OpenCode Bus namespace (imported as `import { Bus } from "@/bus"`)
   */
  subscribeToEvents(bus: {
    subscribeAll: (callback: (event: { type: string; properties: Record<string, unknown> }) => unknown) => () => void
  }): () => void {
    const unsubscribe = bus.subscribeAll((event) => {
      this.handleBusEvent(event.type, event.properties)
    })
    return unsubscribe
  }

  // -------------------------------------------------------------------------
  // Inbound message handling (from web/mobile clients)
  // -------------------------------------------------------------------------

  /**
   * Register a callback for user messages arriving from web/mobile clients.
   *
   * If messages arrived before the callback was registered they are delivered
   * immediately in order.
   */
  onUserMessage(callback: (msg: ConsortiumUserMessage) => void): void {
    this.userMessageCallback = callback
    // Flush any messages that arrived before the callback was set.
    while (this.pendingMessages.length > 0) {
      callback(this.pendingMessages.shift()!)
    }
  }

  // -------------------------------------------------------------------------
  // RPC handler registration
  // -------------------------------------------------------------------------

  /** Register a handler for the `abort` RPC call from web/mobile. */
  onAbort(handler: () => Promise<void> | void): void {
    this.rpcAbortHandler = handler
  }

  /** Register a handler for the `kill-session` RPC call from web/mobile. */
  onKillSession(handler: () => Promise<void> | void): void {
    this.rpcKillHandler = handler
  }

  // -------------------------------------------------------------------------
  // Outbound: relay OpenCode message parts to Consortium
  // -------------------------------------------------------------------------

  /**
   * Send an ACP-formatted agent message to the Consortium session.
   *
   * This is the primary method for forwarding OpenCode events to web/mobile
   * clients. The payload is encrypted and sent over Socket.IO exactly like
   * `ApiSessionClient.sendAgentMessage` in consortium-cli.
   */
  sendAgentMessage(data: ACPMessageData): void {
    const content = {
      role: "agent",
      content: {
        type: "acp",
        provider: "consortium-code",
        data,
      },
      meta: {
        sentFrom: "consortium-code-fork",
      },
    }
    this.emitEncryptedMessage(content)
  }

  /**
   * Send a user message to the Consortium session so the web client
   * shows it as a user chat bubble. Used to relay TUI inputs.
   */
  sendUserMessage(text: string): void {
    const content = {
      role: "user",
      content: {
        type: "text",
        text,
      },
      meta: {
        sentFrom: "consortium-code-tui",
      },
    }
    this.emitEncryptedMessage(content)
  }

  /**
   * Relay an OpenCode `MessageV2.Part` to Consortium in ACP format.
   *
   * Translates the OpenCode part types to the closest ACP equivalents.
   */
  relayMessagePart(role: string, part: {
    type: string
    [key: string]: unknown
  }): void {
    if (role === "user") {
      // User parts are not relayed — they originate from the client.
      return
    }

    const id = randomUUID()

    switch (part.type) {
      case "text":
        this.sendAgentMessage({
          type: "message",
          message: (part.text as string) ?? "",
        })
        break

      case "reasoning":
        this.sendAgentMessage({
          type: "reasoning",
          message: (part.text as string) ?? "",
        })
        break

      case "tool": {
        const state = part.state as { status: string; input?: unknown; output?: unknown; error?: string } | undefined
        if (!state) break

        // Emit tool-call for any state that has input.
        this.sendAgentMessage({
          type: "tool-call",
          callId: (part.callID as string) ?? id,
          name: (part.tool as string) ?? "unknown",
          input: state.input,
          id,
        })

        // Emit tool-result for completed/error states.
        if (state.status === "completed") {
          this.sendAgentMessage({
            type: "tool-result",
            callId: (part.callID as string) ?? id,
            output: state.output,
            id: randomUUID(),
          })
        } else if (state.status === "error") {
          this.sendAgentMessage({
            type: "tool-result",
            callId: (part.callID as string) ?? id,
            output: state.error ?? "Tool execution failed",
            id: randomUUID(),
            isError: true,
          })
        }
        break
      }

      case "step-finish": {
        const tokens = part.tokens as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined
        if (tokens) {
          this.sendAgentMessage({
            type: "token_count",
            cost: (part.cost as number) ?? 0,
            input: tokens.input ?? 0,
            output: tokens.output ?? 0,
            reasoning: tokens.reasoning ?? 0,
            cacheRead: tokens.cache?.read ?? 0,
            cacheWrite: tokens.cache?.write ?? 0,
          })
        }
        break
      }

      // step-start, snapshot, patch, agent, compaction, subtask, retry, file
      // — these are internal to OpenCode and not mapped to ACP.
      default:
        log("debug", `Skipping unmapped part type: ${part.type}`)
        break
    }
  }

  // -------------------------------------------------------------------------
  // Outbound: session lifecycle events
  // -------------------------------------------------------------------------

  /** Notify clients that the agent is ready to accept prompts. */
  sendReady(): void {
    this.emitSessionEvent({ type: "ready" })
  }

  /** Update the thinking indicator visible to web/mobile clients. */
  sendThinking(isThinking: boolean): void {
    this.thinking = isThinking
    // The keep-alive heartbeat transmits the current thinking state, but
    // send an immediate heartbeat so the UI updates without delay.
    this.emitKeepAlive()
  }

  /** Notify the server that this session is ending. */
  sendSessionDeath(): void {
    if (!this.socket?.connected) return
    this.socket.emit("session-end", {
      sid: this.sessionId,
      time: Date.now(),
    })
  }

  /** Send a task_started lifecycle event. */
  sendTaskStarted(): void {
    this.sendAgentMessage({ type: "task_started", id: randomUUID() })
  }

  /** Send a task_complete lifecycle event. */
  sendTaskComplete(): void {
    this.sendAgentMessage({ type: "task_complete", id: randomUUID() })
  }

  /** Send a turn_aborted lifecycle event. */
  sendTurnAborted(): void {
    this.sendAgentMessage({ type: "turn_aborted", id: randomUUID() })
  }

  // -------------------------------------------------------------------------
  // Outbound: usage reporting
  // -------------------------------------------------------------------------

  /**
   * Report token usage to the server for billing/analytics.
   */
  sendUsageReport(report: {
    tokens: { total: number; input: number; output: number; [k: string]: number }
    cost: { total: number; input: number; output: number }
    providerId?: string
    modelId?: string
    usageMode?: "managed" | "byok" | "wrapped"
  }): void {
    if (!this.socket?.connected) return
    this.socket.emit("usage-report", {
      key: "consortium-code-session",
      sessionId: this.sessionId,
      ...report,
    })
  }

  /**
   * Update session metadata on the server with optimistic concurrency.
   * Used to set session title, firstMessage summary, etc.
   */
  async updateMetadata(updates: Record<string, unknown>): Promise<void> {
    if (!this.socket?.connected) {
      log("debug", "Cannot update metadata — socket not connected")
      return
    }

    try {
      const encrypted = encodeBase64(
        encrypt(this.encryptionKey, this.encryptionVariant, updates)
      )

      const answer = await new Promise<{
        result: "success" | "error" | "version-mismatch"
        version?: number
        metadata?: string
      }>((resolve) => {
        this.socket!.emit(
          "update-metadata",
          {
            sid: this.sessionId,
            metadata: encrypted,
            expectedVersion: this.metadataVersion,
          },
          (response: any) => resolve(response)
        )
        // Timeout after 10 seconds
        setTimeout(() => resolve({ result: "error" }), 10_000)
      })

      if (answer.result === "success" && answer.version !== undefined) {
        this.metadataVersion = answer.version
        log("debug", "Metadata updated successfully", { version: answer.version })
      } else if (answer.result === "version-mismatch" && answer.version !== undefined) {
        // Accept server's version and retry once
        this.metadataVersion = answer.version
        log("debug", "Metadata version mismatch, retrying", { serverVersion: answer.version })
        // One retry with updated version
        const retryEncrypted = encodeBase64(
          encrypt(this.encryptionKey, this.encryptionVariant, updates)
        )
        this.socket!.emit("update-metadata", {
          sid: this.sessionId,
          metadata: retryEncrypted,
          expectedVersion: this.metadataVersion,
        }, () => {}) // best-effort retry
      } else {
        log("warn", "Metadata update failed", { result: answer.result })
      }
    } catch (err) {
      log("error", "Error updating metadata", err)
    }
  }

  // -------------------------------------------------------------------------
  // Outbound: metadata updates
  // -------------------------------------------------------------------------

  /**
   * Wait for the Socket.IO write buffer to drain (best-effort, 10s timeout).
   */
  async flush(): Promise<void> {
    if (!this.socket?.connected) return
    return new Promise<void>((resolve) => {
      this.socket!.emit("ping", () => resolve())
      setTimeout(resolve, 10_000)
    })
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  get isConnected(): boolean {
    return !!this.socket?.connected
  }

  get isThinking(): boolean {
    return this.thinking
  }

  get currentSessionId(): string {
    return this.sessionId
  }

  // -------------------------------------------------------------------------
  // Private — server update handling
  // -------------------------------------------------------------------------

  private handleServerUpdate(data: ServerUpdate): void {
    try {
      if (!data.body) {
        log("debug", "Received update with no body")
        return
      }

      log("debug", `Received update: t=${data.body.t}`)

      if (data.body.t === "new-message" && data.body.message.content.t === "encrypted") {
        const decrypted = decrypt(
          this.encryptionKey,
          this.encryptionVariant,
          decodeBase64(data.body.message.content.c),
        )

        if (!decrypted || typeof decrypted !== "object") {
          log("warn", "Failed to decrypt incoming message")
          return
        }
        const decryptedMsg = decrypted as Record<string, unknown>
        log("debug", `Decrypted message: role=${decryptedMsg.role}`)


        const msg = decrypted as Record<string, unknown>

        // Check if this is a user message (role: 'user', content.type: 'text').
        if (
          msg.role === "user" &&
          typeof msg.content === "object" &&
          msg.content !== null &&
          (msg.content as Record<string, unknown>).type === "text"
        ) {
          const userMessage = msg as unknown as ConsortiumUserMessage
          log("info", "User message received", { text: userMessage.content?.text?.substring(0, 50) })
          if (this.userMessageCallback) {
            log("debug", "Invoking user message callback")
            this.userMessageCallback(userMessage)
          } else {
            log("debug", "No callback yet, queuing message")
            this.pendingMessages.push(userMessage)
          }
        } else {
          // Non-user messages (e.g., permission responses) — log for debugging.
          log("debug", "Received non-user encrypted message", { role: msg.role })
        }
      } else if (data.body.t === "update-session") {
        // Session metadata/state updates — currently not consumed by the bridge.
        log("debug", "Received session update")
      } else if (data.body.t === "update-machine") {
        log("debug", "Received machine update (unexpected for session-scoped client)")
      }
    } catch (err) {
      log("error", "Error handling server update", err)
    }
  }

  // -------------------------------------------------------------------------
  // Private — RPC handling
  // -------------------------------------------------------------------------

  /**
   * Register the session-scoped RPC methods this bridge serves with the
   * server's RPC router. Without this, `rpc-call`s from web/mobile (abort,
   * kill-session) never reach this socket — the server only forwards
   * `rpc-request` to sockets that registered the method.
   *
   * Method names follow the platform convention used by consortium-cli's
   * RpcHandlerManager: `${sessionId}:${method}`.
   */
  private registerRpcMethods(): void {
    if (!this.socket) return
    for (const method of ["abort", "kill-session"]) {
      const prefixed = `${this.sessionId}:${method}`
      this.socket
        .emitWithAck("rpc-register", { method: prefixed })
        .then(() => log("debug", `RPC registered: ${prefixed}`))
        .catch((err: unknown) => log("warn", `RPC register failed: ${prefixed}`, err))
    }
  }

  private async handleRpcRequest(method: string, _params: string): Promise<string> {
    // Responses must be encrypted with the session key — callers decrypt
    // them with the same RpcHandlerManager wire format consortium-cli uses.
    const respond = (result: unknown): string =>
      encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, result))

    try {
      // Strip the session-scoped prefix (`<sessionId>:abort` per the platform
      // convention; accept legacy `/` separators too).
      const cleanMethod = method.split(/[:/]/).pop()!

      switch (cleanMethod) {
        case "abort":
          if (this.rpcAbortHandler) {
            await this.rpcAbortHandler()
          }
          return respond({ ok: true })

        case "kill-session":
          if (this.rpcKillHandler) {
            await this.rpcKillHandler()
          }
          return respond({ ok: true })

        default:
          log("debug", `Unhandled RPC method: ${cleanMethod}`)
          return respond({ ok: false, error: `Unknown method: ${cleanMethod}` })
      }
    } catch (err) {
      log("error", `RPC handler error for '${method}'`, err)
      return respond({ ok: false, error: "Internal error" })
    }
  }

  // -------------------------------------------------------------------------
  // Private — Bus event mapping
  // -------------------------------------------------------------------------

  /**
   * Map an OpenCode Bus event to an outbound ACP message.
   *
   * Only a subset of events are interesting to Consortium clients — the rest
   * are silently ignored.
   */
  private handleBusEvent(type: string, properties: Record<string, unknown>): void {
    switch (type) {
      // Message part updated — relay the part.
      case "message.part.updated": {
        const part = properties.part as { type: string; [k: string]: unknown } | undefined
        if (part) {
          this.relayMessagePart("assistant", part)
        }
        break
      }

      // Text delta — stream partial text to the client.
      case "message.part.delta": {
        const delta = properties.delta as string | undefined
        const field = properties.field as string | undefined
        if (delta && field === "text") {
          this.sendAgentMessage({ type: "message", message: delta })
        }
        break
      }

      // Session error — forward as a text message.
      case "session.error": {
        const error = properties.error as { message?: string } | undefined
        if (error?.message) {
          this.sendAgentMessage({ type: "message", message: `Error: ${error.message}` })
        }
        break
      }

      // Session diff — informational, not mapped to ACP.
      case "session.diff":
        break

      // Session created/updated/deleted — lifecycle, not mapped.
      case "session.created":
      case "session.updated":
      case "session.deleted":
        break

      // Message updated/removed — lifecycle, not mapped.
      case "message.updated":
      case "message.removed":
      case "message.part.removed":
        break

      default:
        log("debug", `Ignoring bus event: ${type}`)
        break
    }
  }

  // -------------------------------------------------------------------------
  // Private — Socket.IO emission helpers
  // -------------------------------------------------------------------------

  /**
   * Encrypt and emit a message through Socket.IO, matching the wire format
   * used by `ApiSessionClient.sendAgentMessage`.
   */
  private emitEncryptedMessage(content: unknown): void {
    if (!this.socket?.connected) {
      log("debug", "Socket not connected — buffering message")
      this.outboundBuffer.push(content)
      return
    }

    const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content))
    this.socket.emit("message", {
      sid: this.sessionId,
      message: encrypted,
    })
  }

  /**
   * Emit a session event (ready, switch, etc.) matching `ApiSessionClient.sendSessionEvent`.
   */
  private emitSessionEvent(
    event:
      | { type: "ready" }
      | { type: "switch"; mode: "local" | "remote" }
      | { type: "message"; message: string }
      | { type: "permission-mode-changed"; mode: string },
  ): void {
    const content = {
      role: "agent",
      content: {
        id: randomUUID(),
        type: "event",
        data: event,
      },
    }
    this.emitEncryptedMessage(content)
  }

  /**
   * Emit a keep-alive heartbeat matching `ApiSessionClient.keepAlive`.
   */
  private emitKeepAlive(): void {
    if (!this.socket?.connected) return
    this.socket.volatile.emit("session-alive", {
      sid: this.sessionId,
      time: Date.now(),
      thinking: this.thinking,
      mode: "remote" as const,
    })
  }

  // -------------------------------------------------------------------------
  // Private — keep-alive timer
  // -------------------------------------------------------------------------

  private startKeepAlive(): void {
    this.stopKeepAlive()
    // Emit immediately, then every 2 seconds (matches consortium-cli).
    this.emitKeepAlive()
    this.keepAliveTimer = setInterval(() => {
      if (!this.disposed) {
        this.emitKeepAlive()
      }
    }, 2_000)
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
  }
}
