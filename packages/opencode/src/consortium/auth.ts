/**
 * Consortium authentication module for the OpenCode fork.
 *
 * Implements the same ephemeral-keypair auth flow as consortium-cli:
 *   1. Generate TweetNaCl box keypair
 *   2. POST /v1/auth/request with the public key
 *   3. Either open a browser (web) or display a QR code (mobile)
 *   4. Poll until the server returns an encrypted token
 *   5. Decrypt with the ephemeral secret and persist credentials
 *
 * Credentials are stored in two places:
 *   - OpenCode's auth.json via Auth.set("consortium", ...)
 *   - ~/.opencode/consortium-credentials.json as a backup (mode 0o600)
 */

import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises"
import path from "node:path"
import tweetnacl from "tweetnacl"
import { Auth } from "@/auth"
import { Global } from "@/global"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ConsortiumCredentials {
  token: string
  encryptionPublicKey: string
  machineKey: string
  machineId: string
}

// ---------------------------------------------------------------------------
// Encoding helpers (self-contained — no dependency on consortium-cli)
// ---------------------------------------------------------------------------

function encodeBase64(buffer: Uint8Array): string {
  return Buffer.from(buffer).toString("base64")
}

function encodeBase64Url(buffer: Uint8Array): string {
  return Buffer.from(buffer)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"))
}

// ---------------------------------------------------------------------------
// Decryption (matches consortium-cli's decryptWithEphemeralKey)
// ---------------------------------------------------------------------------

function decryptWithEphemeralKey(
  encryptedBundle: Uint8Array,
  recipientSecretKey: Uint8Array,
): Uint8Array | null {
  // Bundle layout: ephemeral public key (32) + nonce (24) + ciphertext
  const ephemeralPublicKey = encryptedBundle.slice(0, 32)
  const nonce = encryptedBundle.slice(32, 32 + tweetnacl.box.nonceLength)
  const encrypted = encryptedBundle.slice(32 + tweetnacl.box.nonceLength)

  return tweetnacl.box.open(encrypted, nonce, ephemeralPublicKey, recipientSecretKey) ?? null
}

// ---------------------------------------------------------------------------
// Credential file paths
// ---------------------------------------------------------------------------

const BACKUP_DIR = path.join(Global.Path.data)
const BACKUP_FILE = path.join(BACKUP_DIR, "consortium-credentials.json")

// ---------------------------------------------------------------------------
// Public API — credential persistence
// ---------------------------------------------------------------------------

/**
 * Check whether Consortium credentials exist (in either storage location).
 */
export async function hasConsortiumCredentials(): Promise<boolean> {
  return (await readConsortiumCredentials()) !== null
}

/**
 * Read stored Consortium credentials.
 *
 * Tries OpenCode's auth store first, then falls back to the backup JSON file.
 */
export async function readConsortiumCredentials(): Promise<ConsortiumCredentials | null> {
  // Try OpenCode auth store
  try {
    const info = await Auth.get("consortium")
    if (info && info.type === "api" && info.metadata) {
      const meta = info.metadata
      if (meta.token && meta.encryptionPublicKey && meta.machineKey && meta.machineId) {
        return {
          token: meta.token,
          encryptionPublicKey: meta.encryptionPublicKey,
          machineKey: meta.machineKey,
          machineId: meta.machineId,
        }
      }
    }
  } catch {
    // Fall through to backup
  }

  // Fallback: backup JSON
  try {
    if (!existsSync(BACKUP_FILE)) return null
    const raw = await readFile(BACKUP_FILE, "utf8")
    const parsed = JSON.parse(raw) as ConsortiumCredentials
    if (parsed.token && parsed.encryptionPublicKey && parsed.machineKey && parsed.machineId) {
      return parsed
    }
  } catch {
    // Corrupted or missing
  }

  return null
}

/**
 * Store Consortium credentials in both OpenCode auth store and backup file.
 */
export async function writeConsortiumCredentials(creds: ConsortiumCredentials): Promise<void> {
  // Write to OpenCode auth store
  await Auth.set("consortium", {
    type: "api" as const,
    key: creds.token,
    metadata: {
      token: creds.token,
      encryptionPublicKey: creds.encryptionPublicKey,
      machineKey: creds.machineKey,
      machineId: creds.machineId,
    },
  })

  // Write backup file
  if (!existsSync(BACKUP_DIR)) {
    await mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 })
  }
  await writeFile(BACKUP_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 })
}

/**
 * Remove Consortium credentials from all storage locations.
 */
