// client/litellm.ts — the LiteLLM & direct free-provider router wrapper (11 §2a + §2e).
//
// The gateway is the ONLY module that imports/calls LLM providers (CLAUDE.md §5: gateway
// is leaf-only; no service calls a provider directly). This wrapper owns:
//   - Multi-provider routing: LiteLLM proxy OR free direct OpenAI-compatible providers
//     (Groq, GitHub Models, Google Gemini, OpenAI) while enforcing Cross-Family Critique
//   - Constrained JSON output handling (fence stripping + JSON Schema required-key checks)
//   - Token budget enforcement (per-tenant, checked BEFORE call)
//   - Trace context propagation (OTel trace_id → SeamMeta.trace_id)
//   - Bounded re-attempt (max 2 for transient/JSON errors; no retry storm on 4xx/429)
//
// Model assignments (ADR-0006 cross-family roster, 29 §4):
//   Extract/Draft/Embed    -> Haiku 4.5 (high-volume, cost-efficient)
//   Adjudicate             -> Sonnet 5 (schema.org/tech specialist)
//   Abduce/Critique        -> GPT-5-class (cross-family Critic from Opus Planner)
//   Planner (ScoreAndPlan) -> Opus 4.8 (1M context)
//
// Cites: 11 §2 (gateway's 5 responsibilities) + §3 (the six seams) + §4 (cross-family);
//        29 §4 (2026 model roster); ADR-0006 (model assignments); CLAUDE.md §5 (gateway leaf).

import type { ModelFamily } from "@engenox/contracts/service/v1/gateway";
import { type Result, err, ok } from "neverthrow";

export type GatewaySeamName =
  | "extract"
  | "draft"
  | "adjudicate"
  | "embed"
  | "abduce"
  | "critique"
  | "planner";

export type GatewayProviderName = "litellm" | "groq" | "github" | "gemini" | "openai";

// The LLM model specification for a seam call.
export interface ModelSpec {
  readonly modelId: string;           // e.g. "claude-haiku-4-5" or "groq/llama-3.3-70b-versatile"
  readonly family: ModelFamily;       // ANTHROPIC | OPENAI | GOOGLE
  readonly promptVersion: string;     // 06 §2.5 for replay
  readonly seam?: GatewaySeamName;    // Optional active seam hint for multi-provider routing
}

export interface ProviderRoute {
  readonly provider: GatewayProviderName;
  readonly endpointUrl: string;
  readonly apiKey: string;
  readonly apiModel: string;
  readonly displayModelId: string;
  readonly family: ModelFamily;
  readonly promptVersion: string;
  readonly isLiteLLMProxy: boolean;
}

export interface EmbedOutput {
  readonly vectors: readonly (readonly number[])[];
  readonly dimensions: number;
  readonly modelId: string;
  readonly provider: GatewayProviderName;
  readonly family: ModelFamily;
  readonly usage: Readonly<{
    readonly promptTokens: number;
    readonly totalTokens: number;
  }>;
}

export interface GatewayRoutingSummary {
  readonly mode: "litellm" | "direct-free";
  readonly activeProviders: readonly GatewayProviderName[];
  readonly crossFamilyCritiqueReady: boolean;
  readonly seams: Record<
    "extract" | "draft" | "adjudicate" | "embed" | "abduce" | "critique",
    {
      readonly live: boolean;
      readonly provider: GatewayProviderName | "unavailable";
      readonly modelId: string;
      readonly family: ModelFamily;
    }
  >;
}

// The LiteLLM call input (internal, before grammar injection).
export interface CallInput {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly grammar?: string;          // JSON Schema for constrained decoding (xgrammar)
  readonly traceId: string;           // OTel trace_id for SeamMeta
  readonly adaptiveThinking?: boolean; // Anthropic adaptive thinking toggle (CLAUDE.md §4)
}

// The raw LLM call output.
export interface CallOutput {
  readonly content: string;           // The cleaned JSON string from the model
  readonly usage: Readonly<{
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  }>;
}

