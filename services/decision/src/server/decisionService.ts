// server/decisionService.ts — DecisionService implementation.
//
// Implements ProposeInterventions: for each conflict, runs the three-seam
// Planner pipeline: Adjudicate → Draft → Critique (cross-family) with bounded
// 1-shot DEMAND_REPLAN recovery, independent libs/verifier re-grounding
// (reGroundCritique + deterministic Draft/Adjudicate guards), bi-temporal KG
// persistence, and tenant-scoped full candor audit logs.
//
// Cites: 11 §2/§3/§4 (Planner + cross-family Critic), 13 §3 (assertion_view write),
//        ADR-0007 (thin column: one real activity per phase).

import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AssertedNodeSchema,
  EntityType,
  ProvenanceRefSchema,
  ProvenanceSourceType,
  TimeIntervalSchema,
} from "@engenox/contracts/entity/v1";
import type { BrandCard } from "@engenox/contracts/entity/v1/brand";
import { ConflictType } from "@engenox/contracts/entity/v1/conflict";
import { InterventionSchema, InterventionType } from "@engenox/contracts/entity/v1/intervention";
import { Surface } from "@engenox/contracts/entity/v1/surface";
import { CriticVerdict, ModelFamily, SeamStatus } from "@engenox/contracts/service/v1/gateway";
import {
  callAdjudicate,
  callCritique,
  callDraft,
} from "@engenox/gateway-client";
import {
  type AssertionStore,
  InMemoryAssertionStore,
} from "@engenox/kg";
import { reGroundCritique } from "@engenox/verifier/verifier";

import {
  GetDecisionTraceRequestSchema,
  GetDecisionTraceResponseSchema,
  type ProposeInterventionsRequestSchema,
  type ProposeInterventionsResponseSchema,
  ProposedInterventionSchema,
} from "@engenox/contracts/service/v1/decision";

export interface DecisionSeamDeps {
  callAdjudicate?: typeof callAdjudicate;
  callDraft?: typeof callDraft;
  callCritique?: typeof callCritique;
  kg?: AssertionStore;
  conflictContexts?: ReadonlyMap<string, PerceptionConflictContext>;
}

export interface PerceptionConflictContext {
  conflictId: string;
  conflictType: string;
  surface: string;
  query: string;
  aiClaim: string;
  brandTruth: string;
  explainer?: string;
}

export interface DecisionAuditEntry {
  traceId: string;
  tenantId: string;
  conflictId: string;
  surface: string;
  query: string;
  decidedAt: string;
  outcome: "ACCEPTED" | "VETOED" | "DEMAND_REPLAN_ESCALATED" | "FALLBACK";
  replanned: boolean;
  verifierPassed: boolean;
  verifierReason?: string;
  adjudicate: {
    conflictType: string;
    severity: number;
    explainer: string;
    status: string;
    modelId: string;
    family: number;
    grounded: boolean;
    costTokens: number;
  };
  draft: {
    artifactKind: string;
    payload: string;
    schemaValidated: boolean;
    status: string;
    modelId: string;
    family: number;
    grounded: boolean;
    costTokens: number;
  };
  critique?: {
    verdict: string;
    plannerFamily: number;
    criticFamily: number;
    crossFamilyVerified: boolean;
    summary: string;
    objections: Array<{
      perturbation: string;
      estimatorImpact: string;
      symptom: string;
    }>;
    status: string;
    modelId: string;
    grounded: boolean;
    costTokens: number;
  };
}

const MAX_AUDIT_ENTRIES_PER_TENANT = 200;

// Per-url in-memory KG stores + tenant-scoped trace & audit logs
const kgStores = new Map<string, AssertionStore>();
const decisionTraces = new Map<string, MessageInitShape<typeof ProposedInterventionSchema>[]>();
const decisionAuditLog = new Map<string, DecisionAuditEntry[]>();

