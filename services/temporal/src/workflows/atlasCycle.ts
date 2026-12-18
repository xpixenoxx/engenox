// workflows/atlasCycle.ts — the AtlasCycle Temporal workflow (ADR-0007 M3-thin).
//
// The closed-loop orchestration: Perception → Decision → Action → Measurement.
// Temporal owns the loop state — NO workflow state in Redis, setTimeout, or agent frameworks.
// The workflow is the single source of truth for the AtlasCycle execution.
//
// Tenant isolation: workflowId = tenantId + cycleId (Temporal deduplication key).
// Trace propagation: traceId = workflow runId → SeamMeta.trace_id (11 §2e).
//
// The workflow carries NO tenant data in its own state — every activity call
// receives tenantId explicitly (RLS-by-activity, 13 §2 + CLAUDE.md §8).
//
// Cites: 11 §2 (control-plane responsibilities) + 00 §2 inv 3 (Temporal owns loop)
//        + ADR-0007 (thin column: typed plan DAG, one real activity per phase).

import { create, toJson } from "@bufbuild/protobuf";
import type { JsonObject } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { type BrandCard, BrandCardSchema, BuyerQuery, BuyerQuerySchema, type Competitor, CompetitorSchema, type Organization, OrganizationSchema, PostalAddressSchema, Product, ProductSchema } from "@engenox/contracts/entity/v1/brand";
import { InterventionParamsSchema } from "@engenox/contracts/entity/v1/intervention";
import { QueryIntent, Surface } from "@engenox/contracts/entity/v1/surface";
import { ProposeInterventionRequestSchema } from "@engenox/contracts/service/v1/action";
import {
  CancelAtlasCycleRequest,
  CancelAtlasCycleResponse,
  GetAtlasCycleStatusRequest,
  GetAtlasCycleStatusResponse,
  type StartAtlasCycleRequest,
  StartAtlasCycleResponse,
} from "@engenox/contracts/service/v1/controlplane";
import { StartAtlasCycleResponseSchema } from "@engenox/contracts/service/v1/controlplane";
import * as wf from "@temporalio/workflow";
import { interventionSaga } from "./interventionSaga.js";

// M3-thin: Use type-only imports for activities to prevent webpack bundling.
// Activity implementations run in the worker process, not in the workflow bundle.
import type * as activities from "../activities/atlasCycleActivities.js";

const {
  runPerceptionPhase: _runPerceptionPhase,
  runDecisionPhase: _runDecisionPhase,
  runActionPhase: _runActionPhase,
  runMeasurementPhase: _runMeasurementPhase,
  runMeasurementPipeline: _runMeasurementPipeline,
  triggerRegretRollback: _triggerRegretRollback,
} = wf.proxyActivities<typeof activities>({
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 2 },
});

type Phase =
  | "PERCEPTION_RUNNING"
  | "DECISION_RUNNING"
  | "ACTION_RUNNING"
  | "MEASUREMENT_RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

interface AtlasCycleState {
  phase: Phase;
  currentActivity: string;
  completedSurfaces: string[];
  traceId: string;
  errorMessage: string | null;
  startedAt: string;
  updatedAt: string;
}

// Define query and signal
const getStatusQuery = wf.defineQuery<AtlasCycleState>("getStatus");
const cancelSignal = wf.defineSignal<[string]>("cancel");

/**
 * Create a minimal BrandCard for M3-thin from the optional override.
 * Uses proto3 defaults (empty strings) for unknown fields - preserving honest
 * unknowns per the candor floor (CLAUDE.md §12). M4-thicken will fetch the
 * real BrandCard from the KG.
 */
