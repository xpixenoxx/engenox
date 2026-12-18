// seams/extract.ts — Seam 1: Extract (11 §3).
//
// Constrained on tenant's SHACL shapes (known entities + predicates). Highest-volume seam.
// M2-thin: constrained decoding + post-hoc validation + verifier reGroundExtract.
//
// Cites: 11 §3 (Extract) + ADR-0007 (constrained decoding on Extract first).

import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { MentionRefSchema, Stance, Surface } from "@engenox/contracts/entity/v1/surface";
import { AssertionSchema } from "@engenox/contracts/event/v1";
import {
  type ExtractRequest,
  ExtractResponseSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import type { ExtractResponse } from "@engenox/contracts/service/v1/gateway";
import { reGroundExtract } from "@engenox/verifier/verifier";
import { type CallInput, type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import {
  DEFAULT_PREDICATES,
  ExtractResponseSchema as EXTRACT_JSON_SCHEMA,
  type ValidatedExtractResponse,
  buildExtractPrompt,
  runExtractWithConstraints
} from "../constraints/extract.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";

function mapExtractStance(stance?: string): Stance {
  switch (stance) {
    case "POSITIVE":
      return Stance.POSITIVE;
    case "NEUTRAL":
      return Stance.NEUTRAL;
    case "NEGATIVE":
      return Stance.NEGATIVE;
    case "MISREPRESENTED":
      return Stance.MISREPRESENTED;
    case "OMITTED":
      return Stance.OMITTED;
    default:
      return Stance.UNSPECIFIED;
  }
}

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.extract ?? {
  modelId: "unknown",
  family: ModelFamily.UNSPECIFIED,
  promptVersion: "unknown",
  seam: "extract"
};

export interface ExtractDeps {
  llm: LiteLLMClient;
  budget: TokenBudgetStore;
  predicateWhitelist: readonly string[];
}

function getActiveSpec(llm: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "extract") => ModelSpec }).getSeamSpec;
  if (typeof maybeGetter === "function") {
    return maybeGetter.call(llm, "extract");
  }
  return defaultSpec;
}

export async function runExtract(
  request: ExtractRequest,
  deps: ExtractDeps
): Promise<ExtractResponse> {
  const traceId = request.idempotencyKey;
  const spec = getActiveSpec(deps.llm);
  const predicateWhitelist =
    deps.predicateWhitelist.length > 0 ? deps.predicateWhitelist : DEFAULT_PREDICATES;
  const prompt = buildExtractPrompt(request, predicateWhitelist);

  // Budget gate
  const estimated = 2048;
  const gate = await budgetGate(deps.budget, request.tenantId, estimated);
  if (!gate.ok) {
    return fallbackExtract(request, traceId, 0, spec);
  }

  // Single bounded call (LiteLLMClient.call handles bounded retries internally)
  const callInput: CallInput = {
    systemPrompt: "You are an assertion extractor. Output ONLY valid JSON.",
    userPrompt: prompt,
    maxTokens: 2048,
    temperature: 0.0,
    grammar: JSON.stringify(EXTRACT_JSON_SCHEMA),
    traceId
  };
  const result = await deps.llm.call(callInput, spec);
  if (result.isErr()) {
    return fallbackExtract(request, traceId, 0, spec);
  }
  const output = result.value;

  // Constrained parsing + validation (degrade cleanly on invalid LLM JSON)
  let validated: ValidatedExtractResponse;
  try {
    validated = await runExtractWithConstraints(
      request,
      async () => ({
        raw: output.content,
        tokens: output.usage.totalTokens
      }),
      predicateWhitelist
    );
  } catch (err) {
    console.warn(
      `[gateway][extract][${traceId}] Constraint validation fallback: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return fallbackExtract(request, traceId, output.usage.totalTokens, spec);
  }

  const surface = request.answer?.surface ?? Surface.UNSPECIFIED;
  const protoAssertions = validated.assertions.map((a) =>
    create(AssertionSchema, {
      subjectId: a.subject_id,
      predicate: a.predicate,
      object:
        a.object.case === "objectId"
          ? { case: "objectId", value: String(a.object.value ?? "") }
          : {
              case: "objectLiteral",
              value:
                typeof a.object.value === "string"
                  ? a.object.value
                  : JSON.stringify(a.object.value ?? "")
            }
    })
  );

  const protoMentions = validated.mentions.map((m) =>
    create(MentionRefSchema, {
      entityId: m.entity_id,
      entityName: m.entity_name ?? "",
      surface,
      stance: mapExtractStance(m.stance),
      spanStart: m.span_start ?? 0,
      spanEnd: m.span_end ?? 0,
      rankedAt: m.ranked_at ?? 0
    })
  );

  // Build the full response
  const response = create(ExtractResponseSchema, {
    assertions: protoAssertions,
    mentions: protoMentions,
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

  // Verifier re-grounding (independent second opinion)
  const reground = reGroundExtract(response, request.knownEntityIds);

  if (reground.isErr()) {
    console.warn(
      `[gateway][extract][${traceId}] Verifier reGroundExtract fallback: ${reground.error.kind}`
    );
    return fallbackExtract(request, traceId, output.usage.totalTokens, spec);
  }

  await deps.budget.consume(request.tenantId, output.usage.totalTokens);

  return response;
}

function fallbackExtract(
  _request: ExtractRequest,
  traceId: string,
  costTokens = 0,
  spec: ModelSpec = defaultSpec
): ExtractResponse {
  return create(ExtractResponseSchema, {
    assertions: [],
    mentions: [],
    meta: createSeamMeta({
      status: SeamStatus.FALLBACK,
      modelId: spec.modelId,
      family: spec.family,
      promptVersion: spec.promptVersion,
      grounded: false,
      costTokens,
      traceId,
      ranAt: new Date()
    })
  });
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

// Re-exports for callers
export { reGroundExtract };
export { DEFAULT_PREDICATES, buildExtractPrompt, runExtractWithConstraints } from "../constraints/extract.js";