function getKgStore(gatewayUrl: string): AssertionStore {
  let store = kgStores.get(gatewayUrl);
  if (!store) {
    store = new InMemoryAssertionStore();
    kgStores.set(gatewayUrl, store);
  }
  return store;
}

function appendDecisionAudit(tenantId: string, entry: DecisionAuditEntry): void {
  if (!tenantId) return;
  const existing = decisionAuditLog.get(tenantId) ?? [];
  existing.push(entry);
  if (existing.length > MAX_AUDIT_ENTRIES_PER_TENANT) {
    existing.splice(0, existing.length - MAX_AUDIT_ENTRIES_PER_TENANT);
  }
  decisionAuditLog.set(tenantId, existing);
}

/**
 * List tenant-scoped 3-seam Decision audits newest-first (including vetoed/escalated runs).
 */
export function listDecisionAudits(
  tenantId: string,
  conflictId?: string,
  limit = 50
): DecisionAuditEntry[] {
  const entries = decisionAuditLog.get(tenantId) ?? [];
  const filtered = conflictId
    ? entries.filter((e) => e.conflictId === conflictId)
    : entries;
  const max = limit > 0 ? limit : 50;
  return filtered.slice(-max).reverse();
}

function formatConflictTypeName(ct: ConflictType): string {
  switch (ct) {
    case ConflictType.STALE:
      return "STALE";
    case ConflictType.WRONG:
      return "WRONG";
    case ConflictType.MISSING:
      return "MISSING";
    case ConflictType.AMBIGUOUS:
      return "AMBIGUOUS";
    case ConflictType.COMPETITOR_DISTORTION:
      return "COMPETITOR_DISTORTION";
    default:
      return "UNSPECIFIED";
  }
}

function inferConflictTypeFromContext(
  conflictId: string,
  ctx?: PerceptionConflictContext
): ConflictType | null {
  const src = (ctx?.conflictType || conflictId).toUpperCase();
  if (src.includes("COMPETITOR_DISTORTION")) return ConflictType.COMPETITOR_DISTORTION;
  if (src.includes("AMBIGUOUS")) return ConflictType.AMBIGUOUS;
  if (src.includes("WRONG")) return ConflictType.WRONG;
  if (src.includes("STALE")) return ConflictType.STALE;
  if (src.includes("MISSING")) return ConflictType.MISSING;
  return null;
}

function formatSeamStatusLabel(status?: SeamStatus): string {
  switch (status) {
    case SeamStatus.OK:
      return "OK";
    case SeamStatus.FALLBACK:
      return "FALLBACK";
    case SeamStatus.REJECTED:
      return "REJECTED";
    default:
      return "UNSPECIFIED";
  }
}

function formatCriticVerdictLabel(verdict?: CriticVerdict): string {
  switch (verdict) {
    case CriticVerdict.ACCEPT_WITH_RESERVATIONS:
      return "ACCEPT_WITH_RESERVATIONS";
    case CriticVerdict.DEMAND_REPLAN:
      return "DEMAND_REPLAN";
    case CriticVerdict.VETO:
      return "VETO";
    default:
      return "UNSPECIFIED";
  }
}

function mapConflictToInterventionType(conflictType: ConflictType): InterventionType {
  switch (conflictType) {
    case ConflictType.MISSING:
      return InterventionType.ADD_SCHEMA_ELEMENT;
    case ConflictType.STALE:
    case ConflictType.WRONG:
      return InterventionType.FIX_BRAND_CARD_FIELD;
    case ConflictType.AMBIGUOUS:
    case ConflictType.COMPETITOR_DISTORTION:
      return InterventionType.ADD_CONTENT_BRIEF;
    default:
      return InterventionType.ADD_SCHEMA_ELEMENT;
  }
}

