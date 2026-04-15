import { TextAttributes } from "@opentui/core"
import { createSignal, createEffect, onCleanup, Show } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { useDialog } from "@tui/ui/dialog"
import { useKeyboard } from "@opentui/solid"
import { useConsortium, type PermissionRequest } from "../context/consortium"

export type DialogConsortiumPermissionProps = {
  request: PermissionRequest
}

export function DialogConsortiumPermission(
  props: DialogConsortiumPermissionProps,
) {
  const { theme } = useTheme()
  const dialog = useDialog()
  const consortium = useConsortium()
  const [remaining, setRemaining] = createSignal(
    Math.ceil(props.request.timeoutMs / 1000),
  )

  const timer = setInterval(() => {
    setRemaining((prev) => {
      if (prev <= 1) {
        consortium.deny(props.request.id)
        dialog.clear()
        return 0
      }
      return prev - 1
    })
  }, 1000)

  onCleanup(() => clearInterval(timer))

  useKeyboard((evt) => {
    if (evt.name === "escape") {
      consortium.deny(props.request.id)
      dialog.clear()
    }
    if (evt.name === "y") {
      consortium.approve(props.request.id)
      dialog.clear()
    }
    if (evt.name === "n") {
      consortium.deny(props.request.id)
      dialog.clear()
    }
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.warning} attributes={TextAttributes.BOLD}>
          Permission Request
        </text>
        <text fg={theme.textMuted}>
          auto-deny in {remaining()}s
        </text>
      </box>
      <box gap={0}>
        <text fg={theme.text}>
          <b>{props.request.toolName}</b>
        </text>
        <Show when={props.request.description}>
          <text fg={theme.textMuted} wrapMode="word">
            {props.request.description}
          </text>
        </Show>
        <text fg={theme.textMuted}>
          from client: {props.request.clientId}
        </text>
      </box>
      <box flexDirection="row" justifyContent="flex-end" gap={2}>
        <box
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={theme.error}
          onMouseUp={() => {
            consortium.deny(props.request.id)
            dialog.clear()
          }}
        >
          <text fg={theme.selectedListItemText}>[n] deny</text>
        </box>
        <box
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={theme.success}
          onMouseUp={() => {
            consortium.approve(props.request.id)
            dialog.clear()
          }}
        >
          <text fg={theme.selectedListItemText}>[y] approve</text>
        </box>
      </box>
    </box>
  )
}
