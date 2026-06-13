import { cmd } from "@/cli/cmd/cmd"
import { tui } from "./app"
import { Rpc } from "@/util/rpc"
import { type rpc } from "./worker"
import path from "path"
import { fileURLToPath } from "url"
import { UI } from "@/cli/ui"
import { Log } from "@/util/log"
import { errorMessage } from "@/util/error"
import { withTimeout } from "@/util/timeout"
import { withNetworkOptions, resolveNetworkOptions } from "@/cli/network"
import { Filesystem } from "@/util/filesystem"
import type { Event } from "@opencode-ai/sdk/v2"
import type { EventSource } from "./context/sdk"
import { win32DisableProcessedInput, win32InstallCtrlCGuard } from "./win32"
import { TuiConfig } from "@/config/tui"
import { Instance } from "@/project/instance"
import { writeHeapSnapshot } from "v8"
import { ConsortiumBridge, decodeBase64, type EncryptionVariant } from "@/consortium"
import type { ConsortiumBridge as ConsortiumBridgeUI } from "./context/consortium"

declare global {
  const OPENCODE_WORKER_PATH: string
}

type RpcClient = ReturnType<typeof Rpc.client<typeof rpc>>

function createWorkerFetch(client: RpcClient): typeof fetch {
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const body = request.body ? await request.text() : undefined
    const result = await client.call("fetch", {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body,
    })
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    })
  }
  return fn as typeof fetch
}

type InjectableEventSource = EventSource & {
  inject: (event: Event) => void
}

function createEventSource(client: RpcClient): InjectableEventSource {
  const handlers: Array<(event: Event) => void> = []
  return {
    on: (handler) => {
      handlers.push(handler)
      return client.on<Event>("event", handler)
    },
    setWorkspace: (workspaceID) => {
      void client.call("setWorkspace", { workspaceID })
    },
    inject: (event: Event) => {
      for (const handler of handlers) handler(event)
    },
  }
}

async function target() {
  if (typeof OPENCODE_WORKER_PATH !== "undefined") return OPENCODE_WORKER_PATH
  const dist = new URL("./cli/cmd/tui/worker.js", import.meta.url)
  if (await Filesystem.exists(fileURLToPath(dist))) return dist
  return new URL("./worker.ts", import.meta.url)
}

async function input(value?: string) {
  const piped = process.stdin.isTTY ? undefined : await Bun.stdin.text()
  if (!value) return piped
  if (!piped) return value
  return piped + "\n" + value
}