function createMinimalBrandCard(tenantId: string, override?: JsonObject): BrandCard {
  const legalName = String(override?.name ?? "").trim();
  const primaryUrl = String(override?.website ?? override?.domain ?? "").trim();
  const foundedDate = String(override?.founded ?? "").trim();
  const category = String(override?.industry ?? "").trim();
  const description = String(override?.description ?? "").trim();
  const hqRaw = String(override?.hq ?? "").trim();
  const founders = Array.isArray(override?.founders)
    ? (override.founders as unknown[]).map((f) => String(f).trim()).filter(Boolean)
    : [];

  const org = create(OrganizationSchema, {
    id: `${tenantId}-org`,
    tenantId,
    legalName,
    alternateNames: [],
    parentOrgId: "", // empty = no parent (root), not self-reference
    category,
    foundedDate,
    voice: description,
    primaryUrl,
    hq: create(PostalAddressSchema, {
      street: "",
      locality: hqRaw,
      region: "",
      postalCode: "",
      country: "",
    }),
    differentiators: [],
    founders,
  });

  const productName = String(override?.productName ?? "").trim();
  const product = create(ProductSchema, {
    id: `${tenantId}-product-1`,
    tenantId,
    name: productName,
    sku: "",
    parentOrgId: `${tenantId}-org`,
    category,
    icp: "",
    features: [],
    docsUrl: "",
    changelogUrl: "",
  });

  const rawQueries = Array.isArray(override?.buyerQueries)
    ? (override.buyerQueries as unknown[]).map((q) => String(q).trim()).filter(Boolean)
    : [];
  const sampleQuery = String(override?.sampleQuery ?? "").trim();
  const queryTexts =
    rawQueries.length > 0
      ? rawQueries.slice(0, 5)
      : sampleQuery
        ? [sampleQuery]
        : legalName
          ? [`What does ${legalName} do and what are its core products and capabilities?`]
          : [];

  const buyerQueries: BuyerQuery[] = queryTexts.map((qt, idx) => {
    const isCommercial = /best|compare|\bvs\b|alternative|top/i.test(qt);
    return create(BuyerQuerySchema, {
      id: `${tenantId}-query-${idx + 1}`,
      tenantId,
      queryText: qt,
      intent: isCommercial ? QueryIntent.COMMERCIAL : QueryIntent.INFORMATIONAL,
      targetEntityId: productName ? `${tenantId}-product-1` : `${tenantId}-org`,
      targetSurface: [Surface.CHATGPT, Surface.PERPLEXITY, Surface.GEMINI],
    });
  });

  const rawCompetitors = Array.isArray(override?.competitors)
    ? (override.competitors as Array<Record<string, unknown>>)
    : [];
  const competitors: Competitor[] = rawCompetitors
    .map((c, idx) => {
      const cname = String(c?.name ?? "").trim();
      const curl = String(c?.website ?? c?.primaryUrl ?? "").trim();
      if (!cname) return null;
      return create(CompetitorSchema, {
        id: `${tenantId}-comp-${idx + 1}`,
        tenantId,
        name: cname,
        primaryUrl: curl,
        resolvedEntityId: "",
      });
    })
    .filter((c): c is Competitor => c !== null);

  return create(BrandCardSchema, {
    id: `${tenantId}-brand-card`,
    tenantId,
    organization: org,
    products: productName ? [product] : [],
    buyerQueries,
    competitors,
    updatedAt: timestampFromDate(new Date()),
  });
}

