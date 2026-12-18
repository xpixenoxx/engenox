// seams/critique.ts — Seam 6: Critique (11 §3 + §4).
//
// Cross-family from the Planner's family; may VETO or DEMAND-REPLAN (11 §4).
// The Critic's surviving objections render on Panel 5 (19 §3). The verifier
// reGroundCritique enforces the cross-family invariant (Critic family != Planner family).
//
// Cites: 11 §3 seam 6 + §4 (cross-family) + 19 §3 Panel 5 + ADR-0006 (Opus Planner, GPT-5 Critic).

import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  CriticObjectionSchema,
  CriticVerdict,
  type CritiqueRequest,
  CritiqueResponseSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import type { CriticObjection, CritiqueResponse } from "@engenox/contracts/service/v1/gateway";
import { reGroundCritique } from "@engenox/verifier/verifier";
import { type CallInput, type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";

export interface CritiqueDeps {
  llm: LiteLLMClient;
  budget: TokenBudgetStore;
  plannerFamily: ModelFamily;
}

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.critique ?? {
  modelId: "unknown",
  family: ModelFamily.UNSPECIFIED,
  promptVersion: "unknown",
  seam: "critique"
};

function getActiveSpec(llm: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "critique") => ModelSpec }).getSeamSpec;
  if (typeof maybeGetter === "function") {
    return maybeGetter.call(llm, "critique");
  }
  return defaultSpec;
}

function isCritiqueRouteAvailable(llm: LiteLLMClient): boolean {
  const maybeCheck = (llm as unknown as { isSeamAvailable?: (s: "critique") => boolean }).isSeamAvailable;
  if (typeof maybeCheck === "function") {
    return maybeCheck.call(llm, "critique");
  }
  return true;
}

const CRITIC_VERDICT_NAMES: Record<string, CriticVerdict> = {
  ACCEPT_WITH_RESERVATIONS: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
  CRITIC_VERDICT_ACCEPT_WITH_RESERVATIONS: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
  DEMAND_REPLAN: CriticVerdict.DEMAND_REPLAN,
  CRITIC_VERDICT_DEMAND_REPLAN: CriticVerdict.DEMAND_REPLAN,
  VETO: CriticVerdict.VETO,
  CRITIC_VERDICT_VETO: CriticVerdict.VETO
};

export function parseCriticVerdict(raw: unknown): CriticVerdict | null {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return raw >= 1 && raw <= 3 ? (raw as CriticVerdict) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n >= 1 && n <= 3 ? (n as CriticVerdict) : null;
    }
    return CRITIC_VERDICT_NAMES[trimmed.toUpperCase()] ?? null;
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
  });
}

function timestampFromDate(date: Date): Timestamp {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(date.getTime() / 1000)),
    nanos: date.getMilliseconds() * 1_000_000
  });
}

