/**
 * Consortium Session Bridge — Type Definitions
 *
 * Shared types for the bridge between OpenCode's Effect-based event system
 * and Consortium's Socket.IO session relay with E2E encryption.
 *
 * @module consortium/types
 */

// ---------------------------------------------------------------------------
// ACP (Agent Communication Protocol) message data
// ---------------------------------------------------------------------------

/** Union of all ACP message payloads that the bridge can emit. */
export type ACPMessageData =
  // Core message types
  | { type: "message"; message: string }
  | { type: "reasoning"; message: string }
  | { type: "thinking"; text: string }
  // Tool interactions
  | { type: "tool-call"; callId: string; name: string; input: unknown; id: string }
  | { type: "tool-result"; callId: string; output: unknown; id: string; isError?: boolean }
  // File operations
  | { type: "file-edit"; description: string; filePath: string; diff?: string; oldContent?: string; newContent?: string; id: string }
  // Terminal / command output
  | { type: "terminal-output"; data: string; callId: string }
  // Task lifecycle events
  | { type: "task_started"; id: string }
  | { type: "task_complete"; id: string }
  | { type: "turn_aborted"; id: string }
  // Permissions
  | { type: "permission-request"; permissionId: string; toolName: string; description: string; options?: unknown }
  // Usage / metrics
  | { type: "token_count"; [key: string]: unknown }

/** Provider identifier used in ACP envelopes. */
export type ACPProvider = "gemini" | "codex" | "claude" | "consortium-code"

// ---------------------------------------------------------------------------
// Session metadata (mirrors consortium-cli's Metadata)
// ---------------------------------------------------------------------------

/** Metadata stored alongside a Consortium session (encrypted at rest). */
export interface ConsortiumSessionMetadata {
  path: string
  host: string
  version?: string
  name?: string
  os?: string
  summary?: { text: string; updatedAt: number }
  machineId?: string
  tools?: string[]
  slashCommands?: string[]
  homeDir: string
  consortiumHomeDir: string
  consortiumLibDir: string
  consortiumToolsDir: string
  startedFromDaemon?: boolean
  hostPid?: number
  startedBy?: "daemon" | "terminal"
  lifecycleState?: "running" | "archiveRequested" | "archived" | string
  lifecycleStateSince?: number
  archivedBy?: string
  archiveReason?: string
  flavor?: string
  firstMessage?: string
}

// ---------------------------------------------------------------------------
// Bridge configuration
// ---------------------------------------------------------------------------

/** Options required to connect the bridge to a Consortium server. */
export interface ConsortiumBridgeOptions {
  /** Full URL of the Consortium server (e.g. `https://api.consortium-servers.com`). */
  serverUrl: string
  /** Bearer / auth token for Socket.IO authentication. */
  token: string
  /** Unique tag used when creating the session on the server. */
  sessionTag: string
  /** Machine identifier (persisted in ~/.consortium). */
  machineId: string
  /** Working directory of the current OpenCode instance. */
  cwd: string
  /** Session flavor — always `consortium-code` for this bridge. */
  flavor: "consortium-code"
  /** 32-byte encryption key for E2E encryption. */
  encryptionKey: Uint8Array
  /** Encryption variant to use. */
  encryptionVariant: "legacy" | "dataKey"
  /** Pre-existing Consortium session ID (from API create call). */
  sessionId: string
}

// ---------------------------------------------------------------------------
// Socket.IO event shapes (subset relevant to the bridge)
// ---------------------------------------------------------------------------

/** Shape of the `update` event received from the server. */
export interface ServerUpdate {
  id: string
  seq: number
  body:
    | {
        t: "new-message"
        sid: string
        message: { id: string; seq: number; content: { t: "encrypted"; c: string } }
      }
    | {
        t: "update-session"
        sid: string
        metadata?: { version: number; value: string } | null
        agentState?: { version: number; value: string | null } | null
      }
    | {
        t: "update-machine"
        machineId: string
        metadata?: { version: number; value: string } | null
        daemonState?: { version: number; value: string | null } | null
      }
  createdAt: number
}

/** Inbound user message after decryption (matches consortium-cli UserMessage). */
export interface ConsortiumUserMessage {
  role: "user"
  content: { type: "text"; text: string }
  localKey?: string
  meta?: {
    sentFrom?: string
    permissionMode?: string
    model?: string | null
    fallbackModel?: string | null
    customSystemPrompt?: string | null
    appendSystemPrompt?: string | null
    allowedTools?: string[] | null
    disallowedTools?: string[] | null
  }
}