// Factory for the model assignments per seam (ADR-0006 + 29 §4).
// Planner = Opus 4.8 (ANTHROPIC); Critic = GPT-5 (OPENAI) — cross-family invariant.
export const SEAM_MODEL_SPECS: Record<string, ModelSpec> = {
  // Seam 1: Extract — Haiku 4.5 (high-volume)
  extract: {
    modelId: "claude-haiku-4-5",
    family: 1 as ModelFamily, // ANTHROPIC
    promptVersion: "extract.v3"
  },
  // Seam 2: Draft — Haiku 4.5
  draft: {
    modelId: "claude-haiku-4-5",
    family: 1 as ModelFamily,
    promptVersion: "draft.v2"
  },
  // Seam 3: Adjudicate — Sonnet 5 (schema.org specialist)
  adjudicate: {
    modelId: "claude-sonnet-5",
    family: 1 as ModelFamily,
    promptVersion: "adjudicate.v1"
  },
  // Seam 4: Embed — DEFERRED at MVP (signature only, returns FALLBACK)
  embed: {
    modelId: "bge-m3",
    family: 1 as ModelFamily,
    promptVersion: "embed.v1"
  },
  // Seam 5: Abduce — DEFERRED real traffic (signature + FALLBACK)
  abduce: {
    modelId: "gpt-5",
    family: 2 as ModelFamily, // OPENAI (cross-family from Planner ANTHROPIC)
    promptVersion: "abduce.v1"
  },
  // Seam 6: Critique — GPT-5-class (cross-family from Planner)
  critique: {
    modelId: "gpt-5",
    family: 2 as ModelFamily, // OPENAI
    promptVersion: "critique.v1"
  },
  // Planner: ScoreAndPlan — Opus 4.8 (1M context)
  planner: {
    modelId: "claude-opus-4-8",
    family: 1 as ModelFamily, // ANTHROPIC
    promptVersion: "planner.v1"
  }
} as const;

const PLACEHOLDER_KEY_PATTERNS = [
  /^your-/i,
  /^sk-ant-your-/i,
  /^sk-your-/i,
  /^mock$/i,
  /^changeme$/i,
  /^replace-/i,
  /your-key-here/i,
  /your-openai-key/i,
  /your-gemini-key/i
];

function cleanConfiguredKey(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (PLACEHOLDER_KEY_PATTERNS.some((p) => p.test(trimmed))) {
    return "";
  }
  return trimmed;
}

function buildLiteLLMRoutes(
  baseUrl: string,
  apiKey: string
): Partial<Record<GatewaySeamName, ProviderRoute>> {
  const endpointUrl = `${baseUrl.replace(/\/$/, "")}/v1/chat/completions`;
  const routes: Partial<Record<GatewaySeamName, ProviderRoute>> = {};
  const seams: GatewaySeamName[] = [
    "extract",
    "draft",
    "adjudicate",
    "embed",
    "abduce",
    "critique",
    "planner"
  ];
  for (const seam of seams) {
    const baseSpec = SEAM_MODEL_SPECS[seam];
    if (!baseSpec) continue;
    routes[seam] = {
      provider: "litellm",
      endpointUrl: seam === "embed" ? `${baseUrl.replace(/\/$/, "")}/v1/embeddings` : endpointUrl,
      apiKey,
      apiModel: baseSpec.modelId,
      displayModelId: baseSpec.modelId,
      family: baseSpec.family,
      promptVersion: baseSpec.promptVersion,
      isLiteLLMProxy: true
    };
  }
  return routes;
}

interface DetectedDirectProvider {
  readonly provider: Exclude<GatewayProviderName, "litellm">;
  readonly endpointUrl: string;
  readonly apiKey: string;
  readonly extractModel: string;
  readonly mainModel: string;
  readonly embeddingsEndpointUrl?: string;
  readonly embedModel?: string;
  readonly family: ModelFamily;
}