export async function atlasCycle(request: StartAtlasCycleRequest): Promise<ReturnType<typeof create<typeof StartAtlasCycleResponseSchema>>> {
  const { tenantId, idempotencyKey, surfaceIds, brandCardOverride } = request;

  const state: AtlasCycleState = {
    phase: "PERCEPTION_RUNNING",
    currentActivity: "runPerceptionPhase",
    completedSurfaces: [],
    traceId: "",
    errorMessage: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  wf.setHandler(getStatusQuery, () => state);
  wf.setHandler(cancelSignal, (reason: string) => {
    state.phase = "CANCELLED";
    state.errorMessage = reason;
    state.updatedAt = new Date().toISOString();
  });

  const traceId = `${tenantId}-${idempotencyKey}`;
  state.traceId = traceId;

  try {
    // ====================================================================
    // PHASE 1: Perception — probe surfaces, extract assertions, find conflicts
    // ====================================================================
    state.currentActivity = "runPerceptionPhase";
    state.updatedAt = new Date().toISOString();

    const targetSurfaces = surfaceIds.length > 0 ? surfaceIds : ["CHATGPT", "PERPLEXITY", "GEMINI"];
    const overrideRecord = (brandCardOverride ?? undefined) as Record<string, unknown> | undefined;

    const perceptionResult = await _runPerceptionPhase({
      tenantId,
      surfaceIds: targetSurfaces,
      idempotencyKey: `${traceId}-perception`,
      ...(overrideRecord ? { brandCardOverride: overrideRecord } : {}),
    });

    state.completedSurfaces =
      perceptionResult.completedSurfaces && perceptionResult.completedSurfaces.length > 0
        ? perceptionResult.completedSurfaces
        : targetSurfaces;
    state.traceId = perceptionResult.traceId;
    state.phase = "DECISION_RUNNING";
    state.currentActivity = "runDecisionPhase";
    state.updatedAt = new Date().toISOString();

    // ====================================================================
    // PHASE 2: Decision — Adjudicate → Draft → Critique per conflict
    // ====================================================================
    const brandCardProto = createMinimalBrandCard(tenantId, brandCardOverride);
    // Convert protobuf message to plain JSON for Temporal payload serialization
    // Cast to any: Temporal serializes this through its payload converter; the activity
    // reconstructs the protobuf via fromJson() on the other side.
    const brandCard = toJson(BrandCardSchema, brandCardProto) as unknown as BrandCard;

    const decisionResult = await _runDecisionPhase({
      tenantId,
      conflictIds: perceptionResult.conflictIds,
      brandCard,
      idempotencyKey: `${traceId}-decision`,
      ...(perceptionResult.conflicts ? { conflicts: perceptionResult.conflicts } : {}),
      ...(overrideRecord ? { brandCardOverride: overrideRecord } : {}),
    });

    state.phase = "ACTION_RUNNING";
    state.currentActivity = "runActionPhase";
    state.updatedAt = new Date().toISOString();

    // ====================================================================
    // PHASE 3: Action — InterventionSaga (allow-list + diff-review + Cedar + dial + PR)
    // ====================================================================
    const targetGithubRepo =
      typeof overrideRecord?.githubRepo === "string" ? overrideRecord.githubRepo.trim() : "";

    const sagaProposalIds: string[] = [];
    if (decisionResult.interventions && decisionResult.interventions.length > 0) {
      for (const item of decisionResult.interventions) {
        const params =
          item.artifactKind === "schemaJsonLd"
            ? create(InterventionParamsSchema, {
                params: { case: "schemaJsonLd", value: item.payload },
              })
            : create(InterventionParamsSchema, {
                params: { case: "contentBrief", value: item.payload },
              });
        const sagaResp = await wf.executeChild(interventionSaga, {
          workflowId: `${traceId}-saga-${item.conflictId}`,
          args: [
            create(ProposeInterventionRequestSchema, {
              tenantId,
              conflictId: item.conflictId,
              params,
              idempotencyKey: `${traceId}-action-${item.conflictId}`,
              githubRepo: targetGithubRepo,
              baseBranch: "main",
            }),
          ],
        });
        if (sagaResp.proposalId) {
          sagaProposalIds.push(sagaResp.proposalId);
        }
      }
    } else if (decisionResult.interventionIds.length > 0) {
      const actionResult = await _runActionPhase({
        tenantId,
        interventionIds: decisionResult.interventionIds,
        idempotencyKey: `${traceId}-action`,
        ...(targetGithubRepo ? { githubRepo: targetGithubRepo } : {}),
      });
      sagaProposalIds.push(...actionResult.proposalIds);
    }

    state.phase = "MEASUREMENT_RUNNING";
    state.currentActivity = "runMeasurementPhase";
    state.updatedAt = new Date().toISOString();

    // ====================================================================
    // PHASE 4: Measurement — start measurement windows & causal pipeline
    // ====================================================================
    const measResult = await _runMeasurementPhase({
      tenantId,
      proposalIds: sagaProposalIds,
      idempotencyKey: `${traceId}-measurement`,
      surfaceIds: state.completedSurfaces,
      ...(typeof perceptionResult.baselineCitationRate === "number"
        ? { baselineCitationRate: perceptionResult.baselineCitationRate }
        : {}),
    });

    const pipelineOverride = overrideRecord?.measurementPipelineInput as
      | Omit<activities.RunMeasurementPipelineInput, "tenantId" | "interventionId" | "idempotencyKey">
      | undefined;
    const targetInterventionId = sagaProposalIds[0] ?? measResult.outcomeIds[0];
    if (pipelineOverride && targetInterventionId) {
      const pipelineOut = await _runMeasurementPipeline({
        tenantId,
        interventionId: targetInterventionId,
        idempotencyKey: `${traceId}-pipeline`,
        ...pipelineOverride,
      });
      const alreadyExecuted = Boolean(
        pipelineOut.regretRollback &&
          (pipelineOut.regretRollback as { executed?: boolean }).executed
      );
      if (pipelineOut.regretDetected && !alreadyExecuted && sagaProposalIds[0]) {
        await _triggerRegretRollback({
          tenantId,
          proposalId: sagaProposalIds[0],
          reason:
            pipelineOut.regretReason ??
            "Confirmed realized regret in AtlasCycle causal measurement",
          idempotencyKey: `${traceId}-regret-rollback-${sagaProposalIds[0]}`,
        });
      }
    }

    // ====================================================================
    // COMPLETED
    // ====================================================================
    state.phase = "COMPLETED";
    state.currentActivity = "";
    state.updatedAt = new Date().toISOString();

    return create(StartAtlasCycleResponseSchema, {
      workflowId: traceId,
      runId: traceId,
    });
  } catch (error) {
    state.phase = "FAILED";
    state.errorMessage = error instanceof Error ? error.message : "Unknown error";
    state.updatedAt = new Date().toISOString();
    throw error;
  }
}