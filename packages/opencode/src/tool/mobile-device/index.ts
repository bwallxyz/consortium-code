/**
 * `mobile_device` toolset — agent control of a live iOS simulator / Android
 * emulator (or physical device) surfaced by the daemon `deviceHost`.
 *
 * One `Tool.define` per `DeviceController` verb, each named `mobile_<verb>` and
 * each reusing the frozen contract's per-method `*InputSchema` as its parameter
 * schema (the single source of truth — see `@consortium/device-protocol`).
 * Every verb:
 *   1. refuses if the managed `disableMobileDeviceTools` kill-switch is set,
 *   2. runs the appropriate consent gate (`control` vs `build`),
 *   3. dispatches a `DeviceControlRequest` / input over the daemon bridge,
 *   4. for state-changing verbs, returns a FRESH screenshot so the model can
 *      observe the result (screenshot-per-action, like Claude computer use).
 *
 * Coordinate convention: NORMALIZED 0..1 of the device screen, exactly as the
 * contract's `DeviceInputEventSchema` requires. The model passes 0..1 coords;
 * the daemon backend maps them to device points. Never client pixels. Tools
 * that take coords document this in their description.
 *
 * @module tool/mobile-device
 */

import { Tool } from "../tool"
import type { MessageV2 } from "../../session/message-v2"
import type { DeviceFrame, DeviceInfo } from "@consortium/device-protocol"
import { requireDeviceBridge, type DeviceBridge, type DecodedFrame } from "./bridge"
import { assertMobileToolsEnabled, consent } from "./policy"
import * as Schemas from "./schemas"

// -- Parameter schemas -------------------------------------------------------
// Declared with the FORK's zod (via ./schemas), NOT the contract's compiled
// schema objects: the contract package resolves its own zod instance, and the
// fork's Tool.wrap parses `parameters` with the fork's zod — mixing the two
// throws "expected a Zod schema". `./schemas` mirrors each contract
// `*InputSchema` shape exactly (0..1 norm, enum members, url) so validation is
// identical; the shapes are asserted equivalent to the contract in the tests.
const {
  BootParams,
  AttachParams,
  ScreenshotParams,
  InstallParams,
  LaunchParams,
  OpenUrlParams,
  BuildParams,
  BuildStatusParams,
  ShutdownParams,
  ListDevicesParams,
  TapParams,
  SwipeParams,
  TouchPathParams,
  TextParams,
  ButtonParams,
} = Schemas

// Re-export the seam so the integration layer can wire the live transport
// without reaching into a submodule path.
export {
  setDeviceBridgeResolver,
  __setDeviceBridgeForTest,
  type DeviceBridge,
  type DecodedFrame,
} from "./bridge"

// ---------------------------------------------------------------------------
// Observation helpers — screenshot-per-action
// ---------------------------------------------------------------------------

type Attachment = Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">

/**
 * Turn a fresh sealed frame into model-observable output. Station-side (DEK
 * present) the bridge decodes to raw pixels → image attachment. Otherwise we
 * degrade to a textual frame reference (seq + dims) so the tool still works and
 * the model at least knows the action landed and a new frame exists.
 */
async function observe(
  bridge: DeviceBridge,
  frame: DeviceFrame,
): Promise<{ output: string; attachments?: Attachment[]; frameSeq: number }> {
  if (bridge.decodeFrame) {
    let decoded: DecodedFrame
    try {
      decoded = await bridge.decodeFrame(frame)
    } catch {
      return {
        output: `Screenshot captured (seq ${frame.seq}, ${frame.w}x${frame.h}) but could not be decoded for observation.`,
        frameSeq: frame.seq,
      }
    }
    const b64 = Buffer.from(decoded.bytes).toString("base64")
    return {
      output: `Screenshot captured (seq ${decoded.seq}, ${decoded.width}x${decoded.height}).`,
      attachments: [
        {
          type: "file",
          mime: decoded.mime,
          url: `data:${decoded.mime};base64,${b64}`,
        },
      ],
      frameSeq: decoded.seq,
    }
  }
  return {
    output: `Screenshot frame captured (seq ${frame.seq}, ${frame.w}x${frame.h}, codec ${frame.codec}). Raw pixels are E2EE and rendered on the client; no decoder is attached in this context.`,
    frameSeq: frame.seq,
  }
}