function detectDirectProviders(
  envVars: Record<string, string | undefined>
): Partial<Record<Exclude<GatewayProviderName, "litellm">, DetectedDirectProvider>> {
  const detected: Partial<Record<Exclude<GatewayProviderName, "litellm">, DetectedDirectProvider>> = {};

  const groqKey = cleanConfiguredKey(envVars.GROQ_API_KEY);
  if (groqKey) {
    const base = (envVars.GROQ_BASE_URL?.trim() || "https://api.groq.com/openai/v1").replace(/\/$/, "");
    const mainModel = envVars.GROQ_MODEL?.trim() || "llama-3.3-70b-versatile";
    const extractModel = envVars.GROQ_EXTRACT_MODEL?.trim() || mainModel;
    detected.groq = {
      provider: "groq",
      endpointUrl: `${base}/chat/completions`,
      apiKey: groqKey,
      extractModel,
      mainModel,
      family: 2 as ModelFamily // OPENAI-compatible / Llama family distinct from GOOGLE
    };
  }

  const githubKey = cleanConfiguredKey(envVars.GITHUB_MODELS_TOKEN || envVars.GH_MODELS_TOKEN);
  if (githubKey) {
    const base = (
      envVars.GITHUB_MODELS_BASE_URL?.trim() || "https://models.inference.ai.azure.com"
    ).replace(/\/$/, "");
    const model = envVars.GITHUB_MODELS_MODEL?.trim() || "gpt-4o-mini";
    const embedModel = envVars.GITHUB_MODELS_EMBED_MODEL?.trim() || "text-embedding-3-small";
    detected.github = {
      provider: "github",
      endpointUrl: `${base}/chat/completions`,
      apiKey: githubKey,
      extractModel: model,
      mainModel: model,
      embeddingsEndpointUrl: `${base}/embeddings`,
      embedModel,
      family: 2 as ModelFamily // OPENAI
    };
  }

  const geminiKey = cleanConfiguredKey(envVars.GOOGLE_API_KEY || envVars.GEMINI_API_KEY);
  if (geminiKey) {
    const base = (
      envVars.GEMINI_OPENAI_BASE_URL?.trim() ||
      "https://generativelanguage.googleapis.com/v1beta/openai"
    ).replace(/\/$/, "");
    const model = envVars.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
    const embedModel = envVars.GEMINI_EMBED_MODEL?.trim() || "text-embedding-004";
    detected.gemini = {
      provider: "gemini",
      endpointUrl: `${base}/chat/completions`,
      apiKey: geminiKey,
      extractModel: model,
      mainModel: model,
      embeddingsEndpointUrl: `${base}/embeddings`,
      embedModel,
      family: 3 as ModelFamily // GOOGLE
    };
  }

  const openaiKey = cleanConfiguredKey(envVars.OPENAI_API_KEY);
  if (openaiKey) {
    const base = (envVars.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/$/, "");
    const model = envVars.OPENAI_MODEL?.trim() || "gpt-4o-mini";
    const embedModel = envVars.OPENAI_EMBED_MODEL?.trim() || "text-embedding-3-small";
    detected.openai = {
      provider: "openai",
      endpointUrl: `${base}/chat/completions`,
      apiKey: openaiKey,
      extractModel: model,
      mainModel: model,
      embeddingsEndpointUrl: `${base}/embeddings`,
      embedModel,
      family: 2 as ModelFamily // OPENAI
    };
  }

  return detected;
}

function makeDirectRoute(
  cfg: DetectedDirectProvider,
  seam: GatewaySeamName
): ProviderRoute {
  const apiModel =
    seam === "embed" && cfg.embedModel
      ? cfg.embedModel
      : seam === "extract"
        ? cfg.extractModel
        : cfg.mainModel;
  const endpointUrl =
    seam === "embed" && cfg.embeddingsEndpointUrl ? cfg.embeddingsEndpointUrl : cfg.endpointUrl;
  const promptVersion = SEAM_MODEL_SPECS[seam]?.promptVersion ?? `${seam}.v1`;
  return {
    provider: cfg.provider,
    endpointUrl,
    apiKey: cfg.apiKey,
    apiModel,
    // Keep modelId free of "@" per gateway.test.ts invariant
    displayModelId: `${cfg.provider}/${apiModel}`.replace(/@/g, "-"),
    family: cfg.family,
    promptVersion,
    isLiteLLMProxy: false
  };
}

/**
 * Resolve Gateway LLM routing from environment variables.
 *
 * Precedence:
 *   1. Explicit `LITELLM_BASE_URL` -> LiteLLM proxy mode (ADR-0006 defaults)
 *   2. Configured direct provider keys (`GROQ_API_KEY`, `GITHUB_MODELS_TOKEN`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`)
 *      -> Free direct-provider routing with Cross-Family Critic enforcement (`Planner.family !== Critic.family`)
 *   3. Neither configured -> Default `http://localhost:4000` LiteLLM fallback mode
 */
