/**
 * Consortium Proxy Provider
 *
 * Routes LLM requests through the Consortium platform proxy at
 * `CONSORTIUM_PROXY_URL` (default: https://api.consortium.dev/v1/llm).
 *
 * Authentication is via `CONSORTIUM_PROXY_TOKEN`. When no token is present the
 * provider still loads but strips all paid models, leaving only the free-tier
 * (Zen) models available — matching the existing OpenCode "public apiKey"
 * pattern used by the `opencode` provider.
 *
 * The proxy speaks the OpenAI-compatible chat/completions protocol, so we use
 * `@ai-sdk/openai-compatible` under the hood.
 */

import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { Env } from "@/env"
import { Log } from "@/util/log"
import { ModelID, ProviderID } from "@/provider/schema"
import type { Provider } from "@/provider/provider"
import { Effect } from "effect"
import { ulid } from "ulid"

const log = Log.create({ service: "provider:consortium" })

/** Environment variable names read by this provider. */
const ENV_PROXY_URL = "CONSORTIUM_PROXY_URL"
const ENV_PROXY_TOKEN = "CONSORTIUM_PROXY_TOKEN"

/** Default proxy endpoint when `CONSORTIUM_PROXY_URL` is unset. */
const DEFAULT_PROXY_URL = "https://api.consortium.dev/v1/llm"

/** A stable session identifier attached to every request via header. */
const sessionId = ulid()

// ---------------------------------------------------------------------------
// Model catalogue
// ---------------------------------------------------------------------------

/**
 * Model definition matching `Provider.Model` from the parent module.
 * Each entry describes a model exposed through the Consortium proxy.
 */
interface ConsortiumModelDef {
  /** Display name shown in the TUI model picker. */
  name: string
  /** The upstream model identifier sent to the proxy in the `model` field. */
  apiId: string
  /** Per-million-token costs (USD). `0` means free / Zen tier. */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  /** Token limits. */
  limit: { context: number; output: number }
  /** Capability flags. */
  reasoning: boolean
  attachment: boolean
  temperature: boolean
}

/**
 * Canonical model catalogue. Keys are the model IDs users reference as
 * `consortium/<key>` in configuration and the TUI.
 */
const MODEL_CATALOGUE: Record<string, ConsortiumModelDef> = {
  "claude-sonnet": {
    name: "Claude Sonnet (Consortium)",
    apiId: "claude-sonnet-4-20250514",
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    limit: { context: 200_000, output: 16_000 },
    reasoning: true,
    attachment: true,
    temperature: true,
  },
  "claude-haiku": {
    name: "Claude Haiku (Consortium)",
    apiId: "claude-haiku-3-5-20241022",
    cost: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
    limit: { context: 200_000, output: 8_192 },
    reasoning: false,
    attachment: true,
    temperature: true,
  },
  "gpt-5": {
    name: "GPT-5 (Consortium)",
    apiId: "gpt-5",
    cost: { input: 10, output: 30, cacheRead: 2.5, cacheWrite: 10 },
    limit: { context: 1_000_000, output: 32_000 },
    reasoning: true,
    attachment: true,
    temperature: true,
  },
  "gpt-5-mini": {
    name: "GPT-5 Mini (Consortium)",
    apiId: "gpt-5-mini",
    cost: { input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 1.5 },
    limit: { context: 1_000_000, output: 16_000 },
    reasoning: true,
    attachment: true,
    temperature: true,
  },
  // ── Free Zen models ───────────────────────────────────────────────────
  // Fallback list when GET /v1/models is unreachable. Source of truth is
  // the server-side zenCatalogueSync cron (refreshes every 60s); keep
  // this list to models opencode is currently sponsoring upstream.
  "big-pickle": {
    name: "Big Pickle (Consortium)",
    apiId: "big-pickle",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    limit: { context: 200_000, output: 8_192 },
    reasoning: true,
    attachment: false,
    temperature: true,
  },
  "nemotron-3-super-free": {
    name: "Nemotron 3 Super (Consortium)",
    apiId: "nemotron-3-super-free",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    limit: { context: 131_072, output: 8_192 },
    reasoning: false,
    attachment: false,
    temperature: true,
  },
}

// ---------------------------------------------------------------------------
// Dynamic model catalogue fetching
// ---------------------------------------------------------------------------

/** Shape of a single model entry from GET /v1/models */
interface CatalogueModelEntry {
  id: string
  provider: string
  providerDisplayName: string
  displayName: string
  modelFamily: string | null
  pricing: {
    inputPricePerMToken: number
    outputPricePerMToken: number
    cacheReadPricePerMToken: number | null
    cacheWritePricePerMToken: number | null
  }
  /** Optional capability/limit fields the server may provide */
  reasoning?: boolean
  supportsReasoning?: boolean
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
}

/**
 * Fetch the model catalogue from the Consortium server's GET /v1/models
 * endpoint. On success, converts each entry into a `ConsortiumModelDef`
 * keyed by model ID. On failure, returns `null` so the caller falls back
 * to the hardcoded catalogue.
 */