/** Take a fresh screenshot after a mutation and package it for the model. */
async function screenshotAfter(bridge: DeviceBridge, deviceId: string, prefix: string) {
  const frame = await bridge.screenshot(deviceId)
  const obs = await observe(bridge, frame)
  return {
    title: prefix,
    metadata: { deviceId, frameSeq: obs.frameSeq } as Record<string, unknown>,
    output: `${prefix}\n${obs.output}`,
    ...(obs.attachments ? { attachments: obs.attachments } : {}),
  }
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

/** list_devices — no consent, read-only enumeration. */
export const MobileListDevicesTool = Tool.define("mobile_list_devices", {
  description:
    "List available mobile devices (iOS simulators / Android emulators / connected physical devices) the daemon can drive. Read-only.",
  parameters: ListDevicesParams,
  async execute(args, _ctx) {
    await assertMobileToolsEnabled()
    const bridge = requireDeviceBridge()
    const devices = await bridge.control<DeviceInfo[]>({
      method: "listDevices",
      params: args.platform ? { platform: args.platform } : undefined,
    })
    return {
      title: `${devices.length} device(s)`,
      metadata: { devices },
      output: JSON.stringify(devices, null, 2),
    }
  },
})

/** boot — control consent; returns DeviceInfo (no screen yet to shoot). */
export const MobileBootTool = Tool.define("mobile_boot", {
  description:
    "Boot a mobile device by platform + runtime/AVD (iOS runtime-or-device-type, or Android AVD name). Returns the booted device's info (id, screen). Requires one-time device-control consent.",
  parameters: BootParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { verb: "boot", metadata: args })
    const bridge = requireDeviceBridge()
    const info = await bridge.control<DeviceInfo>({
      method: "boot",
      params: { platform: args.platform, avdOrRuntime: args.avdOrRuntime },
    })
    return {
      title: `Booted ${info.name}`,
      metadata: { device: info },
      output: `Booted ${info.name} (${info.platform}/${info.kind}, id=${info.id}, ${info.screen.w}x${info.screen.h}@${info.screen.scale}x).`,
    }
  },
})

/** attach — begin the observation stream; returns a first screenshot. */
export const MobileAttachTool = Tool.define("mobile_attach", {
  description:
    "Attach to a booted device to begin observing it, then return a first screenshot. Requires device-control consent.",
  parameters: AttachParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "attach" })
    const bridge = requireDeviceBridge()
    await bridge.control({ method: "attach", deviceId: args.deviceId, params: { ...args } })
    return screenshotAfter(bridge, args.deviceId, `Attached to ${args.deviceId}.`)
  },
})

/** screenshot — the primary observation verb. */
export const MobileScreenshotTool = Tool.define("mobile_screenshot", {
  description:
    "Capture a fresh screenshot of the device for observation. Use after any action whose result you need to see. Requires device-control consent.",
  parameters: ScreenshotParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "screenshot" })
    const bridge = requireDeviceBridge()
    return screenshotAfter(bridge, args.deviceId, `Screenshot of ${args.deviceId}.`)
  },
})

// --- Input verbs: all coords NORMALIZED 0..1 -------------------------------

