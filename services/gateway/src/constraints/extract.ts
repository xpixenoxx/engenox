// constraints.ts — the JSON Schema + Outlines/XGrammar constrained decoding specs
// for the Extract seam (M2-thin: constrained decoding on highest-volume seam first).
//
// The grammar restricts the LLM to ONLY emit valid assertion objects where:
//   - subject_id ∈ known_entity_ids
//   - predicate ∈ the tenant's SHACL predicate set (extracted from their Brand Card + surfaces)
//   - object is either a NodeRef (object_id ∈ known_entity_ids) OR a Literal (any JSON value)
//   - mentions.entity_id ∈ known_entity_ids OR "" (the "ARM MISSING" gap signal, 04 §5)
//
// M2-thin implements this as a JSON Schema enforced via a post-hoc validator (the
// constrained decoding integration with Outlines/XGrammar lands at thickening; the
// validator here provides the same guarantee deterministically).
//
// Cites: 11 §3 (Extract seam) + 11 §2b (SHACL shapes = tenant's living entity set) + ADR-0007.

import type { ExtractRequest } from "@engenox/contracts/service/v1/gateway";

// Plain interfaces for validation (not protobuf messages)
export interface ValidatedAssertion {
  subject_id: string;
  predicate: string;
  object: { case: "objectId"; value: string } | { case: "objectLiteral"; value: unknown };
}

export type CanonicalExtractStance =
  | "POSITIVE"
  | "NEUTRAL"
  | "NEGATIVE"
  | "MISREPRESENTED"
  | "OMITTED";

export interface ValidatedMentionRef {
  entity_id: string;
  entity_name?: string;
  stance?: CanonicalExtractStance;
  span_start?: number;
  span_end?: number;
  ranked_at?: number;
}

const VALID_EXTRACT_STANCES = new Set<string>([
  "POSITIVE",
  "NEUTRAL",
  "NEGATIVE",
  "MISREPRESENTED",
  "OMITTED"
]);

export interface ValidatedExtractResponse {
  assertions: ValidatedAssertion[];
  mentions: ValidatedMentionRef[];
}

// The JSON Schema for a single validated assertion (mirrors event.v1.Assertion).
export const AssertionSchema = {
  type: "object",
  required: ["subject_id", "predicate", "object"],
  properties: {
    subject_id: { type: "string", minLength: 1 },
    predicate: { type: "string", minLength: 1 },
    object: {
      type: "object",
      required: ["case"],
      properties: {
        case: { type: "string", enum: ["objectId", "objectLiteral"] },
        value: {}
      }
    }
  },
  additionalProperties: false
} as const;

// The JSON Schema for a mention reference (mirrors entity.v1.MentionRef).
export const MentionRefSchema = {
  type: "object",
  required: ["entity_id"],
  properties: {
    entity_id: { type: "string" },
    entity_name: { type: "string" },
    stance: {
      type: "string",
      enum: ["POSITIVE", "NEUTRAL", "NEGATIVE", "MISREPRESENTED", "OMITTED"]
    },
    span_start: { type: "integer" },
    span_end: { type: "integer" },
    ranked_at: { type: "integer" }
  },
  additionalProperties: false
} as const;

// The JSON Schema for the full ExtractResponse payload.
export const ExtractResponseSchema = {
  type: "object",
  required: ["assertions", "mentions"],
  properties: {
    assertions: {
      type: "array",
      items: AssertionSchema
    },
    mentions: {
      type: "array",
      items: MentionRefSchema
    }
  },
  additionalProperties: false
} as const;

/**
 * Build the constrained decoding prompt for Extract. The prompt includes the
 * tenant's known entity IDs + predicate whitelist so the LLM can only emit
 * valid references. M2-thin: the post-hoc validator enforces; thickening
 * upgrades to Outlines/XGrammar compile-time grammar.
 */
