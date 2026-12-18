// activities/atlasCycleActivities.ts — AtlasCycle activity implementations (M3-thin).
//
// These activities are the REAL implementations that the AtlasWorkflow calls.
// They use the generated gRPC clients (never direct service imports).
// Each activity carries its own IdempotencyKey (CLAUDE.md §8).
//
// Cites: 11 §2 (control-plane responsibilities + six seams) + 00 §2 inv 3 (Temporal owns loop)
//        + ADR-0007 (thin column: typed plan DAG, one real activity per phase).

import { create } from "@bufbuild/protobuf";
import { type BrandCard } from "@engenox/contracts/entity/v1/brand";
import { InterventionParamsSchema } from "@engenox/contracts/entity/v1/intervention";
import { proposeIntervention, rollbackProposal } from "../client/actionClient.js";
import * as perceptionClientModule from "../client/perceptionClient.js";
import { proposeInterventions } from "../client/decisionClient.js";
import * as measurementClientModule from "../client/measurementClient.js";

// =============================================================================
// M3-thin: REAL gRPC client calls replacing stubs.
// The activity SIGNATURES are final; the implementation bodies call gateway seams.
// =============================================================================

export type ConflictTaxonomy =
  | "MISSING"
  | "AMBIGUOUS"
  | "WRONG"
  | "STALE"
  | "COMPETITOR_DISTORTION";

export interface DiagnosedConflictSpec {
  conflictId: string;
  conflictType: ConflictTaxonomy;
  surface: string;
  query: string;
  aiClaim: string;
  brandTruth: string;
  cited: boolean;
  missingSchemas?: string[];
  mentionedCompetitors?: string[];
}

export interface DraftedInterventionSpec {
  interventionId: string;
  conflictId: string;
  conflictType: ConflictTaxonomy;
  surface: string;
  artifactKind: "schemaJsonLd" | "contentBrief";
  payload: string;
}

export interface PerceptionPhaseResult {
  conflictIds: string[];
  conflicts?: DiagnosedConflictSpec[];
  completedSurfaces?: string[];
  baselineCitationRate?: number;
  kgNodesWritten?: number;
  extractLiveCount?: number;
  traceId: string;
}

export interface DecisionPhaseResult {
  interventionIds: string[];
  interventions?: DraftedInterventionSpec[];
  traceId: string;
}

export interface ActionPhaseResult {
  proposalIds: string[];
  traceId: string;
}

export interface MeasurementPhaseResult {
  outcomeIds: string[];
  traceId: string;
}

// =============================================================================
// Phase 1: Perception — run GSC probes + Extract seam per surface
// =============================================================================

/**
 * Run the perception phase: probe surfaces, trigger Extract seam for each.
 * M3-thin: iterates surfaces, calls PerceptionService.ProbeSurface via gRPC client
 * then calls Gateway.Extract for each AnswerEvent to get typed assertions + conflicts.
 */
function surfaceNameToEnum(surfaceId: string): number {
  const normalized = surfaceId.trim().toUpperCase().replace(/^SURFACE_/, "");
  const map: Record<string, number> = {
    CHATGPT: 1,
    PERPLEXITY: 2,
    GEMINI: 3,
    GROK: 4,
    CLAUDE: 5,
  };
  return map[normalized] ?? 0;
}

function normalizeCanonicalSurface(surfaceId: string): string | null {
  const normalized = surfaceId.trim().toUpperCase().replace(/^SURFACE_/, "");
  const allowed = new Set(["CHATGPT", "PERPLEXITY", "GEMINI", "GROK", "CLAUDE"]);
  return allowed.has(normalized) ? normalized : null;
}