async function fetchModelCatalogue(): Promise<Record<string, ConsortiumModelDef> | null> {
  const baseUrl = Env.get(ENV_PROXY_URL) ?? DEFAULT_PROXY_URL

  // Validate proxy URL: must be HTTPS (or localhost for development)
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
      log.warn("CONSORTIUM_PROXY_URL must use HTTPS in production", { url: baseUrl })
    }
  } catch {
    log.error("Invalid CONSORTIUM_PROXY_URL", { url: baseUrl })
  }

  // Derive the /v1/models URL from the proxy base (strip trailing /llm path if present)
  const modelsUrl = baseUrl.replace(/\/v1\/llm\/?$/, "") + "/v1/models"

  try {
    const response = await fetch(modelsUrl, {
      method: "GET",
      headers: {
        "User-Agent": "consortium-code",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(5000),
    })

    if (!response.ok) {
      log.warn("fetchModelCatalogue: server returned non-OK", { status: response.status })
      return null
    }

    const body = (await response.json()) as { object: string; data: CatalogueModelEntry[] }
    if (!body?.data || !Array.isArray(body.data)) {
      log.warn("fetchModelCatalogue: unexpected response shape")
      return null
    }

    const catalogue: Record<string, ConsortiumModelDef> = {}
    for (const entry of body.data) {
      // Determine reasoning capability: prefer explicit server fields, then infer from model name
      let reasoning = false
      if (typeof entry.reasoning === "boolean") {
        reasoning = entry.reasoning
      } else if (typeof entry.supportsReasoning === "boolean") {
        reasoning = entry.supportsReasoning
      } else if (Array.isArray(entry.capabilities) && entry.capabilities.includes("reasoning")) {
        reasoning = true
      } else {
        // Infer from model ID: models containing "o3", "o4-mini", or known reasoning families
        const idLower = entry.id.toLowerCase()
        reasoning = /\bo[34]\b/.test(idLower) || idLower.includes("o3") || idLower.includes("o4")
      }

      // Use server-provided context window and output limits when available
      const contextWindow = (typeof entry.contextWindow === "number" && entry.contextWindow > 0)
        ? entry.contextWindow
        : 200_000
      const maxOutput = (typeof entry.maxOutputTokens === "number" && entry.maxOutputTokens > 0)
        ? entry.maxOutputTokens
        : 16_000

      catalogue[entry.id] = {
        name: entry.displayName,
        apiId: entry.id,
        cost: {
          input: entry.pricing.inputPricePerMToken,
          output: entry.pricing.outputPricePerMToken,
          cacheRead: entry.pricing.cacheReadPricePerMToken ?? 0,
          cacheWrite: entry.pricing.cacheWritePricePerMToken ?? 0,
        },
        limit: { context: contextWindow, output: maxOutput },
        reasoning,
        attachment: true,
        temperature: true,
      }
    }

    log.info("fetchModelCatalogue: loaded models from server", { count: Object.keys(catalogue).length })
    return Object.keys(catalogue).length > 0 ? catalogue : null
  } catch (err) {
    log.warn("fetchModelCatalogue: failed, falling back to hardcoded catalogue", { error: String(err) })
    return null
  }
}

// ---------------------------------------------------------------------------
// Model builder
// ---------------------------------------------------------------------------

/**
 * Convert a catalogue entry into a `Provider.Model` object that the core
 * provider system expects.
 */