export function buildExtractPrompt(
  request: ExtractRequest,
  predicateWhitelist: readonly string[]
): string {
  const knownEntities = request.knownEntityIds.join(", ") || "(none)";
  const predicates = predicateWhitelist.join(", ") || "(none)";

  return `You are an assertion extractor for tenant ${request.tenantId}.

KNOWN ENTITIES (subject_id must be ONE of these):
${knownEntities}

ALLOWED PREDICATES (predicate must be ONE of these):
${predicates}

ANSWER TO EXTRACT FROM:
${JSON.stringify(request.answer, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}

RULES:
1. Every assertion MUST have: subject_id (EXACT string from KNOWN ENTITIES), predicate (EXACT string from ALLOWED PREDICATES), and object.
2. Each object MUST be EITHER:
   - { "case": "objectId", "value": "<exact id from KNOWN ENTITIES>" }
   - { "case": "objectLiteral", "value": "<string, number, or boolean literal>" }
3. Every mention MUST have entity_id that is either "" (unresolved/wrong-company gap) or from KNOWN ENTITIES, plus entity_name and stance ("POSITIVE" | "NEUTRAL" | "NEGATIVE" | "MISREPRESENTED" | "OMITTED").
4. Disambiguate homonyms FIRST: if the answer confuses the brand with a namesake company in a different industry or with wrong identity facts, label that mention stance "MISREPRESENTED" with entity_id="". Only use "POSITIVE" or "NEGATIVE" for genuine evaluative framing of the resolved target brand.
5. Output ONLY valid JSON matching this exact shape (no commentary or extra keys):
{
  "assertions": [
    {
      "subject_id": "<exact known entity id>",
      "predicate": "mentionsEntity",
      "object": { "case": "objectLiteral", "value": "<concise observed fact>" }
    }
  ],
  "mentions": [
    {
      "entity_id": "<exact known entity id or empty string>",
      "entity_name": "<brand name>",
      "stance": "NEUTRAL"
    }
  ]
}`;
}

const PREDICATE_ALIAS_GROUPS: Record<string, readonly string[]> = {
  hasFeature: [
    "offers",
    "offer",
    "hasproduct",
    "hasproducts",
    "product",
    "products",
    "description",
    "describedas",
    "foundedby",
    "foundedin",
    "category",
    "capability",
    "capabilities",
    "service",
    "services",
    "feature",
    "features",
    "knownfor",
    "knownas",
    "specialty",
    "type",
    "industry",
    "attribute",
    "summary",
    "overview",
    "spec",
    "specs"
  ],
  mentionsEntity: [
    "mentions",
    "mention",
    "brandmention",
    "about",
    "is",
    "isa",
    "competeswith",
    "competitor",
    "relatedto"
  ],
  citesSource: [
    "source",
    "cites",
    "citation",
    "url",
    "website",
    "domain",
    "link",
    "homepage",
    "reference"
  ],
  hasPrice: ["price", "pricing", "cost", "fee"],
  hasRating: ["rating", "score", "stars"],
  hasReviewCount: ["review", "reviews", "reviewcount", "numreviews"],
  hasRanking: ["rank", "ranking", "position", "ranked"]
};

function slugifyEntityToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function resolveKnownEntityId(
  candidate: unknown,
  knownEntityIds?: readonly string[]
): string | unknown {
  if (typeof candidate !== "string") return candidate;
  const trimmed = candidate.trim();
  if (trimmed === "" || !knownEntityIds || knownEntityIds.length === 0) {
    return trimmed;
  }
  if (knownEntityIds.includes(trimmed)) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  const ciMatch = knownEntityIds.find((id) => id.toLowerCase() === lower);
  if (ciMatch !== undefined) {
    return ciMatch;
  }
  const candSlug = slugifyEntityToken(trimmed);
  if (candSlug) {
    const slugMatch = knownEntityIds.find((id) => slugifyEntityToken(id) === candSlug);
    if (slugMatch !== undefined) {
      return slugMatch;
    }
    const prefixMatches = knownEntityIds.filter((id) => {
      const idSlug = slugifyEntityToken(id);
      return (
        idSlug.length >= 3 &&
        (candSlug.startsWith(`${idSlug}-`) || candSlug.endsWith(`-${idSlug}`))
      );
    });
    if (prefixMatches.length === 1 && prefixMatches[0] !== undefined) {
      return prefixMatches[0];
    }
  }
  return trimmed;
}

function resolvePredicateAlias(
  candidate: unknown,
  predicateWhitelist?: readonly string[]
): string | unknown {
  if (typeof candidate !== "string") return candidate;
  const trimmed = candidate.trim();
  if (trimmed === "" || !predicateWhitelist || predicateWhitelist.length === 0) {
    return trimmed;
  }
  if (predicateWhitelist.includes(trimmed)) {
    return trimmed;
  }
  const norm = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  const directMatch = predicateWhitelist.find(
    (p) => p.toLowerCase().replace(/[^a-z0-9]/g, "") === norm
  );
  if (directMatch !== undefined) {
    return directMatch;
  }
  for (const [canonical, aliases] of Object.entries(PREDICATE_ALIAS_GROUPS)) {
    if (predicateWhitelist.includes(canonical) && aliases.includes(norm)) {
      return canonical;
    }
  }
  return trimmed;
}