/** tap — normalized down+up at a point; screenshot after. */
export const MobileTapTool = Tool.define("mobile_tap", {
  description:
    "Tap the device at a NORMALIZED (0..1) coordinate of the screen (not pixels). Returns a fresh screenshot. Requires device-control consent.",
  parameters: TapParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "tap" })
    const bridge = requireDeviceBridge()
    // A tap is a down+up at the same point, expressed as a 2-point touchPath so
    // it stays a single sealed input on the wire.
    await bridge.input(args.deviceId, {
      kind: "touchPath",
      points: [
        { x: args.x, y: args.y, dtMs: 0 },
        { x: args.x, y: args.y, dtMs: 20 },
      ],
    })
    return screenshotAfter(bridge, args.deviceId, `Tapped (${args.x.toFixed(3)}, ${args.y.toFixed(3)}).`)
  },
})

/** swipe — normalized from→to over a duration; screenshot after. */
export const MobileSwipeTool = Tool.define("mobile_swipe", {
  description:
    "Swipe/drag from one NORMALIZED (0..1) point to another over a duration. Returns a fresh screenshot. Requires device-control consent.",
  parameters: SwipeParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "swipe" })
    const bridge = requireDeviceBridge()
    await bridge.input(args.deviceId, {
      kind: "touchPath",
      points: [
        { x: args.fromX, y: args.fromY, dtMs: 0 },
        { x: args.toX, y: args.toY, dtMs: args.durationMs },
      ],
    })
    return screenshotAfter(bridge, args.deviceId, `Swiped to (${args.toX.toFixed(3)}, ${args.toY.toFixed(3)}).`)
  },
})

/** touch_path — arbitrary timed single-finger path; screenshot after. */
export const MobileTouchPathTool = Tool.define("mobile_touch_path", {
  description:
    "Play a timed single-finger touch path (NORMALIZED 0..1 points, each with a pre-delay in ms) for flings, long-press-drags, or multi-segment gestures. Returns a fresh screenshot. Requires device-control consent.",
  parameters: TouchPathParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "touch_path" })
    const bridge = requireDeviceBridge()
    await bridge.input(args.deviceId, { kind: "touchPath", points: args.points })
    return screenshotAfter(bridge, args.deviceId, `Played touch path (${args.points.length} points).`)
  },
})

/** text — type into focused field; screenshot after. */
export const MobileTextTool = Tool.define("mobile_text", {
  description:
    "Type text into the currently focused input on the device. Returns a fresh screenshot. Requires device-control consent.",
  parameters: TextParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "text" })
    const bridge = requireDeviceBridge()
    await bridge.input(args.deviceId, { kind: "text", text: args.text })
    return screenshotAfter(bridge, args.deviceId, `Typed ${args.text.length} char(s).`)
  },
})

/** button — press a hardware button; screenshot after. */
export const MobileButtonTool = Tool.define("mobile_button", {
  description:
    "Press a hardware button (home, lock, volup, voldown, back, appswitch, rotate). Returns a fresh screenshot. Requires device-control consent.",
  parameters: ButtonParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "button" })
    const bridge = requireDeviceBridge()
    await bridge.input(args.deviceId, { kind: "button", button: args.button })
    return screenshotAfter(bridge, args.deviceId, `Pressed ${args.button}.`)
  },
})

// --- App / build lifecycle -------------------------------------------------

/** open_url — deep-link/URL; build-class consent (session permission mode). */
export const MobileOpenUrlTool = Tool.define("mobile_open_url", {
  description:
    "Open a URL or deep link on the device (e.g. https:// or a custom app scheme). Follows the session permission mode. Returns a fresh screenshot.",
  parameters: OpenUrlParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "build", { verb: "open_url", metadata: { url: args.url, deviceId: args.deviceId } })
    const bridge = requireDeviceBridge()
    await bridge.control({ method: "openUrl", deviceId: args.deviceId, params: { url: args.url } })
    return screenshotAfter(bridge, args.deviceId, `Opened ${args.url}.`)
  },
})