function inferSurfaceFromConflictId(
  conflictId: string,
  ctx?: PerceptionConflictContext
): Surface {
  const upper = `${ctx?.surface ?? ""} ${conflictId}`.toUpperCase();
  if (upper.includes("PERPLEXITY")) return Surface.PERPLEXITY;
  if (upper.includes("GEMINI")) return Surface.GEMINI;
  if (upper.includes("GROK")) return Surface.GROK;
  if (upper.includes("CLAUDE")) return Surface.CLAUDE;
  return Surface.CHATGPT;
}

function surfaceShortName(surface: Surface): string {
  switch (surface) {
    case Surface.CHATGPT:
      return "CHATGPT";
    case Surface.PERPLEXITY:
      return "PERPLEXITY";
    case Surface.GEMINI:
      return "GEMINI";
    case Surface.GROK:
      return "GROK";
    case Surface.CLAUDE:
      return "CLAUDE";
    default:
      return "CHATGPT";
  }
}

function summarizeBrandCard(brandCard?: BrandCard): string {
  const org = brandCard?.organization;
  if (!org) return "Brand Card profile";
  const parts: string[] = [];
  if (org.legalName) parts.push(org.legalName);
  if (org.primaryUrl) parts.push(org.primaryUrl);
  if (org.category) parts.push(`Category: ${org.category}`);
  if (org.foundedDate) parts.push(`Founded: ${org.foundedDate}`);
  if (org.hq?.locality) parts.push(`HQ: ${org.hq.locality}`);
  if (Array.isArray(org.founders) && org.founders.length > 0) {
    parts.push(`Founders: ${org.founders.join(", ")}`);
  }
  if (org.voice) parts.push(org.voice.slice(0, 140));
  return parts.join(" | ") || "Brand Card profile";
}

function extractDraftArtifact(
  draftResp: Awaited<ReturnType<typeof callDraft>>
): { artifactKind: string; payload: string; valid: boolean } {
  const oneof = draftResp.params?.params;
  if (!oneof) {
    return { artifactKind: "none", payload: "", valid: false };
  }
  if (oneof.case === "schemaJsonLd") {
    const val = String(oneof.value ?? "").trim();
    const isFallbackEmpty = val === "" || val === "{}";
    let jsonValid = false;
    if (!isFallbackEmpty) {
      try {
        const parsed = JSON.parse(val) as Record<string, unknown>;
        jsonValid = Boolean(
          parsed &&
            typeof parsed === "object" &&
            (String(parsed["@context"] ?? "").includes("schema.org") ||
              typeof parsed["@type"] === "string")
        );
      } catch {
        jsonValid = false;
      }
    }
    const valid = draftResp.schemaValidated === true && draftResp.meta?.status !== SeamStatus.FALLBACK && jsonValid;
    return { artifactKind: "schemaJsonLd", payload: val, valid };
  }
  if (oneof.case === "contentBrief") {
    const val = String(oneof.value ?? "").trim();
    const valid = draftResp.schemaValidated === true && draftResp.meta?.status !== SeamStatus.FALLBACK && val.length > 0;
    return { artifactKind: "contentBrief", payload: val, valid };
  }
  if (oneof.case === "brandCardField" && oneof.value) {
    const edit = oneof.value;
    const valid =
      draftResp.schemaValidated === true &&
      draftResp.meta?.status !== SeamStatus.FALLBACK &&
      edit.field.trim().length > 0 &&
      edit.newValue.trim().length > 0;
    return {
      artifactKind: "brandCardField",
      payload: JSON.stringify({
        entityId: edit.entityId,
        field: edit.field,
        oldValue: edit.oldValue,
        newValue: edit.newValue,
      }),
      valid,
    };
  }
  return { artifactKind: "none", payload: "", valid: false };
}