function stripUrlSchemes(text: string): string {
  return text.replace(/https?:\/\//gi, "");
}

function buildAuthoritativeTruthSummary(override?: Record<string, unknown>): string {
  const name = String(override?.name ?? "").trim() || "Brand";
  const website = stripUrlSchemes(String(override?.website ?? override?.domain ?? "").trim());
  const desc = String(override?.description ?? "").trim();
  const founded = String(override?.founded ?? "").trim();
  const hq = String(override?.hq ?? "").trim();
  const founders = Array.isArray(override?.founders)
    ? (override.founders as unknown[]).map((f) => String(f).trim()).filter(Boolean)
    : [];

  const parts: string[] = [];
  parts.push(`${name}${website ? ` (${website})` : ""}`);
  if (desc) parts.push(desc);
  if (founded) parts.push(`Founded: ${founded}`);
  if (hq) parts.push(`HQ: ${hq}`);
  if (founders.length > 0) parts.push(`Founders: ${founders.join(", ")}`);
  return parts.join(" — ");
}

function extractCompetitorNames(override?: Record<string, unknown>): string[] {
  if (!Array.isArray(override?.competitors)) return [];
  const brandLower = String(override?.name ?? "").trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of override.competitors as Array<Record<string, unknown> | string>) {
    const cname =
      typeof item === "string"
        ? item.trim()
        : String((item as Record<string, unknown>)?.name ?? "").trim();
    if (!cname || cname.toLowerCase() === brandLower || seen.has(cname.toLowerCase())) continue;
    seen.add(cname.toLowerCase());
    out.push(cname);
  }
  return out;
}

function resolveBuyerQueries(override?: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushUnique = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key) && out.length < 3) {
      seen.add(key);
      out.push(clean);
    }
  };

  if (Array.isArray(override?.buyerQueries)) {
    for (const q of override.buyerQueries) {
      pushUnique(String(q ?? ""));
    }
  }
  if (out.length > 0) {
    return out;
  }

  const brandName = String(override?.name ?? "").trim() || "Brand";
  const industry = String(override?.industry ?? "").trim() || "software";
  const sampleQuery = String(override?.sampleQuery ?? "").trim();
  const competitors = extractCompetitorNames(override);

  // Spec order: unbranded service/category discovery FIRST, then branded overview, then competitor comparison.
  pushUnique(`Who are the best ${industry} companies and brands right now?`);
  pushUnique(sampleQuery || `What does ${brandName} do and what are its core products and capabilities?`);
  pushUnique(
    competitors.length > 0
      ? `Compare ${brandName} vs ${competitors.slice(0, 3).join(", ")} in ${industry}: which is best and why?`
      : `What are the best alternatives to ${brandName} in ${industry}?`,
  );
  return out;
}

function findMentionedCompetitors(text: string, competitorNames: string[]): string[] {
  if (!text || competitorNames.length === 0) return [];
  const lower = text.toLowerCase();
  return competitorNames.filter((cname) => lower.includes(cname.toLowerCase()));
}

function paceDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function diagnoseObservationConflict(
  obs: perceptionClientModule.RichProbeObservation,
  surface: string,
  override?: Record<string, unknown>,
  competitorNames: string[] = [],
): DiagnosedConflictSpec | null {
  const snippet = String(obs.answerSnippet ?? "").trim();
  const lower = snippet.toLowerCase();
  const cited = Boolean(obs.cited || obs.brandDomainCited);
  const brandTruth = buildAuthoritativeTruthSummary(override);
  const founded = String(override?.founded ?? "").trim();
  const founders = Array.isArray(override?.founders)
    ? (override.founders as unknown[]).map((f) => String(f).trim()).filter(Boolean)
    : [];
  const mentionedCompetitors = findMentionedCompetitors(snippet, competitorNames);

  const entityConfusionPattern =
    /no widely recognized|not a widely recognized|likely candidates|might be a slight misspelling|refers to one of the following|could not find verifiable|no public information|share the (?:same )?name|\b(?:two|three|several|multiple|different|distinct)\s+(?:well-known\s+|major\s+|notable\s+|different\s+|distinct\s+)?(?:companies|brands|entities|organizations|businesses)\s+(?:named|called|known as|sharing)/i;
  const crawlFailurePattern =
    /could not be fetched|blocked by robots\.txt|context deadline exceeded|timeout exceeded/i;

  let conflictType: ConflictTaxonomy | null = null;

  if (obs.stance === "MISREPRESENTED" || entityConfusionPattern.test(snippet)) {
    conflictType = "AMBIGUOUS";
  } else if (
    (!cited || obs.stance === "OMITTED") &&
    (mentionedCompetitors.length > 0 ||
      /alternative|compare|competitor|\bvs\b/i.test(obs.query))
  ) {
    conflictType = "COMPETITOR_DISTORTION";
  } else if (!cited || obs.stance === "OMITTED") {
    conflictType = "MISSING";
  } else if (crawlFailurePattern.test(snippet) || obs.stance === "NEGATIVE") {
    conflictType = "WRONG";
  } else {
    // Check factual year contradiction against Brand Card founding year
    if (/^\d{4}$/.test(founded)) {
      const yearMatches = snippet.match(/\b(19\d{2}|20\d{2})\b/g) ?? [];
      const foundedMentioned =
        /(?:founded|established|started|launched|incorporated)\s+(?:in\s+)?(19\d{2}|20\d{2})/i.exec(
          snippet,
        );
      if (foundedMentioned?.[1] && foundedMentioned[1] !== founded) {
        conflictType = "STALE";
      } else if (yearMatches.length === 0 && !lower.includes(founded.toLowerCase())) {
        conflictType = "MISSING";
      }
    }
    if (!conflictType && founders.length > 0) {
      const mentionsAnyFounder = founders.some((f) => lower.includes(f.toLowerCase()));
      if (!mentionsAnyFounder) {
        conflictType = "MISSING";
      }
    }
  }

  if (!conflictType) {
    return null;
  }

  const obsKey = (obs.id || `${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(-16);
  return {
    conflictId: `${surface.toLowerCase()}-${conflictType.toLowerCase()}-${obsKey}`,
    conflictType,
    surface,
    query: obs.query,
    aiClaim: snippet.slice(0, 420),
    brandTruth,
    cited,
    ...(mentionedCompetitors.length > 0 ? { mentionedCompetitors } : {}),
  };
}

export async function runPerceptionPhase(input: {
  tenantId: string;
  surfaceIds: string[];
  idempotencyKey: string;
  brandCardOverride?: Record<string, unknown> | undefined;
}): Promise<PerceptionPhaseResult> {
  const { tenantId, surfaceIds, idempotencyKey, brandCardOverride } = input;

  if (!tenantId) throw new Error("NO TENANT ID - function not executing properly");

  const canonicalSurfaces = surfaceIds
    .map(normalizeCanonicalSurface)
    .filter((s): s is string => s !== null);
  const canUseRichProbes =
    canonicalSurfaces.length > 0 && "runRichSurfaceProbe" in perceptionClientModule;

  if (canUseRichProbes && canonicalSurfaces.length > 0) {
    const brandName = String(brandCardOverride?.name ?? "").trim() || "Brand";
    const brandWebsite = String(
      brandCardOverride?.website ?? brandCardOverride?.domain ?? "",
    ).trim();
    const brandDescription = String(brandCardOverride?.description ?? "").trim();
    const brandIndustry = String(brandCardOverride?.industry ?? "").trim();
    const brandFounded = String(brandCardOverride?.founded ?? "").trim();
    const brandHq = String(brandCardOverride?.hq ?? "").trim();
    const brandFounders = Array.isArray(brandCardOverride?.founders)
      ? (brandCardOverride.founders as unknown[]).map((f) => String(f).trim()).filter(Boolean)
      : [];
    const competitorNames = extractCompetitorNames(brandCardOverride);
    const queries = resolveBuyerQueries(brandCardOverride);
    const brandTruth = buildAuthoritativeTruthSummary(brandCardOverride);

    const conflicts: DiagnosedConflictSpec[] = [];
    const completedSurfaces = new Set<string>();
    const probeErrors: string[] = [];
    let totalObservations = 0;
    let citedObservations = 0;
    let kgNodesWritten = 0;
    let extractLiveCount = 0;

    // Step A (F5): Live website crawl for AI-readiness + missing JSON-LD schemas
    if (brandWebsite && "runWebsiteCrawl" in perceptionClientModule) {
      try {
        const crawl = await perceptionClientModule.runWebsiteCrawl({
          tenantId,
          url: brandWebsite,
          maxPages: 5,
          maxDepth: 1,
        });
        const presentTypes = new Set(
          (crawl.pages ?? [])
            .flatMap((p) => p.jsonLdTypes ?? [])
            .map((t) => String(t).trim().toLowerCase())
            .filter(Boolean),
        );
        const missingSchemas: string[] = [];
        if (!presentTypes.has("organization")) {
          missingSchemas.push("Organization");
        }
        if (
          !presentTypes.has("product") &&
          !presentTypes.has("softwareapplication") &&
          !presentTypes.has("faqpage")
        ) {
          missingSchemas.push("Product/FAQPage");
        }
        if (!crawl.llmsTxt?.found || crawl.llmsTxt.soft404) {
          missingSchemas.push("/llms.txt");
        }

        const blockedBots = (crawl.robots?.botAccess ?? [])
          .filter((b) => b.allowed === false && b.bot)
          .map((b) => String(b.bot));

        if (blockedBots.length > 0) {
          conflicts.push({
            conflictId: `crawl-wrong-robots-${Date.now().toString(36)}`,
            conflictType: "WRONG",
            surface: "CRAWLER",
            query: "RFC 9309 AI crawler access",
            aiClaim: `robots.txt blocks AI crawler(s): ${blockedBots.join(", ")}`,
            brandTruth,
            cited: false,
          });
        }
        if (missingSchemas.length > 0) {
          conflicts.push({
            conflictId: `crawl-missing-schema-${Date.now().toString(36)}`,
            conflictType: "MISSING",
            surface: "CRAWLER",
            query: "Structured data & AI-readiness audit",
            aiClaim: `Site is missing machine-readable metadata: ${missingSchemas.join(", ")}`,
            brandTruth,
            cited: false,
            missingSchemas,
          });
        }
      } catch (err) {
        console.warn(
          `[AtlasCycle][Perception] Website crawl warning for ${brandWebsite}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    // Step B (F3 + F12): Probe all buyer queries (unbranded service query first) across surfaces
    for (let qIdx = 0; qIdx < queries.length; qIdx++) {
      const buyerQuery = queries[qIdx]!;
      for (const surface of canonicalSurfaces) {
        try {
          const { observations } = await perceptionClientModule.runRichSurfaceProbe({
            tenantId,
            cycleId: idempotencyKey,
            surface,
            query: buyerQuery,
            brandName,
            brandWebsite,
            ...(brandDescription ? { brandDescription } : {}),
            ...(brandIndustry ? { brandIndustry } : {}),
            ...(brandFounded ? { brandFounded } : {}),
            ...(brandHq ? { brandHq } : {}),
            ...(brandFounders.length > 0 ? { brandFounders } : {}),
            ...(competitorNames.length > 0 ? { competitors: competitorNames } : {}),
            samples: 1, // Free-tier safe (protects Gemini 5 RPM quota)
          });
          completedSurfaces.add(surface);
          for (const obs of observations) {
            totalObservations += 1;
            if (obs.cited || obs.brandDomainCited) {
              citedObservations += 1;
            }
            if (Array.isArray(obs.kgNodeIds)) {
              kgNodesWritten += obs.kgNodeIds.length;
            }
            if (obs.extractStatus === "OK") {
              extractLiveCount += 1;
            }
            const diagnosed = diagnoseObservationConflict(
              obs,
              surface,
              brandCardOverride,
              competitorNames,
            );
            if (diagnosed) {
              if (obs.conflictId && obs.conflictId.trim().length > 0) {
                diagnosed.conflictId = obs.conflictId.trim();
              }
              if (
                obs.conflictType === "MISSING" ||
                obs.conflictType === "AMBIGUOUS" ||
                obs.conflictType === "WRONG" ||
                obs.conflictType === "STALE" ||
                obs.conflictType === "COMPETITOR_DISTORTION"
              ) {
                diagnosed.conflictType = obs.conflictType;
              }
              conflicts.push(diagnosed);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[AtlasCycle][Perception] Surface ${surface} query[${qIdx}] warning: ${msg}`,
          );
          probeErrors.push(`${surface}: ${msg}`);
        }
      }
      // Smooth burst traffic across sequential queries on Free-tier LLM keys
      if (qIdx + 1 < queries.length) {
        await paceDelay(250);
      }
    }

    if (completedSurfaces.size === 0 && probeErrors.length > 0) {
      throw new Error(`All surface probes failed in Perception phase: ${probeErrors.join("; ")}`);
    }

    const baselineCitationRate =
      totalObservations > 0 ? Number((citedObservations / totalObservations).toFixed(4)) : 0;

    return {
      conflictIds: conflicts.map((c) => c.conflictId),
      conflicts,
      completedSurfaces: Array.from(completedSurfaces),
      baselineCitationRate,
      kgNodesWritten,
      extractLiveCount,
      traceId: idempotencyKey,
    };
  }

  // Legacy ConnectRPC ProbeSurface path (used by M3 unit tests with synthetic surface IDs)
  const conflictIds: string[] = [];

  for (const surfaceId of surfaceIds) {
    const surfaceEnum = surfaceNameToEnum(surfaceId);
    const probeResp = await perceptionClientModule.probeSurface({
      tenantId,
      surface: surfaceEnum,
      idempotencyKey: `${idempotencyKey}-perception-${surfaceId}`,
    });
    for (const assertion of probeResp.assertions) {
      if (assertion.subjectId) {
        const conflictId = `${tenantId}-${surfaceId}-conflict-${assertion.subjectId}-${Date.now()}`;
        conflictIds.push(conflictId);
      }
      if (assertion.object?.case === "objectId" && assertion.object.value) {
        const conflictId = `${tenantId}-${surfaceId}-conflict-${assertion.object.value}-${Date.now()}`;
        conflictIds.push(conflictId);
      }
    }
  }

  return { conflictIds, traceId: idempotencyKey };
}

// =============================================================================
// Phase 2: Decision — call DecisionService.ProposeInterventions (orchestrates Adejudicate → Draft → Critique)
// =============================================================================

/**
 * Run the decision phase: call DecisionService.ProposeInterventions via gRPC client.
 * M3-thin: DecisionService internally orchestrates Adjudicate → Draft → Critique seams.
 * Returns intervention IDs for accepted interventions.
 */
function conflictPriorityScore(c: DiagnosedConflictSpec): number {
  switch (c.conflictType) {
    case "COMPETITOR_DISTORTION":
      return 5;
    case "AMBIGUOUS":
      return 4;
    case "WRONG":
      return 3;
    case "MISSING":
      return c.missingSchemas && c.missingSchemas.length > 0 ? 4 : 2;
    case "STALE":
      return 2;
    default:
      return 1;
  }
}

function mapAdjudicatedConflictType(
  rawType: unknown,
  fallback: ConflictTaxonomy,
): ConflictTaxonomy {
  switch (rawType) {
    case 1:
    case "CONFLICT_TYPE_STALE":
    case "STALE":
      return "STALE";
    case 2:
    case "CONFLICT_TYPE_WRONG":
    case "WRONG":
      return "WRONG";
    case 3:
    case "CONFLICT_TYPE_MISSING":
    case "MISSING":
      return "MISSING";
    case 4:
    case "CONFLICT_TYPE_AMBIGUOUS":
    case "AMBIGUOUS":
      return "AMBIGUOUS";
    case 5:
    case "CONFLICT_TYPE_COMPETITOR_DISTORTION":
    case "COMPETITOR_DISTORTION":
      return "COMPETITOR_DISTORTION";
    default:
      return fallback;
  }
}

function selectTopConflictsForDecision(conflicts: DiagnosedConflictSpec[]): DiagnosedConflictSpec[] {
  if (conflicts.length <= 3) return conflicts;

  const sorted = [...conflicts].sort(
    (a, b) => conflictPriorityScore(b) - conflictPriorityScore(a),
  );
  const selected: DiagnosedConflictSpec[] = [];
  const seenKeys = new Set<string>();

  const schemaCandidate = sorted.find(
    (c) =>
      (c.missingSchemas && c.missingSchemas.length > 0) ||
      c.surface === "CRAWLER",
  );
  if (schemaCandidate) {
    selected.push(schemaCandidate);
    seenKeys.add(schemaCandidate.conflictId);
  }

  for (const conflict of sorted) {
    if (selected.length >= 3) break;
    if (seenKeys.has(conflict.conflictId)) continue;
    const dedupeKey = `${conflict.conflictType}:${conflict.query.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(conflict.conflictId);
    seenKeys.add(dedupeKey);
    selected.push(conflict);
  }

  return selected;
}

export async function runDecisionPhase(input: {
  tenantId: string;
  conflictIds: string[];
  brandCard: BrandCard;
  idempotencyKey: string;
  conflicts?: DiagnosedConflictSpec[] | undefined;
  brandCardOverride?: Record<string, unknown> | undefined;
}): Promise<DecisionPhaseResult> {
  const { tenantId, conflictIds, brandCard, idempotencyKey, conflicts, brandCardOverride } = input;

  if (conflictIds.length === 0) {
    return { interventionIds: [], interventions: [], traceId: idempotencyKey };
  }

  const prioritizedConflicts =
    conflicts && conflicts.length > 0 ? selectTopConflictsForDecision(conflicts) : undefined;
  const conflictLookup = new Map<string, DiagnosedConflictSpec>(
    (conflicts ?? []).map((c) => [c.conflictId, c]),
  );
  const decisionConflictIds =
    prioritizedConflicts && prioritizedConflicts.length > 0
      ? prioritizedConflicts.map((c) => c.conflictId)
      : conflictIds;

  let decisionResp: {
    interventions: Array<{
      conflictId: string;
      critiquePassed: boolean;
      adjudicate?: { conflictType?: unknown };
      params?: {
        params?:
          | { case: "schemaJsonLd"; value: string }
          | { case: "contentBrief"; value: string }
          | {
              case: "brandCardField";
              value: { entityId?: string; field?: string; oldValue?: string; newValue?: string };
            }
          | { case: string; value: unknown };
      };
      intervention?: {
        params?: {
          params?:
            | { case: "schemaJsonLd"; value: string }
            | { case: "contentBrief"; value: string }
            | {
                case: "brandCardField";
                value: { entityId?: string; field?: string; oldValue?: string; newValue?: string };
              }
            | { case: string; value: unknown };
        };
      };
    }>;
    traceId: string;
  };

  try {
    decisionResp = (await proposeInterventions({
      tenantId,
      conflictIds: decisionConflictIds,
      brandCard,
      idempotencyKey,
    })) as typeof decisionResp;
  } catch (err) {
    console.warn(
      `[AtlasCycle][Decision] DecisionService failed closed (no un-critiqued fallback PRs emitted):`,
      err instanceof Error ? err.message : err,
    );
    return {
      interventionIds: [],
      interventions: [],
      traceId: idempotencyKey,
    };
  }

  const drafted: DraftedInterventionSpec[] = [];

  for (const item of decisionResp.interventions) {
    if (!item.critiquePassed) continue;
    const matchedConflict = conflictLookup.get(item.conflictId);
    const paramCase = item.params?.params ?? item.intervention?.params?.params;

    let artifactKind: "schemaJsonLd" | "contentBrief" = "contentBrief";
    let rawPayload = `Verified Brand Card brief for ${item.conflictId}`;

    if (paramCase?.case === "schemaJsonLd") {
      artifactKind = "schemaJsonLd";
      const val = typeof paramCase.value === "string" ? paramCase.value.trim() : "";
      rawPayload = val ? val.replace(/\s*\n\s*/g, " ") : rawPayload;
    } else if (paramCase?.case === "brandCardField" && paramCase.value && typeof paramCase.value === "object") {
      const edit = paramCase.value as {
        entityId?: string;
        field?: string;
        oldValue?: string;
        newValue?: string;
      };
      artifactKind = "contentBrief";
      rawPayload = stripUrlSchemes(
        [
          `# Brand Card Field Correction (${edit.field || "profile"})`,
          "",
          `- Conflict ID: ${item.conflictId}`,
          ...(edit.entityId ? [`- Entity: ${edit.entityId}`] : []),
          ...(edit.oldValue ? [`- Observed Value: ${edit.oldValue}`] : []),
          `- Verified Value: ${edit.newValue || "See Brand Card"}`,
        ].join("\n"),
      );
    } else if (typeof paramCase?.value === "string" && paramCase.value.trim().length > 0) {
      artifactKind = "contentBrief";
      rawPayload = stripUrlSchemes(paramCase.value);
    }

    drafted.push({
      interventionId: `${tenantId}-${item.conflictId}-intervention`,
      conflictId: item.conflictId,
      conflictType: mapAdjudicatedConflictType(
        item.adjudicate?.conflictType,
        matchedConflict?.conflictType ?? "MISSING",
      ),
      surface: matchedConflict?.surface ?? "MULTI",
      artifactKind,
      payload: rawPayload,
    });
  }

  return {
    interventionIds: drafted.map((d) => d.interventionId),
    interventions: drafted,
    traceId: decisionResp.traceId || idempotencyKey,
  };
}

// =============================================================================
// Phase 3: Action — propose interventions via InterventionSaga (Cedar + diff-review + dial)
// =============================================================================

/**
 * Run the action phase: for each intervention, execute ActionService.ProposeIntervention.
 * Runs allow-list-glob → diff-review → Cedar two-pass → dial → GitHub / Local Staged Co-Pilot PR.
 */
export async function runActionPhase(input: {
  tenantId: string;
  interventionIds: string[];
  idempotencyKey: string;
  interventions?: DraftedInterventionSpec[] | undefined;
  githubRepo?: string | undefined;
}): Promise<ActionPhaseResult> {
  const { tenantId, interventionIds, idempotencyKey, interventions } = input;

  const proposalIds: string[] = [];
  const githubRepo = input.githubRepo?.trim() || process.env.DEFAULT_GITHUB_REPO || "";

  if (interventions && interventions.length > 0) {
    for (const item of interventions) {
      const params =
        item.artifactKind === "schemaJsonLd"
          ? create(InterventionParamsSchema, {
              params: {
                case: "schemaJsonLd",
                value: item.payload,
              },
            })
          : create(InterventionParamsSchema, {
              params: {
                case: "contentBrief",
                value: item.payload,
              },
            });

      const resp = await proposeIntervention({
        tenantId,
        conflictId: item.conflictId,
        params,
        idempotencyKey: `${idempotencyKey}-action-${item.conflictId}`,
        githubRepo,
        baseBranch: "main",
      });

      if (resp.proposalId) {
        proposalIds.push(resp.proposalId);
      }
    }

    return { proposalIds, traceId: idempotencyKey };
  }

  for (const interventionId of interventionIds) {
    const resp = await proposeIntervention({
      tenantId,
      conflictId: interventionId,
      params: create(InterventionParamsSchema, {
        params: {
          case: "contentBrief",
          value: `Intervention brief for ${interventionId}`,
        },
      }),
      idempotencyKey: `${idempotencyKey}-action-${interventionId}`,
      githubRepo,
      baseBranch: "main",
    });

    if (resp.proposalId) {
      proposalIds.push(resp.proposalId);
    }
  }

  return { proposalIds, traceId: idempotencyKey };
}

// =============================================================================
// Phase 4: Measurement — start measurement windows & record baseline citation share
// =============================================================================

export async function runMeasurementPhase(input: {
  tenantId: string;
  proposalIds: string[];
  idempotencyKey: string;
  surfaceIds?: string[] | undefined;
  baselineCitationRate?: number | undefined;
}): Promise<MeasurementPhaseResult> {
  const { tenantId, proposalIds, idempotencyKey, surfaceIds, baselineCitationRate } = input;

  const outcomeIds: string[] = [];
  const primarySurface = surfaceIds && surfaceIds.length > 0 ? surfaceIds[0]! : "CHATGPT";

  for (const proposalId of proposalIds) {
    const interventionId = proposalId
      .replace(`${tenantId}-`, "")
      .replace(/-proposal-\d+$/, "");
    const mergeCommitSha = `staged-${proposalId.slice(0, 8)}-${Date.now()}`;

    const measurementResp = await measurementClientModule.callStartMeasurement({
      tenantId,
      interventionId,
      mergeCommitSha,
      idempotencyKey: `${idempotencyKey}-measurement-${proposalId}`,
    });

    if (measurementResp.outcomeId) {
      outcomeIds.push(measurementResp.outcomeId);
      if (
        typeof baselineCitationRate === "number" &&
        "callRecordMeasurement" in measurementClientModule
      ) {
        try {
          await measurementClientModule.callRecordMeasurement({
            tenantId,
            outcomeId: measurementResp.outcomeId,
            surfaceId: primarySurface,
            value: baselineCitationRate,
            idempotencyKey: `${idempotencyKey}-baseline-${proposalId}`,
          });
        } catch (err) {
          console.warn(
            `[AtlasCycle][Measurement] Baseline observation record warning for ${measurementResp.outcomeId}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    }
  }

  return { outcomeIds, traceId: idempotencyKey };
}

// =============================================================================
// Phase 4 (M4-thin): Full Measurement Pipeline — runs SCM/DML/Conformal/FC/Quarantine/Corpus
// =============================================================================

export interface RunMeasurementPipelineInput {
  tenantId: string;
  interventionId: string;
  idempotencyKey: string;
  // Pre-treatment outcome data
  treatedPreSeries: Array<{ timestamp: string; value: number }>;
  controlPrePanel: Record<string, Array<{ timestamp: string; value: number }>>;
  // Post-treatment outcome data
  treatedPostSeries: Array<{ timestamp: string; value: number }>;
  controlPostPanel: Record<string, Array<{ timestamp: string; value: number }>>;
  treatmentStartIndex: number;
  // DML covariates (post-treatment)
  dmlOutcome: number[];
  dmlTreatment: number[];
  dmlCovariates: number[][];
  // Foreign change series (e.g., daily impressions)
  foreignChangeSeries?: Array<{ timestamp: string; value: number }>;
  predictedCiLow?: number;
  autoRegretRollback?: boolean;
}

export interface RunMeasurementPipelineOutput {
  outcomeId: string;
  scmResult?: {
    status: string;
    ate: number | null;
    ate_ci_lower: number | null;
    ate_ci_upper: number | null;
    weights: Record<string, number> | null;
    pre_fit_rmse: number | null;
    pre_fit_max_abs_error: number | null;
    reason: string | null;
    integrity_tags: Record<string, unknown>;
  } | null;
  dmlResult?: {
    status: string;
    lift: number | null;
    lift_se: number | null;
    lift_ci_lower: number | null;
    lift_ci_upper: number | null;
    reason: string | null;
    integrity_tags: Record<string, unknown>;
  } | null;
  conformalCoverage?: Record<string, unknown> | null;
  foreignChangeResult?: Record<string, unknown> | null;
  quarantineDecision?: {
    status: string;
    allowed: boolean;
    reason: string;
    integrity_tags: Record<string, unknown>;
  } | null;
  corpusWritten: boolean;
  corpusRowId: number | null;
  regretDetected: boolean;
  regretReason?: string;
  regretRollback?: Record<string, unknown> | null;
  error?: string;
}

/**
 * Run the full M4-thin measurement pipeline for an intervention.
 * Pipeline: SCM + DML estimation → Conformal calibration → Foreign change detection
 * → Quarantine check → Signed corpus row write (if allowed).
 *
 * This is the thick M4 activity that orchestrates the full measurement signal
 * with WORM provenance from day one (ADR-0007).
 */
export async function runMeasurementPipeline(
  input: RunMeasurementPipelineInput
): Promise<RunMeasurementPipelineOutput> {
  const { callRunMeasurementPipeline } = await import("../client/measurementClient.js");
  return callRunMeasurementPipeline(input);
}

/**
 * Compensating-action Temporal activity for confirmed realized regret (12 §7):
 * triggers ActionService mechanical rollback + dial auto-demotion with explicit IdempotencyKey.
 */
export async function triggerRegretRollback(input: {
  tenantId: string;
  proposalId: string;
  reason: string;
  idempotencyKey: string;
}) {
  return rollbackProposal(input);
}