/** install — install a built artifact; control consent. */
export const MobileInstallTool = Tool.define("mobile_install", {
  description:
    "Install a built app artifact (.app / .apk) onto the device. Requires device-control consent.",
  parameters: InstallParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "install", metadata: { artifactPath: args.artifactPath } })
    const bridge = requireDeviceBridge()
    await bridge.control({ method: "install", deviceId: args.deviceId, params: { artifactPath: args.artifactPath } })
    return {
      title: `Installed onto ${args.deviceId}`,
      metadata: { deviceId: args.deviceId, artifactPath: args.artifactPath },
      output: `Installed ${args.artifactPath} onto ${args.deviceId}.`,
    }
  },
})

/** launch — launch an installed app; screenshot after. */
export const MobileLaunchTool = Tool.define("mobile_launch", {
  description:
    "Launch an installed app by bundle id (iOS) or package name (Android). Returns a fresh screenshot. Requires device-control consent.",
  parameters: LaunchParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "launch", metadata: { bundleOrPkg: args.bundleOrPkg } })
    const bridge = requireDeviceBridge()
    await bridge.control({ method: "launch", deviceId: args.deviceId, params: { bundleOrPkg: args.bundleOrPkg } })
    return screenshotAfter(bridge, args.deviceId, `Launched ${args.bundleOrPkg}.`)
  },
})

/** build — kick off xcodebuild/gradle; build-class consent. Async → handle. */
export const MobileBuildTool = Tool.define("mobile_build", {
  description:
    "Start a native build (xcodebuild for iOS, gradle for Android) for the given project spec. Returns a build handle; poll with mobile_build_status. Follows the session permission mode.",
  parameters: BuildParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "build", { verb: "build", metadata: { spec: args.spec } })
    const bridge = requireDeviceBridge()
    const handle = await bridge.control<{ buildId: string }>({ method: "build", params: { spec: args.spec } })
    return {
      title: `Build ${handle.buildId} queued`,
      metadata: { handle },
      output: `Build started (${args.spec.platform}). buildId=${handle.buildId}. Poll mobile_build_status.`,
    }
  },
})

/** build_status — poll a build; read-only, no consent. */
export const MobileBuildStatusTool = Tool.define("mobile_build_status", {
  description: "Poll the status of a build started with mobile_build. Read-only.",
  parameters: BuildStatusParams,
  async execute(args, _ctx) {
    await assertMobileToolsEnabled()
    const bridge = requireDeviceBridge()
    const status = await bridge.control({ method: "buildStatus", params: { handle: args.handle } })
    return {
      title: `Build ${args.handle.buildId}`,
      metadata: { status },
      output: JSON.stringify(status, null, 2),
    }
  },
})

/** shutdown — power off a device; control consent. */
export const MobileShutdownTool = Tool.define("mobile_shutdown", {
  description: "Shut down (power off) a booted device. Requires device-control consent.",
  parameters: ShutdownParams,
  async execute(args, ctx) {
    await assertMobileToolsEnabled()
    await consent(ctx.ask, "control", { deviceId: args.deviceId, verb: "shutdown" })
    const bridge = requireDeviceBridge()
    await bridge.control({ method: "shutdown", deviceId: args.deviceId })
    return {
      title: `Shut down ${args.deviceId}`,
      metadata: { deviceId: args.deviceId },
      output: `Device ${args.deviceId} shut down.`,
    }
  },
})

// ---------------------------------------------------------------------------
// The toolset — import this array in the registry (see README integration).
// ---------------------------------------------------------------------------

export const MobileDeviceTools = [
  MobileListDevicesTool,
  MobileBootTool,
  MobileAttachTool,
  MobileScreenshotTool,
  MobileTapTool,
  MobileSwipeTool,
  MobileTouchPathTool,
  MobileTextTool,
  MobileButtonTool,
  MobileOpenUrlTool,
  MobileInstallTool,
  MobileLaunchTool,
  MobileBuildTool,
  MobileBuildStatusTool,
  MobileShutdownTool,
] as const
