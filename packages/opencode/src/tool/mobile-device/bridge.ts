/**
 * Mobile-device daemon bridge (agent side).
 *
 * The `mobile_device` tools never talk to a simulator/emulator directly. They
 * emit a {@link DeviceControlRequest} over the SAME session channel the rest of
 * the fork uses to reach the daemon (`ConsortiumBridge` → Socket.IO relay →
 * daemon `deviceHost`), and await the matching {@link DeviceControlResult}. This
 * mirrors how the browser/computer-use tooling bridges to its daemon host: the
 * tool builds a typed control request, the host executes it against the real
 * `DeviceController` backend, and returns a result.
 *
 * This module defines the thin `DeviceBridge` seam the tools depend on plus a
 * settable resolver so the integration layer can inject the live transport
 * without the tools importing socket/crypto internals (and so unit tests can
 * inject a fake). See README.md "Integration TODOs" for the exact wiring.
 *
 * Observation model — screenshot-per-action (like Claude's computer use):
 * every state-changing verb calls {@link DeviceBridge.screenshot} afterwards and
 * surfaces the fresh frame so the model can see the result of its action. The
 * frame that crosses the relay is E2EE (`DeviceFrame.sealed`), but the agent
 * tools run on the Station where the session DEK lives, so the bridge exposes an
 * optional {@link DeviceBridge.decodeFrame} to turn a sealed frame into raw
 * image bytes for local model observation. When `decodeFrame` is unavailable the
 * tool degrades to a textual frame reference (seq + dimensions).
 *
 * @module tool/mobile-device/bridge
 */

import type {
  DeviceControlMethod,
  DeviceControlRequest,
  DeviceFrame,
  DeviceInputEvent,
} from "@consortium/device-protocol"

/** Raw (decrypted) image for local agent observation. */
export interface DecodedFrame {
  /** e.g. "image/jpeg" or "image/png". */
  mime: string
  /** Decoded frame pixels. */
  bytes: Uint8Array
  width: number
  height: number
  seq: number
}

/**
 * The seam the tools call. One implementation is the live transport (wired in
 * the fork's session bootstrap over `ConsortiumBridge`); another is the in-test
 * fake. Methods correspond 1:1 to `DeviceController` verbs and are dispatched as
 * `DeviceControlRequest`s under the hood.
 */
export interface DeviceBridge {
  /**
   * Send a control request to the daemon `deviceHost` and resolve with the
   * result payload (already unwrapped from `DeviceControlResult`). Rejects with
   * the daemon-supplied error string when `ok:false`.
   */
  control<T = unknown>(req: {
    method: DeviceControlMethod
    deviceId?: string
    params?: Record<string, unknown>
  }): Promise<T>

  /**
   * Inject an already-normalized input event. On the wire this is sealed +
   * nonce-stamped by deviceHost's client shim; the tool only supplies the
   * normalized {@link DeviceInputEvent}. Coordinates are 0..1 of the device
   * screen (never client pixels) per the frozen contract.
   */
  input(deviceId: string, event: DeviceInputEvent): Promise<void>

  /** Fetch a single fresh sealed frame for observation. */
  screenshot(deviceId: string): Promise<DeviceFrame>

  /**
   * Optional: decode a sealed frame to raw image bytes for local model
   * observation (Station-side only — the DEK never leaves the Station). Absent
   * in server/relay contexts, where the tool falls back to a textual reference.
   */
  decodeFrame?(frame: DeviceFrame): Promise<DecodedFrame> | DecodedFrame
}

/**
 * Build the wire `DeviceControlRequest` for a verb. Exported so both the live
 * transport and tests share one shape; `id` correlates the result.
 */
export function makeControlRequest(
  method: DeviceControlMethod,
  deviceId: string | undefined,
  params: Record<string, unknown> | undefined,
  id: string,
): DeviceControlRequest {
  return {
    type: "control",
    id,
    ...(deviceId !== undefined ? { deviceId } : {}),
    method,
    ...(params !== undefined ? { params } : {}),
  }
}

// ---------------------------------------------------------------------------
// Resolver — injected by the integration layer; overridable in tests.
// ---------------------------------------------------------------------------

let resolver: (() => DeviceBridge | undefined) | undefined

/**
 * Register how the tools obtain the live bridge for the current session. Called
 * once from the fork's session bootstrap after `ConsortiumBridge.connect()`.
 * See README.md.
 */
export function setDeviceBridgeResolver(fn: () => DeviceBridge | undefined): void {
  resolver = fn
}

/** Test-only: inject a fake bridge (or clear with `undefined`). */
export function __setDeviceBridgeForTest(bridge: DeviceBridge | undefined): void {
  resolver = bridge ? () => bridge : undefined
}

/**
 * Resolve the active bridge or throw a clear error. Thrown when no mobile
 * device transport is wired for this session (e.g. running headless CLI with no
 * daemon deviceHost attached).
 */
export function requireDeviceBridge(): DeviceBridge {
  const bridge = resolver?.()
  if (!bridge)
    throw new Error(
      "No mobile device host is attached to this session. The mobile_device tools require a running daemon deviceHost (iOS simulator / Android emulator backend) bridged over the session channel.",
    )
  return bridge
}