export async function clearConsortiumCredentials(): Promise<void> {
  try {
    await Auth.remove("consortium")
  } catch {
    // Ignore
  }
  try {
    if (existsSync(BACKUP_FILE)) {
      await unlink(BACKUP_FILE)
    }
  } catch {
    // Ignore
  }
}

// ---------------------------------------------------------------------------
// Public API — authentication flow
// ---------------------------------------------------------------------------

export interface ConsortiumAuthOptions {
  serverUrl: string
  webappUrl: string
  method: "web" | "mobile"
}

/**
 * Authenticate with the Consortium server.
 *
 * Supports two methods:
 *   - **web**: opens a browser URL for browser-based auth
 *   - **mobile**: prints a QR code string for scanning with the Consortium app
 *
 * Returns credentials on success, or null on failure / cancellation.
 */
export async function consortiumAuth(opts: ConsortiumAuthOptions): Promise<ConsortiumCredentials | null> {
  const { serverUrl, webappUrl, method } = opts

  // 1. Generate ephemeral keypair
  const secret = new Uint8Array(randomBytes(32))
  const keypair = tweetnacl.box.keyPair.fromSecretKey(secret)

  // 2. Register the ephemeral public key with the server
  try {
    const response = await fetch(`${serverUrl}/v1/auth/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: encodeBase64(keypair.publicKey), supportsV2: true }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      console.error("Failed to create authentication request. Is the server reachable?")
      return null
    }
  } catch (error) {
    console.error("Failed to create authentication request. Is the server reachable?")
    return null
  }

  // 3. Present auth URL to the user
  if (method === "web") {
    const webUrl = `${webappUrl}/terminal/connect#key=${encodeBase64Url(keypair.publicKey)}`
    console.log("\nOpen this URL in your browser to authenticate:\n")
    console.log(`  ${webUrl}\n`)

    // Try to open the browser automatically
    try {
      const open = (await import("open")).default
      await open(webUrl)
      console.log("(browser opened automatically)")
    } catch {
      // Non-fatal — user can copy-paste the URL
    }
  } else {
    const qrUrl = `consortium://terminal?${encodeBase64Url(keypair.publicKey)}`
    console.log("\nScan this QR code with your Consortium mobile app:\n")

    try {
      const qrcode = await import("qrcode-terminal")
      qrcode.generate(qrUrl, { small: true }, (code: string) => {
        console.log(code)
      })
    } catch {
      // If qrcode-terminal is unavailable, just show the URL
      console.log("(qrcode-terminal not available — use the URL below)")
    }

    console.log(`\nOr enter this URL manually: ${qrUrl}\n`)
  }

  // 4. Poll for authorization
  return await pollForAuth(serverUrl, keypair)
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 2_000
const POLL_TIMEOUT_MS = 300_000 // 5 minutes

async function pollForAuth(
  serverUrl: string,
  keypair: tweetnacl.BoxKeyPair,
): Promise<ConsortiumCredentials | null> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  let dots = 0

  process.stdout.write("Waiting for authentication")

  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS)

    try {
      const response = await fetch(`${serverUrl}/v1/auth/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: encodeBase64(keypair.publicKey), supportsV2: true }),
        signal: AbortSignal.timeout(10_000),
      })

      if (response.ok) {
        const data = (await response.json()) as any

        if (data.state === "authorized") {
          const token = data.token as string
          const encryptedResponse = decodeBase64(data.response)
          const decrypted = decryptWithEphemeralKey(encryptedResponse, keypair.secretKey)

          if (!decrypted) {
            console.log("\n\nFailed to decrypt authentication response.")
            return null
          }

          // Generate a machine key and machine ID for this installation
          const machineKey = randomBytes(32)
          const machineId = crypto.randomUUID()

          let encryptionPublicKey: string

          if (decrypted.length === 32) {
            // Legacy flow: the 32 bytes are the encryption secret
            encryptionPublicKey = encodeBase64(decrypted)
          } else if (decrypted[0] === 0) {
            // v2 flow: first byte is version, next 32 bytes are the public key
            encryptionPublicKey = encodeBase64(decrypted.slice(1, 33))
          } else {
            console.log("\n\nUnrecognized auth response format.")
            return null
          }

          const creds: ConsortiumCredentials = {
            token,
            encryptionPublicKey,
            machineKey: encodeBase64(machineKey),
            machineId,
          }

          await writeConsortiumCredentials(creds)
          console.log("\n\nAuthentication successful.\n")
          return creds
        }
      }
    } catch {
      // Network hiccup — keep polling
    }

    // Animate the waiting dots
    dots = (dots + 1) % 4
    process.stdout.write(`\rWaiting for authentication${".".repeat(dots)}${"   ".slice(dots)}`)
  }

  console.log("\n\nAuthentication timed out.")
  return null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