function verifyCritiqueWithLibVerifier(
  critiqueResp: Awaited<ReturnType<typeof callCritique>>,
  plannerFamily: ModelFamily
): { accepted: boolean; crossFamilyVerified: boolean; reason?: string } {
  const verifierRes = reGroundCritique(critiqueResp, plannerFamily);
  if (verifierRes.isErr()) {
    return {
      accepted: false,
      crossFamilyVerified: false,
      reason: `libs/verifier rejected Critique: ${verifierRes.error.kind}`,
    };
  }

  if (critiqueResp.meta?.status !== SeamStatus.OK || critiqueResp.meta?.grounded !== true) {
    return {
      accepted: false,
      crossFamilyVerified: true,
      reason: `Critique seam status=${formatSeamStatusLabel(critiqueResp.meta?.status)} grounded=${String(critiqueResp.meta?.grounded)}`,
    };
  }

  if (critiqueResp.verdict !== CriticVerdict.ACCEPT_WITH_RESERVATIONS) {
    return {
      accepted: false,
      crossFamilyVerified: true,
      reason: `Critic returned ${formatCriticVerdictLabel(critiqueResp.verdict)}`,
    };
  }

  return { accepted: true, crossFamilyVerified: true };
}

function readConflictsFromKg(
  kg: AssertionStore,
  tenantId: string,
  conflictIds: readonly string[],
  providedContexts?: ReadonlyMap<string, PerceptionConflictContext>,
): Map<string, PerceptionConflictContext> {
  const map = new Map<string, PerceptionConflictContext>();
  if (providedContexts) {
    for (const [k, v] of providedContexts.entries()) {
      map.set(k, v);
    }
  }
  if (!tenantId) return map;

  const validAt = { seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 0 };
  for (const conflictId of conflictIds) {
    if (map.has(conflictId)) continue;
    const viewRes = kg.view({ tenantId, entityId: conflictId, validAt });
    if (viewRes.isOk() && viewRes.value.length > 0) {
      const node = viewRes.value[0]!;
      const extractedTag = node.provenance?.extractedBy ?? "";
      const surfaceName =
        /perplexity/i.test(extractedTag)
          ? "PERPLEXITY"
          : /gemini/i.test(extractedTag)
            ? "GEMINI"
            : /claude/i.test(extractedTag)
              ? "CLAUDE"
              : /grok/i.test(extractedTag)
                ? "GROK"
                : "CHATGPT";
      map.set(conflictId, {
        conflictId,
        conflictType: node.entityType === EntityType.KNOWLEDGE_CONFLICT ? "MISSING" : "WRONG",
        surface: surfaceName,
        query: node.provenance?.sourceId ?? "",
        aiClaim: "",
        brandTruth: "",
      });
    }
  }
  return map;
}

