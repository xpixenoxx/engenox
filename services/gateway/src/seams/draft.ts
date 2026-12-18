// seams/draft.ts — Seam 2: Draft (11 §3).
//
// Drafts schema.org JSON-LD, content briefs, or brand card edits. Grounded in the
// tenant's Brand Card + the conflict the draft targets. The verifier re-grounds
// every claim (schema_validated).
//
// Cites: 11 §3 (Draft table) + 04 §3 F6/F7 (schema.org JSON-LD + content briefs);
//        ADR-0007 (Draft constrained decoding deferred).

import { create } from "@bufbuild/protobuf";
import { type Timestamp, TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  BrandCardFieldEditSchema,
  type InterventionParams,
  InterventionParamsSchema,
  InterventionType
} from "@engenox/contracts/entity/v1/intervention";
import {
  type DraftRequest,
  DraftResponseSchema,
  ModelFamily,
  type SeamMeta,
  SeamMetaSchema,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import type { DraftResponse } from "@engenox/contracts/service/v1/gateway";
import {
  type CallInput,
  type LiteLLMClient,
  type ModelSpec,
  SEAM_MODEL_SPECS
} from "../client/litellm.js";
import {
  type TokenBudgetStore,
  budgetGate,
  estimateTokensForSeam
} from "../middleware/tokenBudget.js";

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.draft ?? {
  modelId: "unknown",
  family: ModelFamily.UNSPECIFIED,
  promptVersion: "unknown",
  seam: "draft"
};

function getActiveSpec(llm: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "draft") => ModelSpec }).getSeamSpec;
  if (typeof maybeGetter === "function") {
    return maybeGetter.call(llm, "draft");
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

function fallbackDraft(
  _request: DraftRequest,
  traceId: string,
  modelId: string,
  family: ModelFamily,
  promptVersion: string,
  costTokens: number
): DraftResponse {
  return create(DraftResponseSchema, {
    params: create(InterventionParamsSchema, { params: { case: "schemaJsonLd", value: "{}" } }),
    schemaValidated: false,
    meta: createSeamMeta({
      status: SeamStatus.FALLBACK,
      modelId,
      family,
      promptVersion,
      grounded: false,
      costTokens,
      traceId,
      ranAt: new Date()
    })
  });
}

function stringifySchemaJsonLd(rawValue: unknown): { compact: string; valid: boolean } {
  let obj: unknown = rawValue;
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return { compact: "{}", valid: false };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { compact: "{}", valid: false };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { compact: "{}", valid: false };
  }
  const rec = obj as Record<string, unknown>;
  const hasContext = typeof rec["@context"] === "string" && rec["@context"].includes("schema.org");
  const hasType = typeof rec["@type"] === "string" && rec["@type"].trim().length > 0;
  const compact = JSON.stringify(rec);
  if (/<script/i.test(compact)) {
    return { compact: "{}", valid: false };
  }
  return { compact, valid: hasContext && hasType };
}

/**
 * Normalize raw LLM JSON output across snake_case, camelCase, raw JSON-LD,
 * or wrapped protobuf shapes into validated InterventionParams.
 */