function toProviderModel(id: string, def: ConsortiumModelDef): Provider.Model {
  return {
    id: ModelID.make(id),
    providerID: ProviderID.make("consortium"),
    name: def.name,
    family: "",
    api: {
      id: def.apiId,
      url: Env.get(ENV_PROXY_URL) ?? DEFAULT_PROXY_URL,
      npm: "@ai-sdk/openai-compatible",
    },
    status: "active",
    headers: {},
    options: {},
    cost: {
      input: def.cost.input,
      output: def.cost.output,
      cache: {
        read: def.cost.cacheRead,
        write: def.cost.cacheWrite,
      },
    },
    limit: {
      context: def.limit.context,
      output: def.limit.output,
    },
    capabilities: {
      temperature: def.temperature,
      reasoning: def.reasoning,
      attachment: def.attachment,
      toolcall: true,
      input: {
        text: true,
        audio: false,
        image: def.attachment,
        video: false,
        pdf: def.attachment,
      },
      output: {
        text: true,
        audio: false,
        image: false,
        video: false,
        pdf: false,
      },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  }
}

// ---------------------------------------------------------------------------
// Provider info builder
// ---------------------------------------------------------------------------

/**
 * Build the full `Provider.Info` record for the Consortium proxy provider.
 *
 * When `hasToken` is false every model with non-zero cost is stripped so that
 * only the free-tier (Zen) models remain visible.
 */
function buildProviderInfo(hasToken: boolean, catalogue?: Record<string, ConsortiumModelDef>): Provider.Info {
  const source = catalogue ?? MODEL_CATALOGUE
  const models: Record<string, Provider.Model> = {}

  for (const [id, def] of Object.entries(source)) {
    // In Zen mode (no token), only expose free models
    if (!hasToken && (def.cost.input > 0 || def.cost.output > 0)) continue
    models[id] = toProviderModel(id, def)
  }

  return {
    id: ProviderID.make("consortium"),
    name: "Consortium",
    source: "custom",
    env: [ENV_PROXY_TOKEN],
    options: {},
    models,
  }
}

// ---------------------------------------------------------------------------
// Custom loader (plugs into the `custom()` map in provider.ts)
// ---------------------------------------------------------------------------

/**
 * Custom loader function for the Consortium provider.
 *
 * This follows the same `CustomLoader` signature used by every entry in the
 * `custom()` record inside `provider.ts`:
 *
 * ```ts
 * (provider: Info) => Effect.Effect<{
 *   autoload: boolean
 *   getModel?: CustomModelLoader
 *   vars?: CustomVarsLoader
 *   options?: Record<string, any>
 * }>
 * ```
 *
 * @example Register in `provider.ts` → `custom()`:
 * ```ts
 * import { consortiumLoader } from "./providers/consortium"
 * // inside custom(dep):
 * consortium: consortiumLoader,
 * ```
 */
export const consortiumLoader = (input: Provider.Info) =>
  Effect.gen(function* () {
    const proxyUrl = Env.get(ENV_PROXY_URL) ?? DEFAULT_PROXY_URL
    const token = Env.get(ENV_PROXY_TOKEN)

    // Validate proxy URL: must be HTTPS (or localhost for development)
    try {
      const parsed = new URL(proxyUrl)
      if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
        log.warn("CONSORTIUM_PROXY_URL must use HTTPS in production", { url: proxyUrl })
      }
    } catch {
      log.error("Invalid CONSORTIUM_PROXY_URL", { url: proxyUrl })
    }
    const hasToken = typeof token === "string" && token.length > 0

    // Attempt to fetch a dynamic model catalogue from the server.
    // Falls back to the hardcoded MODEL_CATALOGUE on failure.
    const remoteCatalogue = yield* Effect.promise(() => fetchModelCatalogue())
    if (remoteCatalogue) {
      // Rebuild input.models from the remote catalogue
      const rebuilt = buildProviderInfo(hasToken, remoteCatalogue)
      // Clear and repopulate
      for (const key of Object.keys(input.models)) {
        delete input.models[key]
      }
      for (const [key, value] of Object.entries(rebuilt.models)) {
        input.models[key] = value
      }
    }

    log.info("initializing consortium provider", {
      proxyUrl,
      hasToken,
      modelCount: Object.keys(input.models).length,
      source: remoteCatalogue ? "remote" : "hardcoded",
    })

    // Strip paid models when running in Zen (unauthenticated) mode.
    if (!hasToken) {
      for (const [key, value] of Object.entries(input.models)) {
        if (value.cost.input > 0 || value.cost.output > 0) {
          delete input.models[key]
        }
      }
    }

    return {
      autoload: Object.keys(input.models).length > 0,
      options: hasToken ? {} : { apiKey: "public" },

      /**
       * Create an AI SDK language model instance for the given model ID.
       *
       * We instantiate `@ai-sdk/openai-compatible` pointed at the Consortium
       * proxy URL, with the session header and bearer token attached.
       */
      async getModel(
        _sdk: any,
        modelID: string,
        _options?: Record<string, any>,
      ): Promise<LanguageModelV3> {
        const headers: Record<string, string> = {
          "X-Consortium-Session-Id": sessionId,
          "User-Agent": "consortium-code",
        }

        if (hasToken) {
          headers["Authorization"] = `Bearer ${token}`
        }

        const provider = createOpenAICompatible({
          name: "consortium",
          baseURL: proxyUrl,
          headers,
        })

        // Look up the API-level model ID from our catalogue; fall back to the
        // raw modelID if it is not in the catalogue (user-configured model).
        const catalogueEntry = MODEL_CATALOGUE[modelID]
        const apiModelId = catalogueEntry?.apiId ?? modelID

        return provider.languageModel(apiModelId)
      },
    }
  })

// ---------------------------------------------------------------------------
// Standalone helpers (useful for tests / external consumers)
// ---------------------------------------------------------------------------

/**
 * Return the full model catalogue as `Provider.Model` records, keyed by
 * model ID. Useful for seeding the models-dev database entry.
 */
export function getConsortiumModels(): Record<string, Provider.Model> {
  const models: Record<string, Provider.Model> = {}
  for (const [id, def] of Object.entries(MODEL_CATALOGUE)) {
    models[id] = toProviderModel(id, def)
  }
  return models
}

/**
 * Build a complete `Provider.Info` for the Consortium provider.
 * Delegates to `buildProviderInfo`.
 */
export function getConsortiumProvider(hasToken: boolean): Provider.Info {
  return buildProviderInfo(hasToken)
}