function fallbackCritique(
  _request: CritiqueRequest,
  traceId: string,
  plannerFamily: ModelFamily,
  spec: ModelSpec = defaultSpec
): CritiqueResponse {
  return create(CritiqueResponseSchema, {
    verdict: CriticVerdict.VETO,
    objections: [
      create(CriticObjectionSchema, {
        perturbation: "critic-unavailable",
        estimatorImpact: "unverified",
        symptom: `Cross-family Critic unavailable or ungrounded for plannerFamily=${ModelFamily[plannerFamily]} — failing closed pending human review`
      })
    ],
    criticFamily: spec.family,
    summary:
      "Critique failed closed (VETO) — cross-family Critic model unavailable, ungrounded, or budget exhausted. Escalate to human review.",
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

/**
 * Critique seam — attacks an intervention; cross-family from Planner.
 * Returns VETO / DEMAND_REPLAN / ACCEPT_WITH_RESERVATIONS + objections (Panel 5).
 */
export async function runCritique(
  deps: CritiqueDeps,
  request: CritiqueRequest
): Promise<CritiqueResponse> {
  const traceId = request.idempotencyKey;
  const spec = getActiveSpec(deps.llm);

  // Enforce cross-family invariant and availability BEFORE burning any upstream quota
  if (
    !isCritiqueRouteAvailable(deps.llm) ||
    spec.family === ModelFamily.UNSPECIFIED ||
    spec.family === deps.plannerFamily
  ) {
    return fallbackCritique(request, traceId, deps.plannerFamily, spec);
  }

  // Budget gate
  const estimate = 4096; // Critique needs more tokens
  const gate = await budgetGate(deps.budget, request.tenantId, estimate);
  if (!gate.ok) {
    return fallbackCritique(request, traceId, deps.plannerFamily, spec);
  }

  // Build the critique prompt with intervention details
  const intervention = request.intervention as Record<string, unknown>;
  const prompt = `You are the CRITIC — an adversarial reviewer from a DIFFERENT model family than the Planner.

PLANNER FAMILY: ${ModelFamily[deps.plannerFamily]}
YOUR FAMILY: ${ModelFamily[spec.family]} — MUST DIFFER from Planner (cross-family invariant, 11 §4).

INTERVENTION TO CRITIQUE:
${JSON.stringify(intervention, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}

Your task: Identify fatal flaws, counterfactuals the Planner missed, or accept with explicit reservations if safe for human PR review.
Consider perturbations from the SCM (11 §4): "What if Bing reindexes mid-window?", "What if the competitor updates their content?"

VERDICTS:
1 = ACCEPT_WITH_RESERVATIONS (survives; reservations render on Panel 5)
2 = DEMAND_REPLAN (redraft with specific objection)
3 = VETO (refuse; unsafe or fabricated claim)

Output ONLY valid JSON:
{
  "verdict": <1|2|3>,
  "objections": [
    {"perturbation": "...", "estimator_impact": "...", "symptom": "..."}
  ],
  "summary": "<one paragraph for PR preview>"
}`;

  // Single bounded call (LiteLLMClient.call handles bounded retries internally)
  const callInput: CallInput = {
    systemPrompt: "You are the cross-family Critic. Output ONLY valid JSON matching the schema.",
    userPrompt: prompt,
    maxTokens: 2048,
    temperature: 0.2,
    traceId
  };
  const result = await deps.llm.call(callInput, spec);
  if (result.isErr()) {
    return fallbackCritique(request, traceId, deps.plannerFamily, spec);
  }
  const output = result.value;

  try {
    const parsed = JSON.parse(output.content) as {
      verdict?: unknown;
      objections?: Array<{
        perturbation?: unknown;
        estimator_impact?: unknown;
        estimatorImpact?: unknown;
        symptom?: unknown;
      }>;
      summary?: unknown;
    };

    const verdict = parseCriticVerdict(parsed.verdict);
    if (verdict === null) {
      return fallbackCritique(request, traceId, deps.plannerFamily, spec);
    }

    const objections: CriticObjection[] = (Array.isArray(parsed.objections) ? parsed.objections : []).map(
      (o) =>
        create(CriticObjectionSchema, {
          perturbation: String(o.perturbation ?? "unspecified"),
          estimatorImpact: String(o.estimator_impact ?? o.estimatorImpact ?? "medium"),
          symptom: String(o.symptom ?? "")
        })
    );

    // Re-ground: cross-family invariant + family spec check
    const critiqueResponse = create(CritiqueResponseSchema, {
      verdict,
      objections,
      criticFamily: spec.family,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      meta: createSeamMeta({
        status: SeamStatus.OK,
        modelId: spec.modelId,
        family: spec.family,
        promptVersion: spec.promptVersion,
        grounded: true,
        costTokens: output.usage.totalTokens,
        traceId,
        ranAt: new Date()
      })
    });

    const reground = reGroundCritique(critiqueResponse, deps.plannerFamily);

    if (reground.isErr()) {
      return fallbackCritique(request, traceId, deps.plannerFamily, spec);
    }

    await deps.budget.consume(request.tenantId, output.usage.totalTokens);

    return critiqueResponse;
  } catch {
    return fallbackCritique(request, traceId, deps.plannerFamily, spec);
  }
}