// ProposeInterventions handler
export async function proposeInterventionsHandler(
  request: MessageInitShape<typeof ProposeInterventionsRequestSchema>,
  gatewayUrl: string,
  deps?: DecisionSeamDeps,
): Promise<MessageInitShape<typeof ProposeInterventionsResponseSchema>> {
  const tenantId = request.tenantId ?? "";
  const conflictIds = request.conflictIds ?? [];
  const brandCard = request.brandCard;
  const idempotencyKey = request.idempotencyKey ?? "";

  const runAdjudicate = deps?.callAdjudicate ?? callAdjudicate;
  const runDraft = deps?.callDraft ?? callDraft;
  const runCritique = deps?.callCritique ?? callCritique;
  const kg = deps?.kg ?? getKgStore(gatewayUrl);

  const perceptionConflicts = readConflictsFromKg(
    kg,
    tenantId,
    conflictIds,
    deps?.conflictContexts,
  );
  const brandSummary = summarizeBrandCard(brandCard as BrandCard | undefined);

  const interventions: MessageInitShape<typeof ProposedInterventionSchema>[] = [];
  const candidateTypes: number[] = [
    ConflictType.MISSING,
    ConflictType.WRONG,
    ConflictType.STALE,
    ConflictType.AMBIGUOUS,
    ConflictType.COMPETITOR_DISTORTION,
  ].map((n) => Number(n));

  for (const conflictId of conflictIds) {
    const traceId = `${tenantId}-${conflictId}-${idempotencyKey}`;
    const conflictCtx = perceptionConflicts.get(conflictId);
    const targetSurface = inferSurfaceFromConflictId(conflictId, conflictCtx);
    const surfaceLabel = conflictCtx?.surface || surfaceShortName(targetSurface);
    const baseQuery = conflictCtx?.query?.trim()
      ? `${conflictCtx.query.trim()}${
          conflictCtx.aiClaim ? ` | Observed AI answer: ${conflictCtx.aiClaim.slice(0, 220)}` : ""
        }`
      : `Resolve ${conflictId} on ${surfaceLabel} using verified Brand Card facts`;

    // ---- STEP 1: Adjudicate (Gateway Seam 3) ----
    const brandTruthNodeId = `${tenantId}-brand-truth [${brandSummary.slice(0, 200)}]`;
    const surfaceAssertionId = conflictCtx
      ? `${conflictId} [${surfaceLabel} | query="${conflictCtx.query.slice(0, 100)}" | claim="${conflictCtx.aiClaim.slice(0, 140)}"]`
      : `${tenantId}-surface-assertion-${conflictId}`;

    const adjudicateResp = await runAdjudicate({
      tenantId,
      brandTruthNodeId,
      surfaceAssertionId,
      candidateTypes,
      idempotencyKey: `${traceId}-adjudicate`,
    });

    // Respect inferred type from conflict context if Adjudicate fell back or returned UNSPECIFIED
    const effectiveConflictType =
      adjudicateResp.meta?.status === SeamStatus.OK &&
      adjudicateResp.conflictType !== ConflictType.UNSPECIFIED
        ? adjudicateResp.conflictType
        : inferConflictTypeFromContext(conflictId, conflictCtx) ?? adjudicateResp.conflictType;

    // ---- STEP 2: Draft (Gateway Seam 2) ----
    const interventionType = mapConflictToInterventionType(effectiveConflictType);

    let draftResp = await runDraft({
      tenantId,
      brandCard: brandCard as BrandCard,
      interventionType,
      gapEntityIds: [`${conflictId}-gap-entity`],
      targetsConflictId: conflictId,
      targetSurface,
      targetQuery: baseQuery,
      idempotencyKey: `${traceId}-draft`,
    });

    let draftArtifact = extractDraftArtifact(draftResp);
    const adjudicateSummary = {
      conflictType: formatConflictTypeName(effectiveConflictType),
      severity: adjudicateResp.severity ?? 0.5,
      explainer: adjudicateResp.explainer ?? "",
      status: formatSeamStatusLabel(adjudicateResp.meta?.status),
      modelId: adjudicateResp.meta?.modelId ?? "fallback",
      family: Number(adjudicateResp.meta?.family ?? 0),
      grounded: Boolean(adjudicateResp.meta?.grounded),
      costTokens: Number(adjudicateResp.meta?.costTokens ?? 0),
    };

    const buildDraftSummary = () => ({
      artifactKind: draftArtifact.artifactKind,
      payload: draftArtifact.payload,
      schemaValidated: Boolean(draftResp.schemaValidated),
      status: formatSeamStatusLabel(draftResp.meta?.status),
      modelId: draftResp.meta?.modelId ?? "fallback",
      family: Number(draftResp.meta?.family ?? 0),
      grounded: Boolean(draftResp.meta?.grounded),
      costTokens: Number(draftResp.meta?.costTokens ?? 0),
    });

    // Skip Critique if Draft fell back or failed deterministic shape checks (saves Critic quota)
    if (draftResp.meta?.status === SeamStatus.FALLBACK || !draftArtifact.valid) {
      const reason = `Draft failed closed (status=${formatSeamStatusLabel(draftResp.meta?.status)}, valid=${String(draftArtifact.valid)})`;
      console.warn(`[${traceId}] Skipping Critique for conflict ${conflictId}: ${reason}`);
      appendDecisionAudit(tenantId, {
        traceId: idempotencyKey || traceId,
        tenantId,
        conflictId,
        surface: surfaceLabel,
        query: conflictCtx?.query || baseQuery,
        decidedAt: new Date().toISOString(),
        outcome: "FALLBACK",
        replanned: false,
        verifierPassed: false,
        verifierReason: reason,
        adjudicate: adjudicateSummary,
        draft: buildDraftSummary(),
      });
      continue;
    }

    // ---- STEP 3: Critique (Gateway Seam 6 — Cross-Family) ----
    const draftFamily = draftResp.meta?.family as ModelFamily | undefined;
    const adjudicateFamily = adjudicateResp.meta?.family as ModelFamily | undefined;
    const plannerFamily =
      draftFamily && Number(draftFamily) !== Number(ModelFamily.UNSPECIFIED)
        ? draftFamily
        : adjudicateFamily && Number(adjudicateFamily) !== Number(ModelFamily.UNSPECIFIED)
          ? adjudicateFamily
          : ModelFamily.ANTHROPIC;

    const buildInterventionForCritique = (params: typeof draftResp.params) =>
      params
        ? create(InterventionSchema, {
            id: `${tenantId}-intervention-${conflictId}`,
            tenantId,
            interventionType,
            targetEntityId: `${conflictId}-gap-entity`,
            targetSurface,
            targetQuery: baseQuery,
            params,
            predictedUplift: undefined,
            idempotencyKey: `${traceId}-intervention`,
            blastRadius: 0,
            status: 0,
            verdict: "",
            targetsConflictId: conflictId,
          })
        : undefined;

    let critiqueResp = await runCritique({
      tenantId,
      intervention: buildInterventionForCritique(draftResp.params),
      plannerFamily,
      idempotencyKey: `${traceId}-critique`,
    });

    // Bounded 1-shot replan on DEMAND_REPLAN (no LLM tiebreaker)
    let replanned = false;
    if (critiqueResp.verdict === CriticVerdict.DEMAND_REPLAN) {
      replanned = true;
      const objectionHints = critiqueResp.objections
        .map((o) => o.symptom)
        .filter((s) => Boolean(s))
        .join("; ");
      const revisedQuery = objectionHints
        ? `${baseQuery} [addressing objections: ${objectionHints}]`
        : `${baseQuery} [replan-1]`;

      draftResp = await runDraft({
        tenantId,
        brandCard: brandCard as BrandCard,
        interventionType,
        gapEntityIds: [`${conflictId}-gap-entity`],
        targetsConflictId: conflictId,
        targetSurface,
        targetQuery: revisedQuery,
        idempotencyKey: `${traceId}-draft-replan-1`,
      });
      draftArtifact = extractDraftArtifact(draftResp);

      if (draftResp.meta?.status !== SeamStatus.FALLBACK && draftArtifact.valid) {
        critiqueResp = await runCritique({
          tenantId,
          intervention: buildInterventionForCritique(draftResp.params),
          plannerFamily,
          idempotencyKey: `${traceId}-critique-replan-1`,
        });
      }
    }

    // ---- EVALUATE CRITIQUE VIA LIBS/VERIFIER (fail-closed, 11 §4 + CLAUDE.md §8) ----
    const verifierCheck = verifyCritiqueWithLibVerifier(critiqueResp, plannerFamily);
    const critiqueSummary = {
      verdict: formatCriticVerdictLabel(critiqueResp.verdict),
      plannerFamily: Number(plannerFamily),
      criticFamily: Number(critiqueResp.criticFamily),
      crossFamilyVerified: verifierCheck.crossFamilyVerified,
      summary: critiqueResp.summary ?? "",
      objections: (critiqueResp.objections ?? []).map((o) => ({
        perturbation: o.perturbation ?? "",
        estimatorImpact: o.estimatorImpact ?? "",
        symptom: o.symptom ?? "",
      })),
      status: formatSeamStatusLabel(critiqueResp.meta?.status),
      modelId: critiqueResp.meta?.modelId ?? "fallback",
      grounded: Boolean(critiqueResp.meta?.grounded),
      costTokens: Number(critiqueResp.meta?.costTokens ?? 0),
    };

    if (!verifierCheck.accepted || !draftArtifact.valid || !draftResp.params) {
      const outcome: DecisionAuditEntry["outcome"] =
        critiqueResp.meta?.status === SeamStatus.FALLBACK
          ? "FALLBACK"
          : replanned && critiqueResp.verdict === CriticVerdict.DEMAND_REPLAN
            ? "DEMAND_REPLAN_ESCALATED"
            : "VETOED";
      const reason =
        verifierCheck.reason ??
        (draftArtifact.valid ? "Critique rejected" : "Replan draft invalid");
      console.warn(
        `[${traceId}] Decision fail-closed (${outcome}) for conflict ${conflictId}: ${reason}`
      );
      appendDecisionAudit(tenantId, {
        traceId: idempotencyKey || traceId,
        tenantId,
        conflictId,
        surface: surfaceLabel,
        query: conflictCtx?.query || baseQuery,
        decidedAt: new Date().toISOString(),
        outcome,
        replanned,
        verifierPassed: false,
        verifierReason: reason,
        adjudicate: adjudicateSummary,
        draft: buildDraftSummary(),
        critique: critiqueSummary,
      });
      continue;
    }

    appendDecisionAudit(tenantId, {
      traceId: idempotencyKey || traceId,
      tenantId,
      conflictId,
      surface: surfaceLabel,
      query: conflictCtx?.query || baseQuery,
      decidedAt: new Date().toISOString(),
      outcome: "ACCEPTED",
      replanned,
      verifierPassed: true,
      adjudicate: adjudicateSummary,
      draft: buildDraftSummary(),
      critique: critiqueSummary,
    });

    const interventionId = `${tenantId}-${conflictId}-intervention`;
    interventions.push(
      create(ProposedInterventionSchema, {
        conflictId,
        adjudicate: adjudicateResp,
        params: draftResp.params,
        critique: critiqueResp,
        critiquePassed: true,
      })
    );

    // Persist accepted proposal to the bi-temporal KG with full candor fields
    const nowTs = timestampFromDate(new Date());
    const node = create(AssertedNodeSchema, {
      id: interventionId,
      tenantId,
      entityType: EntityType.INTERVENTION,
      validTime: create(TimeIntervalSchema, { start: nowTs }),
      txTime: create(TimeIntervalSchema, { start: nowTs }),
      provenance: create(ProvenanceRefSchema, {
        sourceType: ProvenanceSourceType.PROBE_SAMPLE,
        sourceId: conflictId,
        extractedBy: critiqueResp.meta?.modelId || "decision.planner",
        reverifiedBy: "verifier.reGroundCritique",
        signedAt: nowTs,
      }),
    });
    const appendRes = kg.append(node);
    if (appendRes.isErr()) {
      console.warn(`[${traceId}] KG append rejected:`, appendRes.error);
    }
  }

  if (tenantId && idempotencyKey) {
    decisionTraces.set(`${tenantId}:${idempotencyKey}`, interventions);
  }

  return {
    interventions,
    traceId: idempotencyKey,
  };
}

// GetDecisionTrace handler (tenant-scoped)
export async function getDecisionTraceHandler(
  request: MessageInitShape<typeof GetDecisionTraceRequestSchema>,
): Promise<MessageInitShape<typeof GetDecisionTraceResponseSchema>> {
  const tenantId = request.tenantId ?? "";
  const traceId = request.traceId ?? "";
  const trace = decisionTraces.get(`${tenantId}:${traceId}`) ?? [];
  return { interventions: trace };
}