export function resolveGatewayRouting(
  envVars: Record<string, string | undefined> = process.env
): {
  mode: "litellm" | "direct-free";
  routes: Partial<Record<GatewaySeamName, ProviderRoute>>;
  activeProviders: GatewayProviderName[];
  crossFamilyCritiqueReady: boolean;
} {
  const explicitLiteLLM = envVars.LITELLM_BASE_URL?.trim();
  const liteLLMApiKey = envVars.LITELLM_API_KEY?.trim() || "dev-key";

  if (explicitLiteLLM) {
    return {
      mode: "litellm",
      routes: buildLiteLLMRoutes(explicitLiteLLM, liteLLMApiKey),
      activeProviders: ["litellm"],
      crossFamilyCritiqueReady: true
    };
  }

  const detected = detectDirectProviders(envVars);
  const directOrder: Array<Exclude<GatewayProviderName, "litellm">> = [
    "groq",
    "github",
    "openai",
    "gemini"
  ];
  const activeProviders = directOrder.filter((name) => Boolean(detected[name]));

  if (activeProviders.length === 0) {
    return {
      mode: "litellm",
      routes: buildLiteLLMRoutes("http://localhost:4000", liteLLMApiKey),
      activeProviders: [],
      crossFamilyCritiqueReady: true
    };
  }

  const requestedPlanner = envVars.GATEWAY_PLANNER_PROVIDER?.trim().toLowerCase() as
    | Exclude<GatewayProviderName, "litellm">
    | undefined;
  let plannerProvider: DetectedDirectProvider | undefined =
    requestedPlanner && detected[requestedPlanner] ? detected[requestedPlanner] : undefined;

  if (!plannerProvider) {
    for (const candidate of directOrder) {
      if (detected[candidate]) {
        plannerProvider = detected[candidate];
        break;
      }
    }
  }

  // Fallback should never trigger because activeProviders.length > 0, but satisfy strict TS.
  if (!plannerProvider) {
    return {
      mode: "litellm",
      routes: buildLiteLLMRoutes("http://localhost:4000", liteLLMApiKey),
      activeProviders: [],
      crossFamilyCritiqueReady: true
    };
  }

  const criticOrder: Array<Exclude<GatewayProviderName, "litellm">> = [
    "gemini",
    "groq",
    "github",
    "openai"
  ];
  const requestedCritic = envVars.GATEWAY_CRITIC_PROVIDER?.trim().toLowerCase() as
    | Exclude<GatewayProviderName, "litellm">
    | undefined;

  let criticProvider: DetectedDirectProvider | undefined;
  if (
    requestedCritic &&
    detected[requestedCritic] &&
    detected[requestedCritic]!.family !== plannerProvider.family
  ) {
    criticProvider = detected[requestedCritic];
  } else {
    for (const candidate of criticOrder) {
      const cfg = detected[candidate];
      if (cfg && cfg.family !== plannerProvider.family) {
        criticProvider = cfg;
        break;
      }
    }
  }

  // Seam 5 (Abduce): prefers Gemini (11_AI_ARCHITECTURE.md §2a/§3 long-context), else planner
  const abduceProvider = detected.gemini ?? plannerProvider;
  // Seam 4 (Embed): prefers provider supporting OpenAI-compatible /embeddings
  const embedOrder: Array<Exclude<GatewayProviderName, "litellm">> = ["gemini", "openai", "github"];
  let embedProvider: DetectedDirectProvider | undefined;
  for (const candidate of embedOrder) {
    const cfg = detected[candidate];
    if (cfg?.embeddingsEndpointUrl && cfg.embedModel) {
      embedProvider = cfg;
      break;
    }
  }

  const routes: Partial<Record<GatewaySeamName, ProviderRoute>> = {
    extract: makeDirectRoute(plannerProvider, "extract"),
    draft: makeDirectRoute(plannerProvider, "draft"),
    adjudicate: makeDirectRoute(plannerProvider, "adjudicate"),
    abduce: makeDirectRoute(abduceProvider, "abduce"),
    planner: makeDirectRoute(plannerProvider, "planner")
  };

  if (embedProvider) {
    routes.embed = makeDirectRoute(embedProvider, "embed");
  }
  if (criticProvider) {
    routes.critique = makeDirectRoute(criticProvider, "critique");
  }

  return {
    mode: "direct-free",
    routes,
    activeProviders,
    crossFamilyCritiqueReady: Boolean(criticProvider)
  };
}

