// seams/adjudicate.ts — Seam 3: Adjudicate (11 §3).
//
// Constrained choice among the ConflictType classes the symbolic Reconciler
// already enumerated (06 §2.3 + 06 §5 step 4). Never free-generates a class.
//
// Cites: 11 §3 seam 3 + 06 §2.3 (ConflictType) + ADR-0007 M2-thin.

import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ConflictType } from "@engenox/contracts/entity/v1/conflict";
import {
  type AdjudicateRequest,
  AdjudicateResponseSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import type { AdjudicateResponse } from "@engenox/contracts/service/v1/gateway";
import { type CallInput, type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";

export interface AdjudicateDeps {
  llm: LiteLLMClient;
  budget: TokenBudgetStore;
}

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.adjudicate ?? {
  modelId: "unknown",
  family: ModelFamily.UNSPECIFIED,
  promptVersion: "unknown",
  seam: "adjudicate"
};

function getActiveSpec(llm: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "adjudicate") => ModelSpec }).getSeamSpec;
  if (typeof maybeGetter === "function") {
    return maybeGetter.call(llm, "adjudicate");
  }
  return defaultSpec;
}

const CONFLICT_TYPE_NAME_MAP: Record<string, ConflictType> = {
  STALE: ConflictType.STALE,
  CONFLICT_TYPE_STALE: ConflictType.STALE,
  WRONG: ConflictType.WRONG,
  CONFLICT_TYPE_WRONG: ConflictType.WRONG,
  MISSING: ConflictType.MISSING,
  CONFLICT_TYPE_MISSING: ConflictType.MISSING,
  AMBIGUOUS: ConflictType.AMBIGUOUS,
  CONFLICT_TYPE_AMBIGUOUS: ConflictType.AMBIGUOUS,
  COMPETITOR_DISTORTION: ConflictType.COMPETITOR_DISTORTION,
  CONFLICT_TYPE_COMPETITOR_DISTORTION: ConflictType.COMPETITOR_DISTORTION
};

function formatConflictTypeLabel(ct: ConflictType): string {
  switch (ct) {
    case ConflictType.STALE:
      return `${ct} = STALE (prior/outdated fact)`;
    case ConflictType.WRONG:
      return `${ct} = WRONG (contradicts brand truth)`;
    case ConflictType.MISSING:
      return `${ct} = MISSING (omitted brand or missing schema/citation)`;
    case ConflictType.AMBIGUOUS:
      return `${ct} = AMBIGUOUS (namesake/category confusion)`;
    case ConflictType.COMPETITOR_DISTORTION:
      return `${ct} = COMPETITOR_DISTORTION (competitor attributed or ranked instead)`;
    default:
      return `${ct} = UNSPECIFIED`;
  }
}

export function parseConflictType(raw: unknown): ConflictType | null {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return raw >= 1 && raw <= 5 ? (raw as ConflictType) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n >= 1 && n <= 5 ? (n as ConflictType) : null;
    }
    const upper = trimmed.toUpperCase();
    return CONFLICT_TYPE_NAME_MAP[upper] ?? null;
  }
  return null;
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
  }) as SeamMeta;
}

function timestampFromDate(date: Date): Timestamp {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(date.getTime() / 1000)),
    nanos: date.getMilliseconds() * 1_000_000
  });
}

function fallbackAdjudicate(
  request: AdjudicateRequest,
  traceId: string,
  modelId: string,
  family: ModelFamily,
  promptVersion: string,
  tokens: number
): AdjudicateResponse {
  return create(AdjudicateResponseSchema, {
    conflictType: request.candidateTypes[0] ?? ConflictType.UNSPECIFIED,
    severity: 0.5,
    explainer: "Adjudication fell back to symbolic default — LLM unavailable/budget exhausted.",
    meta: createSeamMeta({
      status: SeamStatus.FALLBACK,
      modelId,
      family,
      promptVersion,
      grounded: false,
      costTokens: tokens,
      traceId,
      ranAt: new Date()
    })
  });
}

export async function runAdjudicate(
  deps: AdjudicateDeps,
  request: AdjudicateRequest
): Promise<AdjudicateResponse> {
  const spec = getActiveSpec(deps.llm);
  const estimate = 1024;
  const gate = await budgetGate(deps.budget, request.tenantId, estimate);
  if (!gate.ok) {
    return fallbackAdjudicate(request, request.idempotencyKey, spec.modelId, spec.family, spec.promptVersion, 0);
  }

  const prompt = `You adjudicate a knowledge conflict. Choose ONE conflict type from the allowed candidates below.

CANDIDATE CONFLICT TYPES:
${request.candidateTypes.map((ct) => `- ${formatConflictTypeLabel(ct)}`).join("\n")}

BRAND-TRUTH NODE: ${request.brandTruthNodeId}
SURFACE ASSERTION: ${request.surfaceAssertionId}

Output ONLY valid JSON:
{
  "conflict_type": <integer code from candidate list above>,
  "severity": <0.0 to 1.0>,
  "explainer": "<one concise paragraph explaining why the brand signal disagrees with brand truth>"
}`;

  // Single bounded call (LiteLLMClient.call handles bounded retries internally)
  const callInput: CallInput = {
    systemPrompt: "You adjudicate conflicts. Output ONLY valid JSON matching the schema.",
    userPrompt: prompt,
    maxTokens: 1024,
    temperature: 0.0,
    traceId: request.idempotencyKey
  };
  const result = await deps.llm.call(callInput, spec);
  if (result.isErr()) {
    return fallbackAdjudicate(request, request.idempotencyKey, spec.modelId, spec.family, spec.promptVersion, 0);
  }
  const output = result.value;

  try {
    const parsed = JSON.parse(output.content) as {
      conflict_type?: unknown;
      conflictType?: unknown;
      severity?: unknown;
      explainer?: unknown;
    };

    const resolvedType = parseConflictType(parsed.conflict_type ?? parsed.conflictType);
    if (resolvedType === null || !request.candidateTypes.includes(resolvedType)) {
      return fallbackAdjudicate(
        request,
        request.idempotencyKey,
        spec.modelId,
        spec.family,
        spec.promptVersion,
        output.usage.totalTokens
      );
    }

    const rawSeverity = typeof parsed.severity === "number" && Number.isFinite(parsed.severity)
      ? parsed.severity
      : 0.5;

    await deps.budget.consume(request.tenantId, output.usage.totalTokens);

    return create(AdjudicateResponseSchema, {
      conflictType: resolvedType,
      severity: Math.max(0, Math.min(1, rawSeverity)),
      explainer:
        typeof parsed.explainer === "string" && parsed.explainer.trim().length > 0
          ? parsed.explainer.trim()
          : "No explainer provided.",
      meta: createSeamMeta({
        status: SeamStatus.OK,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: true,
        costTokens: output.usage.totalTokens,
        traceId: request.idempotencyKey,
        ranAt: new Date()
      })
    });
  } catch {
    return fallbackAdjudicate(
      request,
      request.idempotencyKey,
      spec.modelId,
      spec.family,
      spec.promptVersion,
      output.usage.totalTokens
    );
  }
}