export function normalizeDraftParams(
  parsed: unknown,
  _interventionType: InterventionType
): { params: InterventionParams; valid: boolean } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      params: create(InterventionParamsSchema, { params: { case: "schemaJsonLd", value: "{}" } }),
      valid: false
    };
  }

  const rec = parsed as Record<string, unknown>;

  // Support pre-wrapped { params: { case, value } }
  if (rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)) {
    const inner = rec.params as { case?: unknown; value?: unknown };
    if (inner.case === "schemaJsonLd") {
      const { compact, valid } = stringifySchemaJsonLd(inner.value);
      return {
        params: create(InterventionParamsSchema, {
          params: { case: "schemaJsonLd", value: compact }
        }),
        valid
      };
    }
    if (inner.case === "contentBrief" && typeof inner.value === "string") {
      const cleaned = inner.value.replace(/https?:\/\//gi, "").trim();
      return {
        params: create(InterventionParamsSchema, {
          params: { case: "contentBrief", value: cleaned }
        }),
        valid: cleaned.length > 0
      };
    }
    if (inner.case === "brandCardField" && inner.value && typeof inner.value === "object") {
      const f = inner.value as Record<string, unknown>;
      const edit = create(BrandCardFieldEditSchema, {
        entityId: String(f.entityId ?? f.entity_id ?? ""),
        field: String(f.field ?? ""),
        oldValue: String(f.oldValue ?? f.old_value ?? ""),
        newValue: String(f.newValue ?? f.new_value ?? "")
      });
      return {
        params: create(InterventionParamsSchema, {
          params: { case: "brandCardField", value: edit }
        }),
        valid: edit.field.trim().length > 0 && edit.newValue.trim().length > 0
      };
    }
  }

  // 1. Explicit schema_json_ld / schemaJsonLd key
  const rawSchema = rec.schema_json_ld ?? rec.schemaJsonLd;
  if (rawSchema !== undefined) {
    const { compact, valid } = stringifySchemaJsonLd(rawSchema);
    return {
      params: create(InterventionParamsSchema, {
        params: { case: "schemaJsonLd", value: compact }
      }),
      valid
    };
  }

  // 2. Top-level raw schema.org JSON-LD object
  if (typeof rec["@context"] === "string" && typeof rec["@type"] === "string") {
    const { compact, valid } = stringifySchemaJsonLd(rec);
    return {
      params: create(InterventionParamsSchema, {
        params: { case: "schemaJsonLd", value: compact }
      }),
      valid
    };
  }

  // 3. Content brief
  const rawBrief = rec.content_brief ?? rec.contentBrief;
  if (typeof rawBrief === "string") {
    const cleaned = rawBrief.replace(/https?:\/\//gi, "").trim();
    return {
      params: create(InterventionParamsSchema, {
        params: { case: "contentBrief", value: cleaned }
      }),
      valid: cleaned.length > 0
    };
  }

  // 4. Brand card field edit
  const rawEdit = rec.brand_card_field ?? rec.brandCardField;
  if (rawEdit && typeof rawEdit === "object" && !Array.isArray(rawEdit)) {
    const f = rawEdit as Record<string, unknown>;
    const edit = create(BrandCardFieldEditSchema, {
      entityId: String(f.entity_id ?? f.entityId ?? ""),
      field: String(f.field ?? ""),
      oldValue: String(f.old_value ?? f.oldValue ?? ""),
      newValue: String(f.new_value ?? f.newValue ?? "")
    });
    return {
      params: create(InterventionParamsSchema, {
        params: { case: "brandCardField", value: edit }
      }),
      valid: edit.field.trim().length > 0 && edit.newValue.trim().length > 0
    };
  }

  return {
    params: create(InterventionParamsSchema, { params: { case: "schemaJsonLd", value: "{}" } }),
    valid: false
  };
}

function buildDraftOutputInstruction(interventionType: InterventionType): string {
  switch (interventionType) {
    case InterventionType.ADD_CONTENT_BRIEF:
      return `Generate a grounded Co-Pilot content brief answering the target buyer query using ONLY verified facts from the Brand Card.
SAFETY RULE: Do NOT include http:// or https:// URLs anywhere in the brief (write bare domains like "example.com").
Output ONLY valid JSON:
{
  "content_brief": "# Heading\\n\\nConcise markdown brief..."
}`;
    case InterventionType.FIX_BRAND_CARD_FIELD:
      return `Propose a concrete Brand Card correction grounded in verified entity facts.
Output ONLY valid JSON:
{
  "brand_card_field": {
    "entity_id": "<entity id>",
    "field": "<field path>",
    "old_value": "<old value>",
    "new_value": "<corrected value>"
  }
}`;
    case InterventionType.ADD_SCHEMA_ELEMENT:
    default:
      return `Generate a valid schema.org JSON-LD object grounded strictly in the Brand Card (include "@context": "https://schema.org", "@type": "Organization", "name", and any verified Brand Card properties — never invent unverified facts or include <script> tags).
Output ONLY valid JSON:
{
  "schema_json_ld": {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": "<brand name>"
  }
}`;
  }
}

/**
 * Draft seam — generates intervention artifacts (schema.org JSON-LD, content brief, brand card edit).
 */
export async function runDraft(
  request: DraftRequest,
  deps: {
    llm: LiteLLMClient;
    budget: TokenBudgetStore;
  }
): Promise<DraftResponse> {
  const traceId = request.idempotencyKey;
  const spec = getActiveSpec(deps.llm);
  const prompt = `You are a grounded Brand Truth intervention drafter for tenant ${request.tenantId}.

BRAND CARD:
${JSON.stringify(request.brandCard, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}

INTERVENTION TYPE: ${request.interventionType}
TARGET CONFLICT: ${request.targetsConflictId}
TARGET SURFACE: ${request.targetSurface}
TARGET QUERY: ${request.targetQuery}
GAP ENTITIES: ${request.gapEntityIds.join(", ") || "(none)"}

${buildDraftOutputInstruction(request.interventionType)}`;

  // Budget gate
  const estimated = estimateTokensForSeam(spec, "Draft system prompt", prompt, 4096);
  const gate = await budgetGate(deps.budget, request.tenantId, estimated);
  if (!gate.ok) {
    return fallbackDraft(request, traceId, spec.modelId, spec.family, spec.promptVersion, 0);
  }

  // Single bounded call (LiteLLMClient.call handles bounded retries internally)
  const callInput: CallInput = {
    systemPrompt: "You generate schema.org JSON-LD and content artifacts. Output ONLY valid JSON.",
    userPrompt: prompt,
    maxTokens: 2048,
    temperature: 0.1,
    traceId
  };
  const result = await deps.llm.call(callInput, spec);
  if (result.isErr()) {
    return fallbackDraft(request, traceId, spec.modelId, spec.family, spec.promptVersion, 0);
  }
  const output = result.value;

  // Parse and normalize schema.org / content brief / field edit
  let params: InterventionParams;
  let schemaValidated = false;
  try {
    const parsed = JSON.parse(output.content);
    const normalized = normalizeDraftParams(parsed, request.interventionType);
    if (!normalized.valid) {
      return fallbackDraft(
        request,
        traceId,
        spec.modelId,
        spec.family,
        spec.promptVersion,
        output.usage.totalTokens
      );
    }
    params = normalized.params;
    schemaValidated = normalized.valid;
  } catch {
    return fallbackDraft(
      request,
      traceId,
      spec.modelId,
      spec.family,
      spec.promptVersion,
      output.usage.totalTokens
    );
  }

  await deps.budget.consume(request.tenantId, output.usage.totalTokens);

  return create(DraftResponseSchema, {
    params,
    schemaValidated,
    meta: createSeamMeta({
      status: SeamStatus.OK,
      modelId: spec.modelId,
      family: spec.family,
      promptVersion: spec.promptVersion,
      grounded: schemaValidated,
      costTokens: output.usage.totalTokens,
      traceId,
      ranAt: new Date()
    })
  });
}