/**
 * Strip optional markdown code fences (```json ... ```) before JSON parsing.
 */
export function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/.exec(trimmed);
  if (fenced && fenced[1] !== undefined) {
    return fenced[1].trim();
  }
  return trimmed;
}

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 429]);

const PREFERRED_FALLBACK_CHAT_MODELS: Partial<Record<GatewayProviderName, readonly string[]>> = {
  groq: [
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "llama-3.1-8b-instant",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3-32b"
  ],
  gemini: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
  github: ["gpt-4o-mini", "gpt-4.1-mini"],
  openai: ["gpt-4o-mini", "gpt-4.1-mini"]
};

const NON_CHAT_MODEL_PATTERN = /whisper|tts|playai|orpheus|guard|embed|moderation|safeguard|allam|compound|audio|vision-preview|rerank/i;

/**
 * LiteLLMClient — the provider abstraction. Supports both LiteLLM proxy routing
 * and free direct OpenAI-compatible provider endpoints (Groq, GitHub Models, Gemini).
 */
export class LiteLLMClient {
  private readonly apiBaseUrl: string;
  private readonly apiKey: string;
  private readonly routes: Partial<Record<GatewaySeamName, ProviderRoute>>;
  private readonly mode: "litellm" | "direct-free";
  private readonly activeProviders: readonly GatewayProviderName[];
  private readonly lastTraceErrors = new Map<string, string>();
  private readonly resolvedModelOverrides = new Map<string, string>();

  constructor(
    apiBaseUrl: string,
    apiKey: string,
    routes?: Partial<Record<GatewaySeamName, ProviderRoute>>,
    mode: "litellm" | "direct-free" = "litellm",
    activeProviders: readonly GatewayProviderName[] = []
  ) {
    this.apiBaseUrl = apiBaseUrl;
    this.apiKey = apiKey;
    this.routes = routes ?? buildLiteLLMRoutes(apiBaseUrl, apiKey);
    this.mode = mode;
    this.activeProviders = activeProviders;
  }

  static fromEnv(
    envVars: Record<string, string | undefined> = process.env
  ): LiteLLMClient {
    const resolved = resolveGatewayRouting(envVars);
    const liteBase = envVars.LITELLM_BASE_URL?.trim() || "http://localhost:4000";
    const liteKey = envVars.LITELLM_API_KEY?.trim() || "dev-key";
    return new LiteLLMClient(
      liteBase,
      liteKey,
      resolved.routes,
      resolved.mode,
      resolved.activeProviders
    );
  }

  private getEffectiveApiModel(route: ProviderRoute): string {
    return this.resolvedModelOverrides.get(`${route.provider}:${route.apiModel}`) ?? route.apiModel;
  }

  private formatDisplayModelId(route: ProviderRoute, apiModel: string): string {
    return route.isLiteLLMProxy ? apiModel : `${route.provider}/${apiModel}`.replace(/@/g, "-");
  }

  getSeamSpec(seam: GatewaySeamName): ModelSpec {
    const route = this.routes[seam];
    if (route) {
      const effectiveApiModel = this.getEffectiveApiModel(route);
      return {
        modelId: this.formatDisplayModelId(route, effectiveApiModel),
        family: route.family,
        promptVersion: route.promptVersion,
        seam
      };
    }
    const baseSpec = SEAM_MODEL_SPECS[seam];
    return {
      modelId: baseSpec?.modelId ?? "unknown",
      family: baseSpec?.family ?? (0 as ModelFamily),
      promptVersion: baseSpec?.promptVersion ?? `${seam}.v1`,
      seam
    };
  }

  isSeamAvailable(seam: GatewaySeamName): boolean {
    if (this.mode === "direct-free") {
      return Boolean(this.routes[seam]);
    }
    return true;
  }