export const TuiThreadCommand = cmd({
  command: "$0 [project]",
  describe: "start consortium-code tui",
  builder: (yargs) =>
    withNetworkOptions(yargs)
      .positional("project", {
        type: "string",
        describe: "path to start consortium-code in",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        type: "string",
        describe: "session id to continue",
      })
      .option("fork", {
        type: "boolean",
        describe: "fork the session when continuing (use with --continue or --session)",
      })
      .option("prompt", {
        type: "string",
        describe: "prompt to use",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      }),
  handler: async (args) => {
    // Keep ENABLE_PROCESSED_INPUT cleared even if other code flips it.
    // (Important when running under `bun run` wrappers on Windows.)
    const unguard = win32InstallCtrlCGuard()
    try {
      // Must be the very first thing — disables CTRL_C_EVENT before any Worker
      // spawn or async work so the OS cannot kill the process group.
      win32DisableProcessedInput()

      if (args.fork && !args.continue && !args.session) {
        UI.error("--fork requires --continue or --session")
        process.exitCode = 1
        return
      }

      // Resolve relative --project paths from PWD, then use the real cwd after
      // chdir so the thread and worker share the same directory key.
      const root = Filesystem.resolve(process.env.PWD ?? process.cwd())
      const next = args.project
        ? Filesystem.resolve(path.isAbsolute(args.project) ? args.project : path.join(root, args.project))
        : Filesystem.resolve(process.cwd())
      const file = await target()
      try {
        process.chdir(next)
      } catch {
        UI.error("Failed to change directory to " + next)
        return
      }
      const cwd = Filesystem.resolve(process.cwd())

      const worker = new Worker(file, {
        env: Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
      })
      worker.onerror = (e) => {
        Log.Default.error(e)
      }

      const client = Rpc.client<typeof rpc>(worker)
      const error = (e: unknown) => {
        Log.Default.error(e)
      }
      const reload = () => {
        client.call("reload", undefined).catch((err) => {
          Log.Default.warn("worker reload failed", {
            error: errorMessage(err),
          })
        })
      }
      process.on("uncaughtException", error)
      process.on("unhandledRejection", error)
      process.on("SIGUSR2", reload)

      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        process.off("uncaughtException", error)
        process.off("unhandledRejection", error)
        process.off("SIGUSR2", reload)
        await withTimeout(client.call("shutdown", undefined), 5000).catch((error) => {
          Log.Default.warn("worker shutdown failed", {
            error: errorMessage(error),
          })
        })
        worker.terminate()
      }

      const prompt = await input(args.prompt)
      const config = await Instance.provide({
        directory: cwd,
        fn: () => TuiConfig.get(),
      })

      const network = await resolveNetworkOptions(args)
      const external =
        process.argv.includes("--port") ||
        process.argv.includes("--hostname") ||
        process.argv.includes("--mdns") ||
        network.mdns ||
        network.port !== 0 ||
        network.hostname !== "127.0.0.1"

      const transport = external
        ? {
            url: (await client.call("server", network)).url,
            fetch: undefined,
            events: undefined,
          }
        : {
            url: "http://opencode.internal",
            fetch: createWorkerFetch(client),
            events: createEventSource(client),
          }

      setTimeout(() => {
        client.call("checkUpgrade", { directory: cwd }).catch(() => {})
      }, 1000).unref?.()

      // --- Consortium bridge (optional) ---
      // When launched by the Consortium CLI, CONSORTIUM_SESSION_ID is set.
      // We create a ConsortiumBridge to relay TUI events bidirectionally.
      let consortiumBridge: ConsortiumBridgeUI | undefined
      let consortiumBridgeInstance: ConsortiumBridge | undefined
      let busUnsubscribe: (() => void) | undefined
      let sessionTrackingUnsubscribe: (() => void) | undefined
      // Hoisted for cleanup in finally block (R-5)
      const sentUserMessageIDs = new Set<string>()
      const reasoningPartIDs = new Set<string>()
      const webOriginatedTexts = new Set<string>()
      const pendingBridgeMessages: Array<{ text: string; meta?: Record<string, unknown> }> = []
      let bridgeProcessingState: "idle" | "processing" = "idle"

      const consortiumSessionId = process.env.CONSORTIUM_SESSION_ID
      const consortiumToken = process.env.CONSORTIUM_TOKEN
      const consortiumServerUrl = process.env.CONSORTIUM_SERVER_URL
      const consortiumEncryptionKey = process.env.CONSORTIUM_ENCRYPTION_KEY
      const consortiumEncryptionVariant = (process.env.CONSORTIUM_ENCRYPTION_VARIANT ?? "dataKey") as EncryptionVariant
      const consortiumMachineId = process.env.CONSORTIUM_MACHINE_ID

      // Hoist flushing controls so they are accessible in the finally block
      let flushTimer: ReturnType<typeof setInterval> | null = null
      const stopFlushing = () => {
        if (flushTimer) {
          clearInterval(flushTimer)
          flushTimer = null
        }
      }

      if (consortiumSessionId && consortiumToken && consortiumServerUrl && consortiumEncryptionKey && consortiumMachineId) {
        try {
          const bridge = new ConsortiumBridge()
          bridge.connect({
            serverUrl: consortiumServerUrl,
            token: consortiumToken,
            sessionTag: consortiumSessionId,
            machineId: consortiumMachineId,
            cwd,
            flavor: "consortium-code",
            encryptionKey: decodeBase64(consortiumEncryptionKey),
            encryptionVariant: consortiumEncryptionVariant,
            sessionId: consortiumSessionId,
          })
          consortiumBridgeInstance = bridge

          // Relay Bus events (from worker RPC) to the Consortium web/mobile clients.
          //
          // - User messages (typed in TUI) → sent as user bubbles in web chat
          // - Assistant text → accumulated, sent as one message on step-finish
          // - Tool calls → sent immediately
          // - Reasoning/thinking → filtered out
          // - Lifecycle → task_started/task_complete for thinking indicator
          let pendingText = ""
          const bridgeStartTime = Date.now()
          // Sequential message queue — prevents concurrent promptDirect races (R-1, R-7)
          type BridgeMessageState = "idle" | "processing"
          let bridgeMessageState: BridgeMessageState = "idle"
          let hasUpdatedMetadata = false

          // Flush pending text to web client periodically for progressive rendering.
          // This makes the web client show partial responses like the TUI does.
          const startFlushing = () => {
            if (flushTimer) return
            flushTimer = setInterval(() => {
              if (pendingText) {
                bridge.sendAgentMessage({ type: "message", message: pendingText })
                pendingText = ""
              }
            }, 1500)
          }
          const bridgeLog = (msg: string) => {
            try {
              const fs = require("fs"), p = require("path")
              const logDir = p.join(process.env.CONSORTIUM_HOME_DIR || p.join(process.env.HOME || "/tmp", ".consortium"), "logs")
              fs.appendFileSync(p.join(logDir, "bridge.log"), `[${new Date().toISOString()}] ${msg}\n`)
            } catch {}
          }

          const handleEvent = (event: { type: string; properties: Record<string, unknown> }) => {
            // Log ALL events to find what's actually coming through
            bridgeLog(`EVENT: ${event.type}`)

            // Send TUI-originated user messages to web client (skip old and web-originated ones)
            if (event.type === "message.updated") {
              const info = event.properties.info as { role?: string; id?: string; time?: { created?: number } } | undefined
              if (!info || info.role !== "user" || !info.id) return
              // Skip already-sent messages
              if (sentUserMessageIDs.has(info.id)) return
              sentUserMessageIDs.add(info.id)
              // Skip old messages from before bridge started (prevents replaying history)
              const createdAt = info.time?.created ?? 0
              if (createdAt > 0 && createdAt < bridgeStartTime - 5000) return
              // Fetch and relay only new TUI-originated messages
              const sid = event.properties.sessionID as string
              if (sid) {
                client.call("fetch", {
                  url: `http://opencode.internal/session/${sid}/message/${info.id}`,
                  method: "GET",
                  headers: {},
                }).then((res: any) => {
                  const msg = JSON.parse(res.body)
                  const parts = msg?.parts ?? []
                  const text = parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n")
                  if (!text) return
                  if (webOriginatedTexts.has(text)) { webOriginatedTexts.delete(text); return }
                  bridge.sendUserMessage(text)
                }).catch(() => {})
              }
              return
            }

            // Handle part updates
            if (event.type === "message.part.updated") {
              const part = event.properties.part as { type: string; id?: string; text?: string; [k: string]: unknown } | undefined
              if (!part) return

              // Track reasoning parts
              if (part.type === "reasoning") {
                if (part.id) reasoningPartIDs.add(part.id as string)
                return
              }
              // Skip assistant text parts (handled by deltas)
              if (part.type === "text") return
              // step-start → thinking indicator
              if (part.type === "step-start") {
                bridge.sendTaskStarted()
                bridge.sendThinking(true)
                return
              }
              // step-finish → flush remaining text, stop flushing, stop thinking
              if (part.type === "step-finish") {
                stopFlushing()
                if (pendingText) {
                  bridge.sendAgentMessage({ type: "message", message: pendingText })
                  pendingText = ""
                }
                // Clear memory Sets (R-5)
                sentUserMessageIDs.clear()
                reasoningPartIDs.clear()
                webOriginatedTexts.clear()

                // Send usage report (R-8)
                const tokens = part.tokens as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined
                if (tokens) {
                  bridge.sendUsageReport({
                    tokens: {
                      total: (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0),
                      input: tokens.input ?? 0,
                      output: tokens.output ?? 0,
                    },
                    cost: { total: 0, input: 0, output: 0 },
                    usageMode: "managed",
                  })
                }

                bridge.sendThinking(false)
                bridge.sendTaskComplete()
                return
              }
              // Tool calls sent immediately
              bridge.relayMessagePart("assistant", part)
              return
            }

            // Accumulate assistant text deltas and start periodic flushing
            if (event.type === "message.part.delta") {
              const delta = event.properties.delta as string | undefined
              const field = event.properties.field as string | undefined
              const partID = event.properties.partID as string | undefined
              if (!delta || field !== "text") return
              if (partID && reasoningPartIDs.has(partID)) return
              pendingText += delta
              startFlushing()
              return
            }

            // Session errors
            if (event.type === "session.error") {
              stopFlushing()
              if (pendingText) {
                bridge.sendAgentMessage({ type: "message", message: pendingText })
                pendingText = ""
              }
              bridge.sendThinking(false)
              bridge.sendTaskComplete()
              const error = event.properties.error as { message?: string } | undefined
              if (error?.message) {
                bridge.sendAgentMessage({ type: "message", message: `Error: ${error.message}` })
              }
            }
          }

          // Gate bridge RPCs on worker readiness.
          // The worker emits "server.connected" once Instance.provide()
          // (which runs InstanceBootstrap — DB, config, providers, LSP, etc.)
          // has completed. Any fetch RPC sent before that blocks for the
          // entire bootstrap duration (~10 s). We capture a promise here
          // and await it before issuing any fetch calls.
          let workerReadyResolve: () => void
          const workerReady = new Promise<void>((resolve) => { workerReadyResolve = resolve })

          busUnsubscribe = client.on<{ type: string; properties: Record<string, unknown> }>("event", (event) => {
            if (event.type === "server.connected") workerReadyResolve()
            try { handleEvent(event) } catch { /* best effort */ }
          })
          bridge.sendReady()

          // Track the active opencode session from Bus events.
          // When the TUI user types or the worker boots, session.created fires.
          let activeSessionID: string | null = null

          // Also listen for session events to track the active session (R-4)
          sessionTrackingUnsubscribe = client.on<{ type: string; properties: Record<string, unknown> }>("event", (evt) => {
            if (evt.type === "session.created" || evt.type === "session.updated") {
              const sid = evt.properties.sessionID as string ?? evt.properties.id as string
              if (sid) activeSessionID = sid
            }
          })

          // No session pre-creation needed — promptDirect handles it internally

          // --- Sequential message queue for web/mobile messages ---
          // Processes one message at a time to prevent concurrent promptDirect races.
          const processBridgeQueue = async () => {
            if (bridgeMessageState === "processing") return
            bridgeMessageState = "processing"

            while (pendingBridgeMessages.length > 0) {
              const current = pendingBridgeMessages.shift()!
              webOriginatedTexts.add(current.text)

              // Extract permission mode from meta (R-2)
              if (current.meta?.permissionMode) {
                const mode = current.meta.permissionMode as string
                if (["default", "read-only", "safe-yolo", "yolo"].includes(mode)) {
                  bridgeLog(`Permission mode from mobile: ${mode}`)
                }
              }

              // Extract model preference from meta (R-2)
              if (current.meta?.model !== undefined) {
                bridgeLog(`Model preference from mobile: ${current.meta.model ?? "default"}`)
              }

              bridge.sendTaskStarted()
              bridge.sendThinking(true)

              const promptText = current.text

              await workerReady

              try {
                const res: any = await client.call("promptDirect" as any, { text: promptText, sessionID: activeSessionID })
                if (res?.sessionID && !activeSessionID) activeSessionID = res.sessionID
                bridgeLog(`promptDirect done, sessionID=${res?.sessionID}`)

                // Update metadata with first message summary (R-9)
                if (!hasUpdatedMetadata) {
                  hasUpdatedMetadata = true
                  bridge.updateMetadata({
                    firstMessage: current.text.substring(0, 100),
                  }).catch(() => {})
                }
              } catch (err: any) {
                bridgeLog(`promptDirect error: ${err}`)
                bridge.sendAgentMessage({ type: "message", message: "An error occurred while processing your request. Please try again." })
                bridge.sendThinking(false)
                bridge.sendTaskComplete()
              }
            }

            bridgeMessageState = "idle"
          }

          bridge.onUserMessage(async (msg) => {
            const text = msg.content?.text
            if (!text) return
            pendingBridgeMessages.push({ text, meta: msg.meta as Record<string, unknown> | undefined })
            processBridgeQueue()
          })

          // Abort from web/mobile: stop the in-flight turn in the live TUI
          // session and drop anything still queued from clients.
          bridge.onAbort(async () => {
            bridgeLog("RPC abort received")
            pendingBridgeMessages.length = 0
            stopFlushing()
            if (pendingText) {
              bridge.sendAgentMessage({ type: "message", message: pendingText })
              pendingText = ""
            }
            bridge.sendThinking(false)
            bridge.sendTurnAborted()
            if (!activeSessionID) return
            await workerReady
            await client
              .call("fetch", {
                url: `http://opencode.internal/session/${activeSessionID}/abort`,
                method: "POST",
                headers: {},
              })
              .catch(() => {})
          })

          // Kill from web/mobile: tear the whole TUI down. dispose() sends
          // the session-death event before the process exits.
          bridge.onKillSession(async () => {
            bridgeLog("RPC kill-session received")
            await bridge.dispose().catch(() => {})
            process.exit(0)
          })

          // TUI status bar adapter
          consortiumBridge = {
            status: () => bridge.isConnected ? "connected" : "connecting",
            clients: () => 0,
            sessionId: () => consortiumSessionId || null,
            tier: () => "free",
            on: () => () => {},
            approvePermission: () => {},
            denyPermission: () => {},
          }
        } catch (err) {
          console.error("[ConsortiumBridge] Failed:", errorMessage(err))
        }
      }

      try {
        await tui({
          url: transport.url,
          async onSnapshot() {
            const tui = writeHeapSnapshot("tui.heapsnapshot")
            const server = await client.call("snapshot", undefined)
            return [tui, server]
          },
          config,
          directory: cwd,
          fetch: transport.fetch,
          events: transport.events,
          bridge: consortiumBridge,
          args: {
            continue: args.continue,
            sessionID: args.session,
            agent: args.agent,
            model: args.model,
            prompt,
            fork: args.fork,
          },
        })
      } finally {
        if (busUnsubscribe) busUnsubscribe()
        if (sessionTrackingUnsubscribe) sessionTrackingUnsubscribe()
        stopFlushing()
        // Clear memory Sets and queue on disposal (R-5)
        sentUserMessageIDs.clear()
        reasoningPartIDs.clear()
        webOriginatedTexts.clear()
        pendingBridgeMessages.length = 0
        if (consortiumBridgeInstance) await consortiumBridgeInstance.dispose().catch(() => {})
        await stop()
      }
    } finally {
      unguard?.()
    }
    process.exit(0)
  },
})
