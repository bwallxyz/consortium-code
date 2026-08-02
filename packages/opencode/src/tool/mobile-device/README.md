# `mobile_device` toolset (fork agent tools — track X4)

Agent-facing tools that let the model drive and observe a **live mobile device
preview**: an iOS simulator, an Android emulator, or a connected physical
device, surfaced by the daemon `deviceHost` and reached over the existing
Consortium session channel.

Everything here consumes the frozen contract in
`@consortium/device-protocol` (`packages/consortium-device-protocol`). The
contract's per-method `*InputSchema` shapes are the source of truth; the wire
types (`DeviceControlRequest`, `DeviceInputEvent`, `DeviceFrame`, …) are used
verbatim.

## Verb surface

Each verb is a `Tool.define("mobile_<verb>", …)` in `index.ts`, collected in the
exported `MobileDeviceTools` array.

| Tool id | Contract verb | Mutates? | Returns |
|---|---|---|---|
| `mobile_list_devices` | `listDevices` | no | `DeviceInfo[]` |
| `mobile_boot` | `boot` | yes | booted `DeviceInfo` |
| `mobile_attach` | `attach` | yes | first screenshot |
| `mobile_screenshot` | `screenshot` | no (observation) | screenshot |
| `mobile_tap` | `input(touchPath)` | yes | screenshot |
| `mobile_swipe` | `input(touchPath)` | yes | screenshot |
| `mobile_touch_path` | `input(touchPath)` | yes | screenshot |
| `mobile_text` | `input(text)` | yes | screenshot |
| `mobile_button` | `input(button)` | yes | screenshot |
| `mobile_open_url` | `openUrl` | yes | screenshot |
| `mobile_install` | `install` | yes | text status |
| `mobile_launch` | `launch` | yes | screenshot |
| `mobile_build` | `build` | yes | `BuildHandle` |
| `mobile_build_status` | `buildStatus` | no | `BuildStatus` |
| `mobile_shutdown` | `shutdown` | yes | text status |

`tap`, `swipe`, `touch_path`, `text`, and `button` produce
`DeviceInputEvent`s. `tap` and `swipe` are lowered to a 2-point `touchPath` so a
gesture is a single sealed input on the wire.

## Coordinate convention

**Normalized `0..1` of the device screen** — chosen to match the frozen
contract (`DeviceInputEventSchema`, hard invariant #2: "never client pixels").
`x=0` left edge → `x=1` right edge; `y=0` top → `y=1` bottom. The model passes
fractions read off the screenshot; the daemon backend maps `0..1` → device
points. The tools never see or send client pixels, and never do a
screenshot→pixel conversion themselves.

## Observation model — screenshot-per-action

Like Claude computer-use: every state-changing verb calls
`DeviceBridge.screenshot(deviceId)` afterwards and surfaces the fresh frame so
the model observes the result of its own action.

The frame that crosses the relay is E2EE (`DeviceFrame.sealed`). The agent tools
run on the **Station**, where the session DEK lives, so the bridge may expose
`decodeFrame()` to turn a sealed frame into raw image bytes that are attached as
an `image/*` file part for local model observation. When `decodeFrame` is
unavailable (e.g. a relay-only context with no DEK) the tool degrades to a
textual frame reference (`seq` + `w×h`) rather than leaking ciphertext.

## Daemon bridge

The tools do not open sockets or touch crypto. They depend on a thin
`DeviceBridge` seam (`bridge.ts`) whose implementation dispatches a
`DeviceControlRequest` / `SealedInput` over the **same session channel the rest
of the fork already uses** — `ConsortiumBridge` → Socket.IO relay
(`device:control` / `device:input` from `DEVICE_EVENTS`) → daemon `deviceHost`
— and awaits the matching `DeviceControlResult`. This mirrors how the existing
browser/computer-use tooling bridges to its daemon host. A settable resolver
(`setDeviceBridgeResolver`) lets the session bootstrap inject the live transport
and lets tests inject a fake (`__setDeviceBridgeForTest`).

## Consent & permission-mode gating (`policy.ts`)

Two independent gates, mirroring the browser/computer-use tools:

1. **Managed kill-switch — `disableMobileDeviceTools`.** When a managed/policy
   profile sets it, every verb refuses immediately (before any consent prompt or
   bridge call) with a stable message. Sources, in order: env override
   `CONSORTIUM_DISABLE_MOBILE_DEVICE_TOOLS=1` (for a locked-down Station), then
   config `experimental.disableMobileDeviceTools`.
2. **Per-call consent / permission mode** via the standard
   `ctx.ask({ permission, patterns, always, metadata })`:
   - **control** (`boot`, `attach`, `screenshot`, `tap`, `swipe`, `touch_path`,
     `text`, `button`, `install`, `launch`, `shutdown`) → permission
     `mobile_device`, scoped **per device** (`patterns:[deviceId]`,
     `always:[deviceId]`), so the user grants control of a device **once**.
   - **build** (`build`, `open_url`) → permission `mobile_device_build`,
     `patterns/always:["*"]` — follows the session permission mode, not
     device-scoped.
   - `list_devices` and `build_status` are read-only and prompt for nothing.

## Integration TODOs (do NOT let X4 edit shared files)

1. **Register the toolset.** In `src/tool/registry.ts`, import and append the
   toolset. Minimal one-line-style add inside `ToolRegistry.layer`'s builder
   (next to the other `yield* build(...)` calls and the `all(...)` return
   array):

   ```ts
   import { MobileDeviceTools } from "./mobile-device"
   // …
   const mobile = yield* Effect.forEach(MobileDeviceTools, build)   // Tool.Info[]
   // …then in all()'s returned array, spread it:
   //   ...custom,
   //   ...mobile,
   ```

   (`MobileDeviceTools` is a readonly array of `Tool.Info`, so it spreads into
   the returned tool list exactly like `...custom`.) Gate behind a flag if
   desired (e.g. only when a deviceHost is present), following the
   `Flag.OPENCODE_EXPERIMENTAL_*` pattern already used for `lsp`/`plan`.

2. **Wire the live bridge.** From the fork's session bootstrap (where
   `ConsortiumBridge.connect()` runs), call once:

   ```ts
   import { setDeviceBridgeResolver } from "./tool/mobile-device"
   setDeviceBridgeResolver(() => currentSessionDeviceBridge)
   ```

   where `currentSessionDeviceBridge` implements `DeviceBridge` by emitting
   `device:control` / `device:input` over the session socket (sealing +
   nonce-stamping input under the session DEK — that sealing is S1/S2's job, per
   the contract ownership table) and correlating `DeviceControlResult` by `id`.
   `decodeFrame` should be provided only on the Station side.

