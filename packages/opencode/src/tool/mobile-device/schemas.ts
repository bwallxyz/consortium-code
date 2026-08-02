/**
 * Fork-zod parameter schemas for the `mobile_device` tools.
 *
 * These MIRROR the frozen contract's per-method `*InputSchema` (see
 * `@consortium/device-protocol`) — same fields, same 0..1 normalized
 * coordinate bounds, same enum members, same `url` validation — but are built
 * with the FORK's `zod` instance so `Tool.wrap` can parse them.
 *
 * Why not import the contract schemas directly: the contract package resolves
 * its own `zod` dependency; the fork parses tool `parameters` with its own
 * `zod`. Passing a schema built by one zod to the other throws
 * "expected a Zod schema". The contract remains the source of truth for the
 * WIRE types; `mobile-device.test.ts` asserts these mirrors stay shape-equal to
 * the contract so drift is caught.
 *
 * @module tool/mobile-device/schemas
 */

import z from "zod"

const norm = () => z.number().min(0).max(1)

export const HARDWARE_BUTTONS = ["home", "lock", "volup", "voldown", "back", "appswitch", "rotate"] as const

export const DevicePlatformParam = z.enum(["ios", "android"])

// --- Contract control-plane inputs (mirrors) -------------------------------

export const ListDevicesParams = z.object({
  platform: DevicePlatformParam.optional().describe("Filter to a platform (ios | android). Omit for all."),
})

export const BootParams = z.object({
  platform: DevicePlatformParam.describe("Device platform to boot: ios | android"),
  avdOrRuntime: z
    .string()
    .describe("iOS runtime/device-type (e.g. 'iPhone 16 Pro' / a runtime id) or Android AVD name"),
})

const StreamOptsPartial = z
  .object({
    codec: z.enum(["jpeg", "h264"]).optional(),
    maxFps: z.number().int().min(1).max(60).optional(),
    maxLongEdge: z.number().int().positive().optional(),
    quality: z.number().min(0).max(1).optional(),
  })
  .partial()

export const AttachParams = z.object({
  deviceId: z.string().describe("Target device id"),
  opts: StreamOptsPartial.optional().describe("Optional stream tuning (codec/fps/quality/long-edge)"),
})

export const ScreenshotParams = z.object({
  deviceId: z.string().describe("Target device id"),
})

export const InstallParams = z.object({
  deviceId: z.string().describe("Target device id"),
  artifactPath: z.string().describe("Path to the built .app (iOS) or .apk (Android)"),
})

export const LaunchParams = z.object({
  deviceId: z.string().describe("Target device id"),
  bundleOrPkg: z.string().describe("iOS bundle id or Android package name"),
})

export const OpenUrlParams = z.object({
  deviceId: z.string().describe("Target device id"),
  url: z.string().url().describe("URL or deep link to open (https:// or a custom app scheme)"),
})

const BuildSpecParam = z.object({
  platform: DevicePlatformParam,
  projectPath: z.string().describe(".xcodeproj/.xcworkspace dir or gradle module root"),
  scheme: z.string().optional().describe("iOS scheme / Android variant"),
  configuration: z.string().optional().describe("Debug / Release"),
  deviceId: z.string().optional().describe("Device to install onto after a successful build"),
})

export const BuildParams = z.object({
  spec: BuildSpecParam.describe("What to build"),
})

export const BuildStatusParams = z.object({
  handle: z.object({ buildId: z.string() }).describe("Handle returned by mobile_build"),
})

export const ShutdownParams = z.object({
  deviceId: z.string().describe("Target device id"),
})

// --- Input verbs (normalized 0..1 coords) ----------------------------------

export const TapParams = z.object({
  deviceId: z.string().describe("Target device id"),
  x: norm().describe("Normalized X (0..1) of the device screen — 0=left, 1=right"),
  y: norm().describe("Normalized Y (0..1) of the device screen — 0=top, 1=bottom"),
})

export const SwipeParams = z.object({
  deviceId: z.string().describe("Target device id"),
  fromX: norm().describe("Start X, normalized 0..1"),
  fromY: norm().describe("Start Y, normalized 0..1"),
  toX: norm().describe("End X, normalized 0..1"),
  toY: norm().describe("End Y, normalized 0..1"),
  durationMs: z.number().int().min(0).default(300).describe("Total swipe duration in ms"),
})

export const TouchPathParams = z.object({
  deviceId: z.string().describe("Target device id"),
  points: z
    .array(
      z.object({
        x: norm().describe("Normalized X 0..1"),
        y: norm().describe("Normalized Y 0..1"),
        dtMs: z.number().int().min(0).describe("Delay in ms BEFORE this point (first point = initial hold)"),
      }),
    )
    .min(2)
    .describe("Timed single-finger path in NORMALIZED coords (fling / long-press-drag / multi-segment)"),
})

export const TextParams = z.object({
  deviceId: z.string().describe("Target device id"),
  text: z.string().describe("Text to type into the currently focused field"),
})

export const ButtonParams = z.object({
  deviceId: z.string().describe("Target device id"),
  button: z
    .enum(HARDWARE_BUTTONS)
    .describe("Hardware button: home | lock | volup | voldown | back (android) | appswitch (android) | rotate"),
})
