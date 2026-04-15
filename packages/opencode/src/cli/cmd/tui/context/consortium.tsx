import { createSimpleContext } from "./helper"
import { createSignal, createEffect, onCleanup } from "solid-js"

export type BillingTier = "free" | "pro" | "team" | "enterprise"

export type ConsortiumBridgeEvents = {
  onStatusChange: (status: "connecting" | "connected" | "offline") => void
  onClientsChange: (count: number) => void
  onSessionChange: (sessionId: string | null) => void
  onTierChange: (tier: BillingTier) => void
  onPermissionRequest: (request: PermissionRequest) => void
}

export type PermissionRequest = {
  id: string
  toolName: string
  description: string
  clientId: string
  timeoutMs: number
}

export type ConsortiumBridge = {
  status: () => "connecting" | "connected" | "offline"
  clients: () => number
  sessionId: () => string | null
  tier: () => BillingTier
  on: <K extends keyof ConsortiumBridgeEvents>(
    event: K,
    handler: ConsortiumBridgeEvents[K],
  ) => () => void
  approvePermission: (requestId: string) => void
  denyPermission: (requestId: string) => void
}

export const { use: useConsortium, provider: ConsortiumProvider } =
  createSimpleContext({
    name: "Consortium",
    init: (props: { bridge: ConsortiumBridge }) => {
      const [status, setStatus] = createSignal<
        "connecting" | "connected" | "offline"
      >(props.bridge.status())
      const [clients, setClients] = createSignal(props.bridge.clients())
      const [sessionId, setSessionId] = createSignal<string | null>(
        props.bridge.sessionId(),
      )
      const [tier, setTier] = createSignal<BillingTier>(props.bridge.tier())
      const [pendingPermission, setPendingPermission] =
        createSignal<PermissionRequest | null>(null)

      const unsubs: Array<() => void> = []

      createEffect(() => {
        unsubs.push(
          props.bridge.on("onStatusChange", setStatus),
          props.bridge.on("onClientsChange", setClients),
          props.bridge.on("onSessionChange", setSessionId),
          props.bridge.on("onTierChange", setTier),
          props.bridge.on("onPermissionRequest", (req) => {
            setPendingPermission(req)
          }),
        )
      })

      onCleanup(() => {
        for (const unsub of unsubs) unsub()
      })

      return {
        status,
        clients,
        sessionId,
        tier,
        pendingPermission,
        clearPermission: () => setPendingPermission(null),
        approve: (id: string) => {
          props.bridge.approvePermission(id)
          setPendingPermission(null)
        },
        deny: (id: string) => {
          props.bridge.denyPermission(id)
          setPendingPermission(null)
        },
      }
    },
  })
