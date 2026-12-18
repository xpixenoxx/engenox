// seams/abduce.ts — Seam 5: Abduce (11 §3).
//
// Generates falsifiable causal hypotheses grounded strictly in existing
// KnowledgeConflict IDs. Every emitted hypothesis must pass `reGroundHypothesis`
// from @engenox/verifier AND reference one of `request.conflictIds`. Hallucinated
// conflict back-pointers are rejected deterministically with SeamStatus.REJECTED.

import { randomBytes, randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  type AbduceRequest,
  type AbduceResponse,
  AbduceResponseSchema,
  type FalsifiableHypothesis,
  FalsifiableHypothesisSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import { reGroundHypothesis } from "@engenox/verifier/verifier";
import { type CallInput, type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";
import type { GatewayTracer } from "../telemetry/tracer.js";

export interface AbduceDeps {
  llm?: LiteLLMClient | undefined;
  budget: TokenBudgetStore;
  tracer?: GatewayTracer | undefined;
  traceId?: string | undefined;
  parentSpanId?: string | undefined;
}

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.abduce ?? {
  modelId: "gpt-5",
  family: ModelFamily.OPENAI,
  promptVersion: "abduce.v1",
  seam: "abduce"
};

function getActiveSpec(llm?: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "abduce") => ModelSpec } | undefined)?.getSeamSpec;
  if (typeof maybeGetter === "function" && llm) {
    return maybeGetter.call(llm, "abduce");
  }
  return defaultSpec;
}

const ABDUCE_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["hypotheses"],
  properties: {
    hypotheses: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["hypothesis", "references_conflict_id", "falsification_test"],
        properties: {
          hypothesis: { type: "string", minLength: 5 },
          references_conflict_id: { type: "string", minLength: 1 },
          falsification_test: { type: "string", minLength: 5 }
        }
      }
    }
  }
} as const;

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

