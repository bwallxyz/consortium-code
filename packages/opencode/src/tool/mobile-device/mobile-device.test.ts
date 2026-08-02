/**
 * Unit tests for the `mobile_device` toolset.
 *
 * Runner: `bun:test` — the fork's test convention (the task brief says
 * "match the fork's test convention"; this fork uses bun's vitest-compatible
 * `describe/test/expect`, not standalone vitest). No daemon/simulator is
 * touched: a fake `DeviceBridge` records dispatched control requests + input
 * events and returns canned frames, so we assert behavior in isolation.
 *
 * Coverage:
 *  - schema validation per verb (invalid args rejected via Tool.wrap)
 *  - normalized-coord handling (0..1 accepted; out-of-range rejected; tap/swipe
 *    lowered to normalized touchPath input events)
 *  - screenshot-after-mutation (every state-changing verb calls screenshot())
 *  - managed kill-switch: `disableMobileDeviceTools` disables the whole toolset
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  MobileDeviceTools,
  MobileTapTool,
  MobileSwipeTool,
  MobileButtonTool,
  MobileScreenshotTool,
  MobileBootTool,
  MobileBuildTool,
  MobileListDevicesTool,
  __setDeviceBridgeForTest,
  type DeviceBridge,
} from "./index"
import type { DeviceFrame, DeviceInputEvent } from "@consortium/device-protocol"
import {
  BootInputSchema,
  OpenUrlInputSchema,
  ListDevicesInputSchema,
  DeviceInputEventSchema,
} from "@consortium/device-protocol"

// --- Fake bridge -----------------------------------------------------------

interface Recorded {
  control: { method: string; deviceId?: string; params?: Record<string, unknown> }[]
  input: { deviceId: string; event: DeviceInputEvent }[]
  screenshots: string[]
}

function makeFrame(seq = 1): DeviceFrame {
  return { deviceId: "dev1", seq, codec: "jpeg", w: 390, h: 844, ctMs: 0, sealed: "AAAA" }
}

function fakeBridge(overrides: Partial<DeviceBridge> = {}): { bridge: DeviceBridge; rec: Recorded } {
  const rec: Recorded = { control: [], input: [], screenshots: [] }
  const bridge: DeviceBridge = {
    async control(req) {
      rec.control.push(req)
      switch (req.method) {
        case "listDevices":
          return [] as any
        case "boot":
          return { id: "dev1", platform: "ios", kind: "simulator", name: "iPhone 16", osVersion: "18", screen: { w: 390, h: 844, scale: 3 } } as any
        case "build":
          return { buildId: "bld_1" } as any
        case "buildStatus":
          return { buildId: "bld_1", state: "running" } as any
        default:
          return undefined as any
      }
    },
    async input(deviceId, event) {
      rec.input.push({ deviceId, event })
    },
    async screenshot(deviceId) {
      rec.screenshots.push(deviceId)
      return makeFrame(rec.screenshots.length)
    },
    ...overrides,
  }
  return { bridge, rec }
}

const ctx = {
  sessionID: "ses_test" as any,
  messageID: "msg_test" as any,
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
} as any

afterEach(() => {
  __setDeviceBridgeForTest(undefined)
  delete process.env.CONSORTIUM_DISABLE_MOBILE_DEVICE_TOOLS
})

describe("mobile_device / surface", () => {
  test("exposes all 15 verbs with stable mobile_ ids", async () => {
    const ids = MobileDeviceTools.map((t) => t.id).sort()
    expect(ids).toEqual(
      [
        "mobile_attach",
        "mobile_boot",
        "mobile_build",
        "mobile_build_status",
        "mobile_button",
        "mobile_install",
        "mobile_launch",
        "mobile_list_devices",
        "mobile_open_url",
        "mobile_screenshot",
        "mobile_shutdown",
        "mobile_swipe",
        "mobile_tap",
        "mobile_text",
        "mobile_touch_path",
      ].sort(),
    )
  })
})

describe("mobile_device / schema validation", () => {
  test("tap rejects out-of-range normalized coords", async () => {
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const tap = await MobileTapTool.init()
    await expect(tap.execute({ deviceId: "dev1", x: 1.5, y: 0.5 } as any, ctx)).rejects.toThrow()
    await expect(tap.execute({ deviceId: "dev1", x: -0.1, y: 0.5 } as any, ctx)).rejects.toThrow()
  })

  test("button rejects an unknown hardware button", async () => {
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const button = await MobileButtonTool.init()
    await expect(button.execute({ deviceId: "dev1", button: "nope" } as any, ctx)).rejects.toThrow()
  })

  test("boot rejects an unknown platform", async () => {
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const boot = await MobileBootTool.init()
    await expect(boot.execute({ platform: "windows", avdOrRuntime: "x" } as any, ctx)).rejects.toThrow()
  })
})

describe("mobile_device / contract parity", () => {
  // The fork-zod parameter mirrors must accept what the contract accepts and
  // reject what it rejects, so validation stays identical to the wire contract.
  test("boot params agree with the contract on valid + invalid platform", () => {
    expect(BootInputSchema.safeParse({ platform: "ios", avdOrRuntime: "iPhone 16" }).success).toBe(true)
    expect(BootInputSchema.safeParse({ platform: "windows", avdOrRuntime: "x" }).success).toBe(false)
  })

  test("open_url params agree with the contract on url validation", () => {
    expect(OpenUrlInputSchema.safeParse({ deviceId: "d", url: "https://x.test" }).success).toBe(true)
    expect(OpenUrlInputSchema.safeParse({ deviceId: "d", url: "not-a-url" }).success).toBe(false)
  })

  test("list_devices params allow an empty object", () => {
    expect(ListDevicesInputSchema.safeParse({}).success).toBe(true)
  })

  test("the input events tap/swipe emit are valid DeviceInputEvents per the contract", async () => {
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const tap = await MobileTapTool.init()
    await tap.execute({ deviceId: "dev1", x: 0.5, y: 0.5 }, ctx)
    const swipe = await MobileSwipeTool.init()
    await swipe.execute({ deviceId: "dev1", fromX: 0.1, fromY: 0.9, toX: 0.1, toY: 0.2, durationMs: 200 }, ctx)
    for (const { event } of rec.input) {
      expect(DeviceInputEventSchema.safeParse(event).success).toBe(true)
    }
  })
})

describe("mobile_device / normalized coordinates", () => {
  test("tap lowers to a normalized 2-point touchPath (down+up)", async () => {
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const tap = await MobileTapTool.init()
    await tap.execute({ deviceId: "dev1", x: 0.25, y: 0.75 }, ctx)
    expect(rec.input).toHaveLength(1)
    const ev = rec.input[0].event
    expect(ev.kind).toBe("touchPath")
    if (ev.kind === "touchPath") {
      expect(ev.points).toHaveLength(2)
      for (const p of ev.points) {
        expect(p.x).toBeGreaterThanOrEqual(0)
        expect(p.x).toBeLessThanOrEqual(1)
        expect(p.y).toBeGreaterThanOrEqual(0)
        expect(p.y).toBeLessThanOrEqual(1)
      }
      expect(ev.points[0]).toMatchObject({ x: 0.25, y: 0.75 })
    }
  })

  test("swipe carries normalized from/to with a duration on the end point", async () => {
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const swipe = await MobileSwipeTool.init()
    await swipe.execute({ deviceId: "dev1", fromX: 0.1, fromY: 0.9, toX: 0.1, toY: 0.2, durationMs: 400 }, ctx)
    const ev = rec.input[0].event
    if (ev.kind === "touchPath") {
      expect(ev.points[0]).toMatchObject({ x: 0.1, y: 0.9, dtMs: 0 })
      expect(ev.points[1]).toMatchObject({ x: 0.1, y: 0.2, dtMs: 400 })
    } else {
      throw new Error("expected touchPath")
    }
  })
})

describe("mobile_device / screenshot-after-mutation", () => {
  test("tap/swipe/button/screenshot each take a fresh screenshot", async () => {
    for (const [tool, args] of [
      [MobileTapTool, { deviceId: "dev1", x: 0.5, y: 0.5 }],
      [MobileSwipeTool, { deviceId: "dev1", fromX: 0.5, fromY: 0.5, toX: 0.5, toY: 0.2, durationMs: 200 }],
      [MobileButtonTool, { deviceId: "dev1", button: "home" }],
      [MobileScreenshotTool, { deviceId: "dev1" }],
    ] as const) {
      const { bridge, rec } = fakeBridge()
      __setDeviceBridgeForTest(bridge)
      const t = await tool.init()
      const res = await t.execute(args as any, ctx)
      expect(rec.screenshots).toContain("dev1")
      expect(res.metadata.frameSeq).toBeGreaterThanOrEqual(1)
    }
  })

  test("decodeFrame produces an image attachment for local observation", async () => {
    const { bridge } = fakeBridge({
      decodeFrame: () => ({ mime: "image/png", bytes: new Uint8Array([1, 2, 3]), width: 390, height: 844, seq: 7 }),
    })
    __setDeviceBridgeForTest(bridge)
    const shot = await MobileScreenshotTool.init()
    const res = await shot.execute({ deviceId: "dev1" }, ctx)
    expect(res.attachments).toBeDefined()
    expect(res.attachments![0].type).toBe("file")
    expect(res.attachments![0].mime).toBe("image/png")
    expect(res.attachments![0].url.startsWith("data:image/png;base64,")).toBe(true)
  })

  test("without decodeFrame, falls back to a textual frame reference (no attachment)", async () => {
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const shot = await MobileScreenshotTool.init()
    const res = await shot.execute({ deviceId: "dev1" }, ctx)
    expect(res.attachments).toBeUndefined()
    expect(res.output).toContain("seq")
  })
})

describe("mobile_device / control dispatch", () => {
  test("list_devices dispatches a listDevices control request", async () => {
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const list = await MobileListDevicesTool.init()
    await list.execute({}, ctx)
    expect(rec.control.map((c) => c.method)).toContain("listDevices")
  })

  test("build dispatches build and returns a handle", async () => {
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const build = await MobileBuildTool.init()
    const res = await build.execute(
      { spec: { platform: "ios", projectPath: "/tmp/app.xcodeproj", scheme: "App" } } as any,
      ctx,
    )
    expect(rec.control.map((c) => c.method)).toContain("build")
    expect(res.output).toContain("bld_1")
  })
})

describe("mobile_device / consent", () => {
  test("control verbs ask with a per-device pattern (one-time per device)", async () => {
    const asks: any[] = []
    const consentCtx = { ...ctx, ask: async (a: any) => void asks.push(a) }
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const tap = await MobileTapTool.init()
    await tap.execute({ deviceId: "dev1", x: 0.5, y: 0.5 }, consentCtx)
    expect(asks).toHaveLength(1)
    expect(asks[0].permission).toBe("mobile_device")
    expect(asks[0].patterns).toEqual(["dev1"])
    expect(asks[0].always).toEqual(["dev1"])
  })

  test("build/open_url use the build permission class (session permission mode)", async () => {
    const asks: any[] = []
    const consentCtx = { ...ctx, ask: async (a: any) => void asks.push(a) }
    const { bridge } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const build = await MobileBuildTool.init()
    await build.execute({ spec: { platform: "android", projectPath: "/tmp/app" } } as any, consentCtx)
    expect(asks[0].permission).toBe("mobile_device_build")
  })

  test("a denied consent (ask throws) aborts the verb before any input", async () => {
    const denyCtx = {
      ...ctx,
      ask: async () => {
        throw new Error("denied")
      },
    }
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    const tap = await MobileTapTool.init()
    await expect(tap.execute({ deviceId: "dev1", x: 0.5, y: 0.5 }, denyCtx)).rejects.toThrow("denied")
    expect(rec.input).toHaveLength(0)
  })
})

describe("mobile_device / managed kill-switch", () => {
  // Valid minimal args per verb so we reach execute() (the kill-switch), not
  // schema validation in Tool.wrap.
  const validArgs: Record<string, any> = {
    mobile_list_devices: {},
    mobile_boot: { platform: "ios", avdOrRuntime: "iPhone 16" },
    mobile_attach: { deviceId: "dev1" },
    mobile_screenshot: { deviceId: "dev1" },
    mobile_tap: { deviceId: "dev1", x: 0.5, y: 0.5 },
    mobile_swipe: { deviceId: "dev1", fromX: 0.5, fromY: 0.5, toX: 0.5, toY: 0.2 },
    mobile_touch_path: {
      deviceId: "dev1",
      points: [
        { x: 0.5, y: 0.5, dtMs: 0 },
        { x: 0.5, y: 0.2, dtMs: 100 },
      ],
    },
    mobile_text: { deviceId: "dev1", text: "hi" },
    mobile_button: { deviceId: "dev1", button: "home" },
    mobile_open_url: { deviceId: "dev1", url: "https://x.test" },
    mobile_install: { deviceId: "dev1", artifactPath: "/tmp/a.apk" },
    mobile_launch: { deviceId: "dev1", bundleOrPkg: "com.x" },
    mobile_build: { spec: { platform: "ios", projectPath: "/tmp/a.xcodeproj" } },
    mobile_build_status: { handle: { buildId: "b1" } },
    mobile_shutdown: { deviceId: "dev1" },
  }

  test("disableMobileDeviceTools (env) refuses every verb before touching the bridge", async () => {
    process.env.CONSORTIUM_DISABLE_MOBILE_DEVICE_TOOLS = "1"
    const { bridge, rec } = fakeBridge()
    __setDeviceBridgeForTest(bridge)
    for (const tool of MobileDeviceTools) {
      const t = await tool.init()
      await expect(t.execute(validArgs[tool.id], ctx)).rejects.toThrow(/managed setting/i)
    }
    expect(rec.control).toHaveLength(0)
    expect(rec.input).toHaveLength(0)
    expect(rec.screenshots).toHaveLength(0)
  })
})