  getRoutingSummary(): GatewayRoutingSummary {
    const pickSeam = (seam: "extract" | "draft" | "adjudicate" | "embed" | "abduce" | "critique") => {
      const route = this.routes[seam];
      if (!route) {
        const fallback = SEAM_MODEL_SPECS[seam];
        return {
          live: false,
          provider: "unavailable" as const,
          modelId: fallback?.modelId ?? "unknown",
          family: fallback?.family ?? (0 as ModelFamily)
        };
      }
      const effectiveApiModel = this.getEffectiveApiModel(route);
      return {
        live: this.mode === "direct-free" || this.activeProviders.length > 0,
        provider: route.provider,
        modelId: this.formatDisplayModelId(route, effectiveApiModel),
        family: route.family
      };
    };

    const extractRoute = this.routes.extract;
    const critiqueRoute = this.routes.critique;
    const crossFamilyCritiqueReady = Boolean(
      extractRoute && critiqueRoute && extractRoute.family !== critiqueRoute.family
    );

    return {
      mode: this.mode,
      activeProviders: this.activeProviders,
      crossFamilyCritiqueReady,
      seams: {
        extract: pickSeam("extract"),
        draft: pickSeam("draft"),
        adjudicate: pickSeam("adjudicate"),
        embed: pickSeam("embed"),
        abduce: pickSeam("abduce"),
        critique: pickSeam("critique")
      }
    };
  }

  private resolveRouteForCall(spec: ModelSpec): ProviderRoute | null {
    if (spec.seam) {
      const direct = this.routes[spec.seam];
      if (!direct && this.mode === "direct-free") {
        return null;
      }
      if (direct) return direct;
    }

    for (const route of Object.values(this.routes)) {
      if (route && (route.displayModelId === spec.modelId || route.apiModel === spec.modelId)) {
        return route;
      }
    }

    return {
      provider: "litellm",
      endpointUrl: `${this.apiBaseUrl.replace(/\/$/, "")}/v1/chat/completions`,
      apiKey: this.apiKey,
      apiModel: spec.modelId,
      displayModelId: spec.modelId,
      family: spec.family,
      promptVersion: spec.promptVersion,
      isLiteLLMProxy: true
    };
  }

  private async discoverFallbackModels(route: ProviderRoute, failedModel: string): Promise<string[]> {
    if (route.isLiteLLMProxy) return [];
    const provider = route.provider;
    const preferred = PREFERRED_FALLBACK_CHAT_MODELS[provider] ?? [];
    const modelsUrl = route.endpointUrl.replace(/\/chat\/completions(?:\?.*)?$/i, "/models");

    try {
      const res = await fetch(modelsUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${route.apiKey}` },
        signal: AbortSignal.timeout(5_000)
      });
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Array<{ id?: unknown; active?: unknown }>;
        };
        const availableIds = (Array.isArray(json.data) ? json.data : [])
          .filter(
            (m) =>
              typeof m.id === "string" &&
              m.id.trim().length > 0 &&
              m.active !== false &&
              m.id.trim() !== failedModel &&
              !NON_CHAT_MODEL_PATTERN.test(m.id)
          )
          .map((m) => String(m.id).trim());

        if (availableIds.length > 0) {
          const ordered: string[] = [];
          const seen = new Set<string>();
          for (const pref of preferred) {
            if (availableIds.includes(pref) && !seen.has(pref)) {
              seen.add(pref);
              ordered.push(pref);
            }
          }
          for (const id of availableIds) {
            if (!seen.has(id)) {
              seen.add(id);
              ordered.push(id);
            }
          }
          return ordered.slice(0, 3);
        }
      }
    } catch {
      // Fall through to static provider preference list below
    }

    return preferred.filter((m: string) => m !== failedModel).slice(0, 2);
  }

  /**
   * Call the model with JSON output enforcement + bounded validation retries.
   */
  async call(
    input: CallInput,
    spec: ModelSpec
  ): Promise<Result<CallOutput, Error>> {
    const route = this.resolveRouteForCall(spec);
    if (!route) {
      const msg = `No live cross-family provider route configured for seam "${spec.seam ?? spec.modelId}"`;
      this.recordTraceError(input.traceId, msg);
      return err(new Error(msg));
    }

    const attempts = 2; // bounded re-attempt per 11 §6
    let activeApiModel = this.getEffectiveApiModel(route);
    let recoveredFallbackQueue: string[] | null = null;
    let modelRecoverySteps = 0;

    for (let attempt = 0; attempt <= attempts; ) {
      try {
        let responseFormat: Record<string, unknown> = { type: "json_object" };
        let parsedGrammarSchema: Record<string, unknown> | undefined;
        if (input.grammar) {
          try {
            const parsed = JSON.parse(input.grammar) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedGrammarSchema = parsed as Record<string, unknown>;
            }
          } catch {
            parsedGrammarSchema = undefined;
          }
        }

        // OpenAI and GitHub Models support OpenAI json_schema response_format; keep json_object on Groq
        // because Groq strict json_schema rejects open object properties.
        if (
          parsedGrammarSchema &&
          !route.isLiteLLMProxy &&
          (route.provider === "openai" || route.provider === "github")
        ) {
          responseFormat = {
            type: "json_schema",
            json_schema: {
              name: "constrained_response",
              schema: parsedGrammarSchema,
              strict: false
            }
          };
        }

        const body: Record<string, unknown> = {
          model: activeApiModel,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt }
          ],
          max_tokens: input.maxTokens,
          temperature: input.temperature,
          response_format: responseFormat
        };

        // Only forward LiteLLM-specific parameters to an actual LiteLLM proxy
        if (route.isLiteLLMProxy) {
          if (input.grammar) {
            body.extra_body = parsedGrammarSchema
              ? { guided_json: parsedGrammarSchema, grammar: input.grammar }
              : { grammar: input.grammar };
          }
          if (input.adaptiveThinking && spec.family === 1) {
            body.thinking = { type: "adaptive" };
          }
        }

        const response = await fetch(route.endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${route.apiKey}`
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25_000)
        });