export async function runAbduce(
  request: AbduceRequest,
  deps: AbduceDeps
): Promise<AbduceResponse> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const traceId = deps.traceId || request.idempotencyKey || randomUUID();
  const spec = getActiveSpec(deps.llm);
  const providerName = spec.modelId.includes("/") ? (spec.modelId.split("/")[0] ?? "litellm") : "litellm";

  const emitTrace = (params: {
    status: "OK" | "FALLBACK" | "REJECTED";
    grounded: boolean;
    costTokens: number;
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
      seam: "abduce",
      modelId: spec.modelId,
      provider: providerName,
      family: spec.family,
      promptVersion: spec.promptVersion,
      status: params.status,
      grounded: params.grounded,
      costTokens: params.costTokens,
      latencyMs: Math.max(0, endedMs - startedMs),
      constraintApplied: true,
      startedAt,
      endedAt: new Date(endedMs).toISOString(),
      inputSummary: `conflictIds=${request.conflictIds.length}`,
      ...(params.outputSummary ? { outputSummary: params.outputSummary } : {}),
      ...(params.error ? { error: params.error } : {})
    });
  };

  if (!request.conflictIds || request.conflictIds.length === 0) {
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      error: "No conflictIds provided for abduction"
    });
    return create(AbduceResponseSchema, {
      hypotheses: [],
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

  const estimatedTokens = 1536;
  const gate = await budgetGate(deps.budget, request.tenantId, estimatedTokens);
  if (!gate.ok || !deps.llm || typeof deps.llm.call !== "function") {
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      error: !gate.ok ? "Tenant token budget exhausted" : "Abduce LLM route unavailable"
    });
    return create(AbduceResponseSchema, {
      hypotheses: [],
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

  const prompt = `Generate 1 to 3 testable, falsifiable causal hypotheses explaining WHY the AI answer-engine conflicts listed below are occurring, and what concrete empirical signal would disprove each hypothesis.

ALLOWED CONFLICT IDS (every hypothesis MUST reference one exact ID from this list):
${request.conflictIds.map((id) => `- ${id}`).join("\n")}

Respond with valid JSON ONLY:
{
  "hypotheses": [
    {
      "hypothesis": "concise falsifiable mechanism",
      "references_conflict_id": "<exact id from ALLOWED CONFLICT IDS>",
      "falsification_test": "explicit measurable test that would disprove this hypothesis"
    }
  ]
}`;

  const callInput: CallInput = {
    systemPrompt:
      "You are Engenox's causal abduction seam (Seam 5). Every hypothesis must reference an allowed conflict ID and define an explicit falsification test. Emit JSON only.",
    userPrompt: prompt,
    maxTokens: 1024,
    temperature: 0.2,
    grammar: JSON.stringify(ABDUCE_RESPONSE_SCHEMA),
    traceId
  };

  const llmResult = await deps.llm.call(callInput, spec);
  if (llmResult.isErr()) {
    emitTrace({
      status: "FALLBACK",
      grounded: false,
      costTokens: 0,
      error: llmResult.error.message
    });
    return create(AbduceResponseSchema, {
      hypotheses: [],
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

  const tokensUsed = llmResult.value.usage.totalTokens || estimatedTokens;
  await deps.budget.consume(request.tenantId, tokensUsed);

  let parsedRaw: {
    hypotheses?: Array<{
      hypothesis?: unknown;
      references_conflict_id?: unknown;
      referencesConflictId?: unknown;
      falsification_test?: unknown;
      falsificationTest?: unknown;
    }>;
  };
  try {
    parsedRaw = JSON.parse(llmResult.value.content) as typeof parsedRaw;
  } catch (e) {
    emitTrace({
      status: "REJECTED",
      grounded: false,
      costTokens: tokensUsed,
      error: `Invalid Abduce JSON: ${e instanceof Error ? e.message : String(e)}`
    });
    return create(AbduceResponseSchema, {
      hypotheses: [],
      meta: createSeamMeta({
        status: SeamStatus.REJECTED,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: false,
        costTokens: tokensUsed,
        traceId,
        ranAt: new Date()
      })
    });
  }

  const allowedConflicts = new Set(request.conflictIds);
  const rawList = Array.isArray(parsedRaw.hypotheses) ? parsedRaw.hypotheses : [];
  const groundedHypotheses: FalsifiableHypothesis[] = [];
  const rejectedReasons: string[] = [];

  for (let idx = 0; idx < rawList.length; idx++) {
    const row = rawList[idx];
    if (!row || typeof row !== "object") continue;
    const hypText = String(row.hypothesis ?? "").trim();
    const conflictId = String(row.references_conflict_id ?? row.referencesConflictId ?? "").trim();
    const falsificationTest = String(row.falsification_test ?? row.falsificationTest ?? "").trim();

    const candidate = create(FalsifiableHypothesisSchema, {
      hypothesis: hypText,
      referencesConflictId: conflictId,
      falsificationTest
    });

    const verifierRes = reGroundHypothesis(candidate, idx);
    if (verifierRes.isErr()) {
      rejectedReasons.push(`hypothesis[${idx}]: ${verifierRes.error.kind}`);
      continue;
    }
    if (!allowedConflicts.has(conflictId)) {
      rejectedReasons.push(`hypothesis[${idx}]: unknown conflict id ${conflictId}`);
      continue;
    }
    if (!hypText || !falsificationTest) {
      rejectedReasons.push(`hypothesis[${idx}]: empty hypothesis or falsification_test`);
      continue;
    }
    groundedHypotheses.push(candidate);
  }

  if (groundedHypotheses.length === 0) {
    emitTrace({
      status: "REJECTED",
      grounded: false,
      costTokens: tokensUsed,
      error: rejectedReasons.join("; ") || "No grounded hypotheses produced"
    });
    return create(AbduceResponseSchema, {
      hypotheses: [],
      meta: createSeamMeta({
        status: SeamStatus.REJECTED,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: false,
        costTokens: tokensUsed,
        traceId,
        ranAt: new Date()
      })
    });
  }

  emitTrace({
    status: "OK",
    grounded: true,
    costTokens: tokensUsed,
    outputSummary: `hypotheses=${groundedHypotheses.length}`
  });

  return create(AbduceResponseSchema, {
    hypotheses: groundedHypotheses,
    meta: createSeamMeta({
      status: SeamStatus.OK,
      modelId: spec.modelId,
      family: spec.family,
      promptVersion: spec.promptVersion,
      grounded: true,
      costTokens: tokensUsed,
      traceId,
      ranAt: new Date()
    })
  });
}

// Re-export for caller's re-grounding
export { reGroundHypothesis };
