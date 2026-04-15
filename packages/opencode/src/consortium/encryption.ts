/**
 * Consortium E2E Encryption Module
 *
 * Self-contained encryption layer supporting two variants:
 *
 * **Legacy (TweetNaCl secretbox)**
 *   Wire format: `[nonce:24][ciphertext:variable]`
 *   - 24-byte random nonce (XSalsa20-Poly1305)
 *   - Ciphertext includes built-in 16-byte Poly1305 authenticator
 *
 * **DataKey (AES-256-GCM via Node.js crypto)**
 *   Wire format: `[version:1(0x00)][nonce:12][ciphertext:variable][authTag:16]`
 *   - 1-byte version prefix (currently always 0x00)
 *   - 12-byte random IV (NIST-recommended for GCM)
 *   - Variable-length ciphertext
 *   - 16-byte GCM authentication tag appended at the end
 *
 * Both variants JSON-serialize the plaintext before encryption and JSON-parse
 * after decryption. Encrypted output is typically base64-encoded before being
 * sent over Socket.IO as `{ sid, message: base64string }`.
 *
 * External dependency: `tweetnacl` (for legacy variant only).
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import tweetnacl from 'tweetnacl';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EncryptionVariant = 'legacy' | 'dataKey';

// ---------------------------------------------------------------------------
// Base64 encoding / decoding
// ---------------------------------------------------------------------------

/**
 * Encode a Uint8Array to a base64 string.
 *
 * @param data     - The bytes to encode.
 * @param encoding - `'base64'` (default) for standard Base64, or `'base64url'`
 *                   for the URL-safe variant (RFC 4648 §5, no padding).
 */
export function encodeBase64(data: Uint8Array, encoding: 'base64' | 'base64url' = 'base64'): string {
  if (encoding === 'base64url') {
    return encodeBase64Url(data);
  }
  return Buffer.from(data).toString('base64');
}

/**
 * Encode a Uint8Array to a URL-safe base64 string (RFC 4648 §5).
 *
 * Uses `-` instead of `+`, `_` instead of `/`, and strips `=` padding.
 */
