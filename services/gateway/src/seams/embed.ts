// seams/embed.ts — Seam 4: Embed (11 §3).
//
// Calls the Gateway's configured embeddings endpoint, persists tenant-scoped
// vectors in EmbeddingVectorStore, enforces TokenBudgetStore, emits OTel/Langfuse
// trace spans, and falls back gracefully with SeamStatus.FALLBACK on outage/budget exhaustion.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  type EmbedRequest,
  type EmbedResponse,
  EmbedResponseSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import { type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";
import type { GatewayTracer } from "../telemetry/tracer.js";
import type { EmbeddingVectorStore } from "./vectorStore.js";

export interface EmbedDeps {
  llm?: LiteLLMClient | undefined;
  budget: TokenBudgetStore;
  vectorStore?: EmbeddingVectorStore | undefined;
  tracer?: GatewayTracer | undefined;
  traceId?: string | undefined;
  parentSpanId?: string | undefined;
}

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.embed ?? {
  modelId: "bge-m3",
  family: ModelFamily.UNSPECIFIED,
  promptVersion: "embed.v1",
  seam: "embed"
};

function getActiveSpec(llm?: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "embed") => ModelSpec } | undefined)?.getSeamSpec;
  if (typeof maybeGetter === "function" && llm) {
    return maybeGetter.call(llm, "embed");
  }
  return defaultSpec;
}

function createSeamMeta(params: {
  status: SeamStatus;
  modelId: string;
  family: ModelFamily;
  promptVersion: string;
  grounded: boolean;
  costTokens: number;
  traceId: string;
  ranAt: Date;
}): SeamMeta {
  return create(SeamMetaSchema, {
    status: params.status,
    modelId: params.modelId,
    family: params.family,
    promptVersion: params.promptVersion,
    grounded: params.grounded,
    costTokens: params.costTokens,
    traceId: params.traceId,
    ranAt: timestampFromDate(params.ranAt)
  });
}

function timestampFromDate(date: Date): Timestamp {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(date.getTime() / 1000)),
    nanos: date.getMilliseconds() * 1_000_000
  });
}

function deterministicFallbackRef(tenantId: string, text: string): string {
  const prefix = tenantId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) || "tenant";
  const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
  return `vec:${prefix}:${digest}`;
}

export async function runEmbed(
  request: EmbedRequest,
  deps: EmbedDeps
): Promise<EmbedResponse> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const traceId = deps.traceId || request.idempotencyKey || randomUUID();
  const spec = getActiveSpec(deps.llm);
  const providerName = spec.modelId.includes("/") ? (spec.modelId.split("/")[0] ?? "litellm") : "litellm";

  const emitTrace = (params: {
    status: "OK" | "FALLBACK" | "REJECTED";
    grounded: boolean;
    costTokens: number;
    modelId: string;
    provider: string;
    family: number;
    outputSummary?: string | undefined;
    error?: string | undefined;
  }) => {
    if (!deps.tracer) return;
    const endedMs = Date.now();
    deps.tracer.record({
      traceId,
      spanId: randomBytes(8).toString("hex"),
      ...(deps.parentSpanId ? { parentSpanId: deps.parentSpanId } : {}),
      tenantId: request.tenantId,
      seam: "embed",
      modelId: params.modelId,
      provider: params.provider,
      family: params.family,
      promptVersion: spec.promptVersion,
      status: params.status,
      grounded: params.grounded,
      costTokens: params.costTokens,
      latencyMs: Math.max(0, endedMs - startedMs),
      constraintApplied: false,
      startedAt,
      endedAt: new Date(endedMs).toISOString(),
      inputSummary: `texts=${request.texts.length}`,
      ...(params.outputSummary ? { outputSummary: params.outputSummary } : {}),
      ...(params.error ? { error: params.error } : {})
    });
  };

  if (!request.texts || request.texts.length === 0) {
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      modelId: spec.modelId,
      provider: providerName,
      family: spec.family,
      error: "No input texts supplied"
    });
    return create(EmbedResponseSchema, {
      vectorRefs: [],
      meta: createSeamMeta({
        status: SeamStatus.FALLBACK,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: false,
        costTokens: 0,
        traceId,
        ranAt: new Date()
      })
    });
  }

  const estimatedTokens = Math.max(
    16,
    request.texts.reduce((sum, txt) => sum + Math.ceil(txt.length / 4), 0)
  );
  const gate = await budgetGate(deps.budget, request.tenantId, estimatedTokens);
  if (!gate.ok || !deps.llm || typeof deps.llm.embed !== "function") {
    const reason = !gate.ok ? "Tenant token budget exhausted" : "Embeddings provider route unavailable";
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      modelId: spec.modelId,
      provider: providerName,
      family: spec.family,
      error: reason
    });
    return create(EmbedResponseSchema, {
      vectorRefs: [],
      meta: createSeamMeta({
        status: SeamStatus.FALLBACK,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: false,
        costTokens: 0,
        traceId,
        ranAt: new Date()
      })
    });
  }

  const embedResult = await deps.llm.embed(request.texts, traceId);
  if (embedResult.isErr()) {
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      modelId: spec.modelId,
      provider: providerName,
      family: spec.family,
      error: embedResult.error.message
    });
    return create(EmbedResponseSchema, {
      vectorRefs: [],
      meta: createSeamMeta({
        status: SeamStatus.FALLBACK,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: false,
        costTokens: 0,
        traceId,
        ranAt: new Date()
      })
    });
  }

  const out = embedResult.value;
  const costTokens = out.usage.totalTokens || estimatedTokens;
  await deps.budget.consume(request.tenantId, costTokens);

  const nowIso = new Date().toISOString();
  const vectorRefs: string[] = [];
  for (let i = 0; i < request.texts.length; i++) {
    const text = request.texts[i] ?? "";
    const vec = out.vectors[i] ?? [];
    const ref = deps.vectorStore
      ? deps.vectorStore.makeRef(request.tenantId, text)
      : deterministicFallbackRef(request.tenantId, text);
    if (deps.vectorStore) {
      deps.vectorStore.put({
        ref,
        tenantId: request.tenantId,
        text,
        vector: [...vec],
        modelId: out.modelId,
        createdAt: nowIso
      });
    }
    vectorRefs.push(ref);
  }

  emitTrace({
    status: "OK",
    grounded: true,
    costTokens,
    modelId: out.modelId,
    provider: out.provider,
    family: out.family,
    outputSummary: `vectors=${vectorRefs.length}, dims=${out.dimensions}`
  });

  return create(EmbedResponseSchema, {
    vectorRefs,
    meta: createSeamMeta({
      status: SeamStatus.OK,
      modelId: out.modelId,
      family: out.family,
      promptVersion: spec.promptVersion,
      grounded: true,
      costTokens,
      traceId,
      ranAt: new Date()
    })
  });
}