3. **Declare the dependency (optional but recommended).** The bare specifier
   `@consortium/device-protocol` already resolves via the monorepo's root
   `node_modules` symlink, but for hygiene add it to
   `packages/opencode/packages/opencode/package.json`:

   ```json
   "@consortium/device-protocol": "workspace:*"
   ```

4. **Declare the config key** (owned by the config track): add
   `disableMobileDeviceTools: z.boolean().optional()` under `experimental` in
   `src/config/config.ts`. Until it lands, the env override still enforces the
   kill-switch and the config read is defensive (resolves to `false`).

5. **Permission surface.** Ensure `mobile_device` and `mobile_device_build` are
   recognized permission names in the permission ruleset/UI so
   allow/deny/always work for these verbs.

## Files

- `index.ts` — the 15 `mobile_*` tools + `MobileDeviceTools` array; observation
  helpers (`screenshotAfter`, `observe`).
- `schemas.ts` — fork-zod parameter schemas mirroring the contract's
  `*InputSchema` (see note below).
- `bridge.ts` — the `DeviceBridge` seam, `makeControlRequest`, resolver.
- `policy.ts` — kill-switch + consent gating.
- `mobile-device.txt` — toolset guidance surfaced to the model.
- `mobile-device.test.ts` — `bun:test` unit tests.

### Why `schemas.ts` mirrors instead of importing the contract schemas

`Tool.wrap` parses each tool's `parameters` with the **fork's** `zod`. The
contract package resolves its **own** `zod` instance, and passing a schema built
by one zod to the other throws `"expected a Zod schema"`. So `schemas.ts`
re-expresses each contract `*InputSchema` shape with the fork's `zod`
(identical fields, `0..1` bounds, enum members, `url` check). `mobile-device.test.ts`
asserts these mirrors accept/reject the same inputs as the contract schemas so
drift is caught.

## Tests

`bun test src/tool/mobile-device/mobile-device.test.ts` — 19 tests:
schema validation per verb, contract parity, normalized-coord handling, tap/swipe
→ normalized `touchPath` lowering, screenshot-after-mutation (+ image-attachment
vs textual-fallback observation), consent scoping, denied-consent abort, and the
`disableMobileDeviceTools` kill-switch disabling every verb.
