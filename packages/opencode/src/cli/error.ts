import { ConfigMarkdown } from "@/config/markdown"
import { errorFormat } from "@/util/error"
import { Config } from "../config/config"
import { MCP } from "../mcp"
import { Provider } from "../provider/provider"
import { UI } from "./ui"

/**
 * Body shape returned by the Consortium proxy when a free-tier user has
 * spent today's allotment on a notional model (e.g. consortium/big-pickle).
 * Surfaced via @ai-sdk/openai-compatible as a stringified body inside the
 * error message — we pattern-match the discriminator code.
 */
interface ConsortiumDailyLimitBody {
  code: "free_daily_token_limit_exceeded"
  model: string
  tokensUsed: number
  tokensLimit: number
  resetsAt: string
  message?: string
}

function tryParseDailyLimitBody(input: unknown): ConsortiumDailyLimitBody | null {
  // The AI SDK wraps non-2xx responses; the JSON body usually appears in
  // the error message or in `responseBody` / `data` fields. Walk a few
  // likely shapes — JSON.parse on each candidate string.
  const candidates: string[] = []
  const push = (v: unknown) => {
    if (typeof v === "string" && v.includes("free_daily_token_limit_exceeded")) candidates.push(v)
  }
  if (input instanceof Error) {
    push(input.message)
    push((input as any).responseBody)
    push((input as any).body)
  }
  if (typeof input === "object" && input !== null) {
    push((input as any).message)
    push((input as any).responseBody)
    push((input as any).body)
  }
  for (const raw of candidates) {
    // Body may be the whole message ("HTTP 429: {...}") — extract the JSON.
    const start = raw.indexOf("{")
    const end = raw.lastIndexOf("}")
    if (start === -1 || end === -1 || end < start) continue
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1))
      if (parsed && parsed.code === "free_daily_token_limit_exceeded") {
        return parsed as ConsortiumDailyLimitBody
      }
    } catch {
      // try next candidate
    }
  }
  return null
}

function formatResetsIn(resetsAtIso: string): string {
  const ms = new Date(resetsAtIso).getTime() - Date.now()
  if (!Number.isFinite(ms) || ms <= 0) return "shortly"
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`
  if (hours > 0) return `${hours}h`
  return `${Math.max(1, minutes)}m`
}

export function FormatError(input: unknown) {
  // Consortium daily-token wall — friendly upsell instead of a stack
  // trace. Detected by the discriminator code in the response body.
  const dailyLimit = tryParseDailyLimitBody(input)
  if (dailyLimit) {
    const { model, tokensUsed, tokensLimit, resetsAt } = dailyLimit
    const percent = tokensLimit > 0 ? Math.round((tokensUsed / tokensLimit) * 100) : 100
    return [
      `You've used today's free allotment for ${model} (${percent}% of ${tokensLimit.toLocaleString()} tokens).`,
      ``,
      `Resets in ${formatResetsIn(resetsAt)}.`,
      ``,
      `Upgrade to a paid plan to continue: https://consortium.dev/upgrade?from=daily_limit&model=${encodeURIComponent(model)}`,
    ].join("\n")
  }

  if (MCP.Failed.isInstance(input))
    return `MCP server "${input.data.name}" failed. Note, opencode does not support MCP authentication yet.`
  if (Provider.ModelNotFoundError.isInstance(input)) {
    const { providerID, modelID, suggestions } = input.data
    return [
      `Model not found: ${providerID}/${modelID}`,
      ...(Array.isArray(suggestions) && suggestions.length ? ["Did you mean: " + suggestions.join(", ")] : []),
      `Try: \`opencode models\` to list available models`,
      `Or check your config (opencode.json) provider/model names`,
    ].join("\n")
  }
  if (Provider.InitError.isInstance(input)) {
    return `Failed to initialize provider "${input.data.providerID}". Check credentials and configuration.`
  }
  if (Config.JsonError.isInstance(input)) {
    return (
      `Config file at ${input.data.path} is not valid JSON(C)` + (input.data.message ? `: ${input.data.message}` : "")
    )
  }
  if (Config.ConfigDirectoryTypoError.isInstance(input)) {
    return `Directory "${input.data.dir}" in ${input.data.path} is not valid. Rename the directory to "${input.data.suggestion}" or remove it. This is a common typo.`
  }
  if (ConfigMarkdown.FrontmatterError.isInstance(input)) {
    return input.data.message
  }
  if (Config.InvalidError.isInstance(input))
    return [
      `Configuration is invalid${input.data.path && input.data.path !== "config" ? ` at ${input.data.path}` : ""}` +
        (input.data.message ? `: ${input.data.message}` : ""),
      ...(input.data.issues?.map((issue) => "↳ " + issue.message + " " + issue.path.join(".")) ?? []),
    ].join("\n")

  if (UI.CancelledError.isInstance(input)) return ""
}

export function FormatUnknownError(input: unknown): string {
  return errorFormat(input)
}