        if (!response.ok) {
          const errText = (await response.text()).slice(0, 300);
          if (response.status === 404 && !route.isLiteLLMProxy && modelRecoverySteps < 3) {
            if (recoveredFallbackQueue === null) {
              recoveredFallbackQueue = await this.discoverFallbackModels(route, activeApiModel);
            }
            const nextModel = recoveredFallbackQueue.shift();
            if (nextModel) {
              console.warn(
                `[gateway][${input.traceId}] provider=${route.provider} model=${activeApiModel} returned 404; switching to live model=${nextModel}`
              );
              activeApiModel = nextModel;
              modelRecoverySteps++;
              continue;
            }
          }
          if (NON_RETRYABLE_STATUSES.has(response.status)) {
            console.warn(
              `[gateway][${input.traceId}] provider=${route.provider} model=${activeApiModel} status=${response.status}: ${errText}`
            );
            const msg = `${route.provider} ${response.status}: ${errText}`;
            this.recordTraceError(input.traceId, msg);
            return err(new Error(msg));
          }
          if (attempt < attempts) {
            attempt++;
            await new Promise((r) => setTimeout(r, 150 * attempt));
            continue;
          }
          const msg = `${route.provider} ${response.status}: ${errText}`;
          this.recordTraceError(input.traceId, msg);
          return err(new Error(msg));
        }

        const data = (await response.json()) as {
          choices?: readonly { message?: { content?: string | null } }[];
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        const rawContent = data.choices?.[0]?.message?.content ?? "";
        const content = stripMarkdownCodeFences(rawContent);
        const promptTokens = data.usage?.prompt_tokens ?? 0;
        const completionTokens = data.usage?.completion_tokens ?? 0;
        const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;

        // Validate the output parses as JSON
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          if (attempt < attempts) {
            attempt++;
            continue;
          }
          const msg = `Model returned invalid JSON after ${attempts + 1} attempts: ${content.slice(0, 200)}`;
          this.recordTraceError(input.traceId, msg);
          return err(new Error(msg));
        }

        // If grammar is valid JSON Schema with required properties, validate required keys on parsed object.
        if (input.grammar && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          try {
            const schema = JSON.parse(input.grammar) as { required?: unknown };
            if (Array.isArray(schema.required)) {
              const obj = parsed as Record<string, unknown>;
              const missing = schema.required.filter(
                (k) => typeof k === "string" && !(k in obj)
              );
              if (missing.length > 0) {
                if (attempt < attempts) {
                  attempt++;
                  continue;
                }
                const msg = `Model JSON missing required grammar keys: ${missing.join(", ")}`;
                this.recordTraceError(input.traceId, msg);
                return err(new Error(msg));
              }
            }
          } catch {
            // Non-JSON grammar checked downstream by seam validator
          }
        }

        if (activeApiModel !== route.apiModel) {
          this.resolvedModelOverrides.set(`${route.provider}:${route.apiModel}`, activeApiModel);
        }