export function encodeBase64Url(data: Uint8Array): string {
  return Buffer.from(data)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/**
 * Decode a base64 (or base64url) string to a Uint8Array.
 *
 * Automatically handles both standard base64 and base64url inputs — the
 * `variant` parameter is accepted for explicitness but base64url strings are
 * normalised to standard base64 before decoding regardless.
 *
 * @param str     - The base64-encoded string.
 * @param variant - Hint about the encoding variant (default `'base64'`).
 *                  When `'base64url'`, `-`/`_` are mapped back and padding is restored.
 */
export function decodeBase64(str: string, variant: 'base64' | 'base64url' = 'base64'): Uint8Array {
  if (variant === 'base64url') {
    const base64Standard = str
      .replaceAll('-', '+')
      .replaceAll('_', '/')
      + '='.repeat((4 - str.length % 4) % 4);
    return new Uint8Array(Buffer.from(base64Standard, 'base64'));
  }
  return new Uint8Array(Buffer.from(str, 'base64'));
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Generate cryptographically secure random bytes. */
function getRandomBytes(size: number): Uint8Array {
  return new Uint8Array(randomBytes(size));
}

// ---------------------------------------------------------------------------
// Legacy variant – TweetNaCl secretbox (XSalsa20-Poly1305)
// ---------------------------------------------------------------------------

/**
 * Encrypt with the **legacy** variant.
 *
 * Wire format produced:
 * ```
 * [nonce : 24 bytes][ciphertext : variable]
 * ```
 * The ciphertext includes a 16-byte Poly1305 MAC appended internally by
 * TweetNaCl's `secretbox`.
 *
 * @param content - Arbitrary JSON-serializable value.
 * @param key     - 32-byte shared secret.
 * @returns       - The binary bundle (nonce + ciphertext).
 */
function encryptLegacy(content: unknown, key: Uint8Array): Uint8Array {
  const nonce = getRandomBytes(tweetnacl.secretbox.nonceLength); // 24 bytes
  const plaintext = new TextEncoder().encode(JSON.stringify(content));
  const ciphertext = tweetnacl.secretbox(plaintext, nonce, key);

  const bundle = new Uint8Array(nonce.length + ciphertext.length);
  bundle.set(nonce);
  bundle.set(ciphertext, nonce.length);
  return bundle;
}

/**
 * Decrypt a **legacy** bundle.
 *
 * @param bundle - `[nonce:24][ciphertext:variable]`
 * @param key    - 32-byte shared secret.
 * @returns      - The parsed JSON value, or `null` on failure (bad key / corrupt data).
 */
function decryptLegacy(bundle: Uint8Array, key: Uint8Array): unknown | null {
  if (bundle.length <= tweetnacl.secretbox.nonceLength) {
    return null;
  }

  const nonce = bundle.slice(0, tweetnacl.secretbox.nonceLength);
  const ciphertext = bundle.slice(tweetnacl.secretbox.nonceLength);
  const decrypted = tweetnacl.secretbox.open(ciphertext, nonce, key);

  if (!decrypted) {
    return null;
  }

  try {
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// DataKey variant – AES-256-GCM via Node.js crypto
// ---------------------------------------------------------------------------

/** Current wire-format version byte for the DataKey variant. */
const DATA_KEY_VERSION = 0x00;
/** GCM nonce length in bytes (NIST SP 800-38D recommendation). */
const GCM_NONCE_LENGTH = 12;
/** GCM authentication tag length in bytes. */
const GCM_AUTH_TAG_LENGTH = 16;
/** Minimum valid bundle size: version(1) + nonce(12) + authTag(16). */
const DATA_KEY_MIN_BUNDLE = 1 + GCM_NONCE_LENGTH + GCM_AUTH_TAG_LENGTH;

/**
 * Encrypt with the **dataKey** variant (AES-256-GCM).
 *
 * Wire format produced:
 * ```
 * [version : 1 byte (0x00)]
 * [nonce   : 12 bytes]
 * [ciphertext : variable]
 * [authTag : 16 bytes]
 * ```
 *
 * @param content - Arbitrary JSON-serializable value.
 * @param key     - 32-byte AES-256 key.
 * @returns       - The binary bundle.
 */
function encryptDataKey(content: unknown, key: Uint8Array): Uint8Array {
  const nonce = getRandomBytes(GCM_NONCE_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);

  const plaintext = new TextEncoder().encode(JSON.stringify(content));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const bundle = new Uint8Array(1 + GCM_NONCE_LENGTH + encrypted.length + GCM_AUTH_TAG_LENGTH);
  bundle.set([DATA_KEY_VERSION], 0);
  bundle.set(nonce, 1);
  bundle.set(new Uint8Array(encrypted), 1 + GCM_NONCE_LENGTH);
  bundle.set(new Uint8Array(authTag), 1 + GCM_NONCE_LENGTH + encrypted.length);

  return bundle;
}

/**
 * Decrypt a **dataKey** bundle (AES-256-GCM).
 *
 * @param bundle - `[version:1][nonce:12][ciphertext:variable][authTag:16]`
 * @param key    - 32-byte AES-256 key.
 * @returns      - The parsed JSON value, or `null` on failure.
 */
function decryptDataKey(bundle: Uint8Array, key: Uint8Array): unknown | null {
  if (bundle.length < DATA_KEY_MIN_BUNDLE) {
    return null;
  }
  if (bundle[0] !== DATA_KEY_VERSION) {
    return null;
  }

  const nonce = bundle.slice(1, 1 + GCM_NONCE_LENGTH);
  const authTag = bundle.slice(bundle.length - GCM_AUTH_TAG_LENGTH);
  const ciphertext = bundle.slice(1 + GCM_NONCE_LENGTH, bundle.length - GCM_AUTH_TAG_LENGTH);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Unified public API
// ---------------------------------------------------------------------------

/**
 * Encrypt an arbitrary JSON-serializable value.
 *
 * The value is `JSON.stringify`-ed, then encrypted with the chosen variant.
 * The returned `Uint8Array` is the binary bundle described in the module-level
 * JSDoc. Callers typically base64-encode the result via {@link encodeBase64}
 * before transmitting over the wire.
 *
 * @param key     - Encryption key (32 bytes for both variants).
 * @param variant - `'legacy'` for TweetNaCl secretbox, `'dataKey'` for AES-256-GCM.
 * @param content - Any JSON-serializable value.
 */
export function encrypt(key: Uint8Array, variant: EncryptionVariant, content: unknown): Uint8Array {
  if (variant === 'legacy') {
    return encryptLegacy(content, key);
  }
  return encryptDataKey(content, key);
}

/**
 * Decrypt a binary bundle back to the original value.
 *
 * Returns `null` when decryption fails (wrong key, corrupted data, unknown
 * version byte, etc.) rather than throwing — callers should handle the `null`
 * case explicitly.
 *
 * @param key        - Decryption key (must match the key used during encryption).
 * @param variant    - Must match the variant used during encryption.
 * @param ciphertext - The binary bundle produced by {@link encrypt}.
 */
export function decrypt(key: Uint8Array, variant: EncryptionVariant, ciphertext: Uint8Array): unknown {
  if (variant === 'legacy') {
    return decryptLegacy(ciphertext, key);
  }
  return decryptDataKey(ciphertext, key);
}
