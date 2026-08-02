/**
 * Managed-settings kill-switch + consent gating for the `mobile_device` tools.
 *
 * Two independent gates, mirroring how the browser/computer-use tools gate:
 *
 *  1. **Managed kill-switch** — `disableMobileDeviceTools`. When set by a
 *     managed/enterprise policy, every verb refuses immediately with a stable
 *     message and never touches the bridge. This is org policy, not per-call
 *     consent: it cannot be prompted around.
 *
 *  2. **Per-call consent / permission mode** — driving a device (control +
 *     screenshots) needs one-time, per-device consent; `build`/`open_url`
 *     follow the session's normal permission mode. This is expressed through
 *     the standard `ctx.ask({ permission, patterns, always, metadata })` path
 *     so it shares the fork's allow/deny/ask ruleset and "always allow" UX.
 *
 * The managed flag is read from config (`experimental.disableMobileDeviceTools`)
 * with an env override (`CONSORTIUM_DISABLE_MOBILE_DEVICE_TOOLS`) so a managed
 * profile can force it without editing user config. The env override is what a
 * locked-down Station uses. See README.md for the exact config key add.
 *
 * @module tool/mobile-device/policy
 */

import { Config } from "../../config/config"

export const MOBILE_TOOLS_DISABLED_MESSAGE =
  "mobile_device tools are disabled by a managed setting (disableMobileDeviceTools). Contact your administrator to enable live mobile device preview."

/** True truthy env values. */
function envTruthy(v: string | undefined): boolean {
  return v === "1" || v === "true" || v === "yes"
}

/**
 * Whether the managed kill-switch is engaged. Reads the env override first
 * (managed profiles / Station lockdown), then the config flag.
 *
 * NOTE: `experimental.disableMobileDeviceTools` is not yet a declared key in
 * `config.ts` (owned by another track). Config is read defensively so this
 * resolves to `false` until that key lands, and honors it once it does.
 */
export async function mobileToolsDisabled(): Promise<boolean> {
  // Read straight from process.env: the managed override must work even outside
  // an Instance async-context (e.g. very early boot / headless invocation).
  if (envTruthy(process.env["CONSORTIUM_DISABLE_MOBILE_DEVICE_TOOLS"])) return true
  try {
    const cfg = (await Config.get()) as { experimental?: { disableMobileDeviceTools?: boolean } }
    return cfg.experimental?.disableMobileDeviceTools === true
  } catch {
    return false
  }
}

/** Throw if the managed kill-switch is engaged. Call at the top of every verb. */
export async function assertMobileToolsEnabled(): Promise<void> {
  if (await mobileToolsDisabled()) throw new Error(MOBILE_TOOLS_DISABLED_MESSAGE)
}

/**
 * Consent classes:
 *  - `control` — driving the device (tap/swipe/text/button/screenshot/boot/…).
 *    One-time, per-device: once the user allows a given `deviceId`, subsequent
 *    control on that device is silent (`always: [deviceId]`).
 *  - `build` — `build`/`open_url`: follows the session permission mode like any
 *    other action; not device-scoped.
 */
export type ConsentClass = "control" | "build"

export interface AskFn {
  (input: {
    permission: string
    patterns: string[]
    always: string[]
    metadata: Record<string, unknown>
  }): Promise<void>
}

/**
 * Run the appropriate consent prompt for a verb. `ask` is `ctx.ask` from the
 * tool context; it resolves when allowed and throws/rejects when denied, so the
 * caller just `await consent(...)`.
 */
export async function consent(
  ask: AskFn,
  cls: ConsentClass,
  opts: { deviceId?: string; verb: string; metadata?: Record<string, unknown> },
): Promise<void> {
  if (cls === "control") {
    const device = opts.deviceId ?? "*"
    await ask({
      permission: "mobile_device",
      // Per-device pattern so consent is granted once per device.
      patterns: [device],
      always: [device],
      metadata: { verb: opts.verb, deviceId: opts.deviceId, ...opts.metadata },
    })
    return
  }
  // build / open_url — session permission mode, not device-scoped.
  await ask({
    permission: "mobile_device_build",
    patterns: ["*"],
    always: ["*"],
    metadata: { verb: opts.verb, ...opts.metadata },
  })
}