        return ok({
          content,
          usage: {
            promptTokens,
            completionTokens,
            totalTokens
          }
        });
      } catch (e) {
        if (attempt === attempts) {
          const failure = e instanceof Error ? e : new Error(String(e));
          this.recordTraceError(input.traceId, failure.message);
          return err(failure);
        }
        attempt++;
        await new Promise((r) => setTimeout(r, 100 * attempt));
      }
    }

    return err(new Error("Unreachable: bounded re-attempt loop exhausted"));
  }

  /**
   * Call the configured embeddings endpoint (OpenAI-compatible /embeddings) for Seam 4.
   */
  async embed(texts: readonly string[], traceId: string): Promise<Result<EmbedOutput, Error>> {
    const route = this.routes.embed;
    if (!route) {
      return err(new Error("No live embeddings provider route configured for seam \"embed\""));
    }
    if (texts.length === 0) {
      return err(new Error("At least one text is required for embeddings"));
    }

    const candidates =
      route.provider === "gemini" && route.apiModel === "text-embedding-004"
        ? [route.apiModel, "gemini-embedding-001"]
        : [route.apiModel];

    for (let i = 0; i < candidates.length; i++) {
      const modelName = candidates[i]!;
      try {
        const response = await fetch(route.endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${route.apiKey}`
          },
          body: JSON.stringify({
            model: modelName,
            input: texts
          }),
          signal: AbortSignal.timeout(20_000)
        });

        if (!response.ok) {
          const errText = (await response.text()).slice(0, 300);
          if (response.status === 404 && i < candidates.length - 1) {
            continue;
          }
          console.warn(
            `[gateway][${traceId}] embed provider=${route.provider} model=${modelName} status=${response.status}: ${errText}`
          );
          return err(new Error(`${route.provider} embeddings ${response.status}: ${errText}`));
        }

        const data = (await response.json()) as {
          data?: Array<{ index?: number; embedding?: unknown }>;
          usage?: { prompt_tokens?: number; total_tokens?: number };
        };
        const rawItems = Array.isArray(data.data) ? [...data.data] : [];
        rawItems.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

        const vectors: number[][] = [];
        for (const item of rawItems) {
          if (Array.isArray(item.embedding)) {
            const vec = item.embedding.map(Number).filter((v) => Number.isFinite(v));
            if (vec.length > 0) {
              vectors.push(vec);
            }
          }
        }
        if (vectors.length !== texts.length) {
          return err(
            new Error(
              `Embeddings provider returned ${vectors.length} valid vector(s) for ${texts.length} input(s)`
            )
          );
        }

        const promptTokens = data.usage?.prompt_tokens ?? 0;
        const totalTokens = data.usage?.total_tokens ?? promptTokens;
        return ok({
          vectors,
          dimensions: vectors[0]?.length ?? 0,
          modelId: route.isLiteLLMProxy ? modelName : `${route.provider}/${modelName}`.replace(/@/g, "-"),
          provider: route.provider,
          family: route.family,
          usage: { promptTokens, totalTokens }
        });
      } catch (e) {
        return err(e instanceof Error ? e : new Error(String(e)));
      }
    }

    return err(new Error("Embeddings request exhausted model fallbacks"));
  }

  private recordTraceError(traceId: string, message: string): void {
    const cleanId = traceId?.trim();
    if (!cleanId) return;
    const redacted = message
      .trim()
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/\b(gsk_|AIza|sk-|github_pat_|ghp_)[A-Za-z0-9_-]{8,}/g, "$1[REDACTED]")
      .slice(0, 240);
    if (!redacted) return;
    if (this.lastTraceErrors.size >= 200) {
      const oldestKey = this.lastTraceErrors.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastTraceErrors.delete(oldestKey);
      }
    }
    this.lastTraceErrors.set(cleanId, redacted);
  }

  consumeTraceError(traceId: string): string | undefined {
    const cleanId = traceId?.trim();
    if (!cleanId) return undefined;
    const found = this.lastTraceErrors.get(cleanId);
    if (found !== undefined) {
      this.lastTraceErrors.delete(cleanId);
    }
    return found;
  }

  /**
   * Estimate token cost for a call (used by the token-budget gate).
   */
  estimateTokens(systemPrompt: string, userPrompt: string, maxTokens: number): number {
    const inputChars = systemPrompt.length + userPrompt.length;
    const estimatedInput = Math.ceil(inputChars / 4);
    return estimatedInput + maxTokens;
  }
}
