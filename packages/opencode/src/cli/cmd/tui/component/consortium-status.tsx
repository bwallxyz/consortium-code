import { TextAttributes } from "@opentui/core"
import { Show, createMemo } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { useConsortium } from "../context/consortium"

export type ConsortiumStatusProps = {}

export function ConsortiumStatus(_props: ConsortiumStatusProps) {
  const { theme } = useTheme()
  const consortium = useConsortium()

  const statusColor = createMemo(() => {
    switch (consortium.status()) {
      case "connected":
        return theme.success
      case "connecting":
        return theme.warning
      case "offline":
        return theme.error
    }
  })

  const statusLabel = createMemo(() => {
    switch (consortium.status()) {
      case "connected":
        return "Connected to Consortium"
      case "connecting":
        return "Consortium: Connecting..."
      case "offline":
        return "Consortium: Offline"
    }
  })

  const abbreviatedSession = createMemo(() => {
    const id = consortium.sessionId()
    if (!id) return null
    return id.length > 8 ? id.slice(0, 8) : id
  })

  const clientsLabel = createMemo(() => {
    const count = consortium.clients()
    if (count === 0) return null
    return `${count} client${count === 1 ? "" : "s"} watching`
  })

  return (
    <box flexDirection="row" gap={2} paddingLeft={1} paddingRight={1}>
      <box flexDirection="row" gap={1}>
        <text flexShrink={0} fg={statusColor()}>
          {"\u25CF"}
        </text>
        <text fg={theme.text} attributes={TextAttributes.BOLD}>
          {statusLabel()}
        </text>
      </box>
      <Show when={clientsLabel()}>
        {(label) => (
          <text fg={theme.textMuted}>{label()}</text>
        )}
      </Show>
      <Show when={abbreviatedSession()}>
        {(id) => (
          <text fg={theme.textMuted}>
            session: {id()}
          </text>
        )}
      </Show>
      <text fg={theme.textMuted}>
        [{consortium.tier()}]
      </text>
    </box>
  )
}