/**
 * Parse Extract JSON defensively: strips optional markdown fences or brief
 * prose wrappers around the top-level JSON object.
 */
export function parseExtractJson(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const firstBrace = unfenced.indexOf("{");
    const lastBrace = unfenced.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
      } catch {
        // Fall through to unified error below
      }
    }
    throw new Error("Extract JSON parse failed");
  }
}

/**
 * Normalize harmless LLM formatting quirks (primitive object values, wrapper keys,
 * case/slug variants of known entity IDs, predicate aliases, unresolved secondary
 * mention entity_id, lowercase/variant stance) without weakening entity grounding.
 */
export function normalizeExtractPayload(
  raw: unknown,
  knownEntityIds?: readonly string[],
  predicateWhitelist?: readonly string[]
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  const hasAssertions = "assertions" in obj;
  const hasMentions = "mentions" in obj;
  if (!hasAssertions && !hasMentions) {
    return raw;
  }

  const knownSet = knownEntityIds ? new Set(knownEntityIds) : undefined;

  const normalizedAssertions = Array.isArray(obj.assertions)
    ? obj.assertions.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const a = { ...(item as Record<string, unknown>) };
        const rawSubject = a.subject_id ?? a.subjectId;
        if (rawSubject !== undefined) {
          a.subject_id = resolveKnownEntityId(rawSubject, knownEntityIds);
        }
        if (a.predicate !== undefined) {
          a.predicate = resolvePredicateAlias(a.predicate, predicateWhitelist);
        }
        const rawObj = a.object;
        if (
          typeof rawObj === "string" ||
          typeof rawObj === "number" ||
          typeof rawObj === "boolean"
        ) {
          a.object = { case: "objectLiteral", value: rawObj };
        } else if (rawObj && typeof rawObj === "object" && !Array.isArray(rawObj)) {
          const rec = rawObj as Record<string, unknown>;
          if (typeof rec.case !== "string") {
            if ("objectLiteral" in rec || "object_literal" in rec) {
              a.object = {
                case: "objectLiteral",
                value: rec.objectLiteral ?? rec.object_literal
              };
            } else if ("objectId" in rec || "object_id" in rec) {
              a.object = {
                case: "objectId",
                value: String(
                  resolveKnownEntityId(rec.objectId ?? rec.object_id ?? "", knownEntityIds) ?? ""
                )
              };
            }
          } else if (rec.case === "objectId" && typeof rec.value === "string") {
            a.object = {
              case: "objectId",
              value: String(resolveKnownEntityId(rec.value, knownEntityIds) ?? "")
            };
          }
        }
        return a;
      })
    : hasMentions
      ? []
      : obj.assertions;

  const normalizedMentions = Array.isArray(obj.mentions)
    ? obj.mentions.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const m = { ...(item as Record<string, unknown>) };
        if (typeof m.stance === "string") {
          const upper = m.stance.trim().toUpperCase();
          m.stance =
            upper === "MIXED" || upper === "UNKNOWN" || upper === "UNSPECIFIED" || upper === "NONE"
              ? "NEUTRAL"
              : upper;
        }
        if (m.entity_name === undefined && typeof m.entityName === "string") {
          m.entity_name = m.entityName;
        }
        const rawEntityId = m.entity_id ?? m.entityId;
        if (rawEntityId !== undefined) {
          const resolved = resolveKnownEntityId(rawEntityId, knownEntityIds);
          if (
            typeof resolved === "string" &&
            resolved !== "" &&
            knownSet &&
            knownSet.size > 0 &&
            !knownSet.has(resolved)
          ) {
            if (m.entity_name === undefined && typeof rawEntityId === "string") {
              m.entity_name = rawEntityId;
            }
            m.entity_id = "";
          } else {
            m.entity_id = resolved;
          }
        }
        return m;
      })
    : hasAssertions
      ? []
      : obj.mentions;

  return {
    assertions: normalizedAssertions,
    mentions: normalizedMentions
  };
}

/**
 * Post-hoc validator for Extract output. Enforces that every subject_id,
 * resolved object_id, and resolved mention.entity_id is in the known set.
 * This is the M2-thin guarantee; thickening compiles this to an Outlines
 * grammar so the LLM CANNOT produce invalid output.
 */
