/**
 * Consortium Session Bridge — Barrel Exports
 *
 * Re-exports the bridge class, encryption utilities, and shared types so
 * consumers can import everything from a single path:
 *
 * ```ts
 * import { ConsortiumBridge, encrypt, decrypt } from "@/consortium"
 * ```
 *
 * @module consortium
 */

export { ConsortiumBridge } from "./bridge"

export {
  encrypt,
  decrypt,
  encodeBase64,
  decodeBase64,
  type EncryptionVariant,
} from "./encryption"

export type {
  ACPMessageData,
  ACPProvider,
  ConsortiumBridgeOptions,
  ConsortiumSessionMetadata,
  ConsortiumUserMessage,
  ServerUpdate,
} from "./types"

export {
  consortiumAuth,
  readConsortiumCredentials,
  writeConsortiumCredentials,
  clearConsortiumCredentials,
  hasConsortiumCredentials,
  type ConsortiumCredentials,
  type ConsortiumAuthOptions,
} from "./auth"

export { AuthCommand, BillingCommand } from "./cli-commands"