export function validateExtractResponse(
  response: unknown,
  knownEntityIds: readonly string[],
  predicateWhitelist: readonly string[]
): { ok: true; data: ValidatedExtractResponse } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const known = new Set(knownEntityIds);
  const predicates = new Set(predicateWhitelist);

  if (typeof response !== "object" || response === null) {
    return { ok: false, errors: ["Response is not an object"] };
  }

  const resp = response as Record<string, unknown>;

  // Validate assertions array
  if (!Array.isArray(resp.assertions)) {
    return { ok: false, errors: ["assertions must be an array"] };
  }

  for (let i = 0; i < resp.assertions.length; i++) {
    const a = resp.assertions[i] as Record<string, unknown>;

    // subject_id
    if (typeof a.subject_id !== "string" || a.subject_id === "") {
      errors.push(`assertions[${i}].subject_id: must be non-empty string`);
    } else if (!known.has(a.subject_id)) {
      errors.push(`assertions[${i}].subject_id: "${a.subject_id}" not in known entities`);
    }

    // predicate
    if (typeof a.predicate !== "string" || a.predicate === "") {
      errors.push(`assertions[${i}].predicate: must be non-empty string`);
    } else if (!predicates.has(a.predicate)) {
      errors.push(`assertions[${i}].predicate: "${a.predicate}" not in allowed predicates`);
    }

    // object (discriminated union)
    if (typeof a.object !== "object" || a.object === null) {
      errors.push(`assertions[${i}].object: must be object`);
    } else {
      const obj = a.object as Record<string, unknown>;
      if (obj.case !== "objectId" && obj.case !== "objectLiteral") {
        errors.push(`assertions[${i}].object.case: must be "objectId" or "objectLiteral"`);
      } else if (obj.case === "objectId") {
        if (typeof obj.value !== "string") {
          errors.push(`assertions[${i}].object.value: must be string for objectId`);
        } else if (obj.value !== "" && !known.has(obj.value)) {
          errors.push(`assertions[${i}].object.value: "${obj.value}" not in known entities`);
        }
      }
    }
  }

  // Validate mentions array
  if (!Array.isArray(resp.mentions)) {
    return { ok: false, errors: ["mentions must be an array"] };
  }

  for (let i = 0; i < resp.mentions.length; i++) {
    const m = resp.mentions[i] as Record<string, unknown>;
    if (typeof m.entity_id !== "string") {
      errors.push(`mentions[${i}].entity_id: must be string`);
    } else if (m.entity_id !== "" && !known.has(m.entity_id)) {
      errors.push(`mentions[${i}].entity_id: "${m.entity_id}" not in known entities`);
    }
    if (m.stance !== undefined) {
      if (typeof m.stance !== "string" || !VALID_EXTRACT_STANCES.has(m.stance)) {
        errors.push(
          `mentions[${i}].stance: must be POSITIVE | NEUTRAL | NEGATIVE | MISREPRESENTED | OMITTED`
        );
      }
    }
    if (m.entity_name !== undefined && typeof m.entity_name !== "string") {
      errors.push(`mentions[${i}].entity_name: must be string`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Type-safe cast after validation
  return {
    ok: true,
    data: response as ValidatedExtractResponse
  };
}

/**
 * The M2-thin constrained decoding adapter. Attempts the LLM call with the
 * constrained prompt, then validates. If validation fails, returns the
 * FALLBACK path (empty assertions + status=FALLBACK). The caller handles
 * the candor microcopy.
 */
export async function runExtractWithConstraints(
  request: ExtractRequest,
  callLlm: (prompt: string) => Promise<{ raw: string; tokens: number }>,
  predicateWhitelist: readonly string[]
): Promise<ValidatedExtractResponse> {
  const prompt = buildExtractPrompt(request, predicateWhitelist);
  const { raw, tokens } = await callLlm(prompt);

  const parsed = parseExtractJson(raw);

  const normalized = normalizeExtractPayload(
    parsed,
    request.knownEntityIds,
    predicateWhitelist
  );
  const validated = validateExtractResponse(normalized, request.knownEntityIds, predicateWhitelist);

  if (!validated.ok) {
    // Validation failed → FALLBACK with candor
    throw new Error(`Extract validation failed: ${validated.errors.join("; ")}`);
  }

  return validated.data;
}

/**
 * M2-thin base predicate whitelist. Thickening: per-tenant SHACL shapes from Brand Card + surfaces.
 * Cites: 11 §2b (SHACL shapes = tenant's living entity set + predicate set).
 */
export const DEFAULT_PREDICATES = [
  "hasRanking",
  "hasReviewCount",
  "hasRating",
  "hasPrice",
  "hasFeature",
  "mentionsEntity",
  "citesSource"
] as const;