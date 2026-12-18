// router/index.ts — the Hono HTTP router for the GatewayService (24 §3, CLAUDE.md §5).
//
// The gateway is the ONLY model-touching surface (leaf-only pattern). It exposes
// the six seams as HTTP endpoints called by the control-plane via the generated
// gRPC client (pkg/contracts/proto/engenox/service/v1/gateway.proto). The web
// client NEVER calls these directly — the control-plane is the trusted edge.
//
// Auth: WorkOS JWT validated by the control-plane; tenant_id injected from
// validated session. The gateway NEVER trusts client-supplied tenant_id
// (watchdog cat-4 + CLAUDE.md §7/§8).
//
// OTel: every request opens a span; trace_id propagates to SeamMeta (11 §2e).

import { randomBytes } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  AbduceRequestSchema,
  AdjudicateRequestSchema,
  CritiqueRequestSchema,
  DraftRequestSchema,
  EmbedRequestSchema,
  ExtractRequestSchema,
  type SeamMeta,
  SeamStatus
} from "@engenox/contracts/service/v1/gateway";
import type { Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { LiteLLMClient } from "../client/litellm.js";
import type { TokenBudgetStore } from "../middleware/tokenBudget.js";
import { runAbduce } from "../seams/abduce.js";
import { AdjudicateDeps, runAdjudicate } from "../seams/adjudicate.js";
import { type CritiqueDeps, runCritique } from "../seams/critique.js";
import { runBrandProfileExtract } from "../seams/brandProfile.js";
import { runDraft } from "../seams/draft.js";
import { runEmbed } from "../seams/embed.js";
import { cosineSimilarity, type EmbeddingVectorStore } from "../seams/vectorStore.js";
import { type ExtractDeps, runExtract } from "../seams/extract.js";
import { type GatewayTracer, parseTraceparent } from "../telemetry/tracer.js";

export interface GatewayEnv {
  llm: LiteLLMClient;
  budget: TokenBudgetStore;
  predicateWhitelist: string[];
  vectorStore?: EmbeddingVectorStore | undefined;
  tracer?: GatewayTracer | undefined;
}

const app = new Hono<{
  Variables: { traceId: string; parentSpanId?: string | undefined; trustedTenantId: string };
}>();

// Middleware: extract trace_id & W3C traceparent for OTel + Langfuse propagation
app.use("*", async (c, next) => {
  const tp = parseTraceparent(c.req.header("traceparent"));
  const traceId = c.req.header("x-trace-id")?.trim() || tp.traceId || crypto.randomUUID();
  c.set("traceId", traceId);
  if (tp.parentSpanId) {
    c.set("parentSpanId", tp.parentSpanId);
  }
  await next();
});

// Enforce trusted x-tenant-id header on all /v1/* routes
app.use("/v1/*", async (c, next) => {
  const headerTenantId = c.req.header("x-tenant-id")?.trim() ?? "";
  if (!headerTenantId) {
    return c.json({ error: "missing trusted x-tenant-id header" }, 401);
  }
  c.set("trustedTenantId", headerTenantId);
  await next();
});

// Zod schemas for input validation (match the protobuf messages)
const ExtractRequestZod = z.object({
  tenantId: z.string().uuid(),
  answer: z.object({}).passthrough(), // AnswerEvent - validated downstream
  knownEntityIds: z.array(z.string()).default([]),
  idempotencyKey: z.string().min(1)
});

const DraftRequestZod = z.object({
  tenantId: z.string().uuid(),
  brandCard: z.object({}).passthrough(),
  interventionType: z.number().int(),
  gapEntityIds: z.array(z.string()).default([]),
  targetsConflictId: z.string().min(1),
  targetSurface: z.number().int(),
  targetQuery: z.string().min(1),
  idempotencyKey: z.string().min(1)
});

const AdjudicateRequestZod = z.object({
  tenantId: z.string().uuid(),
  brandTruthNodeId: z.string().min(1),
  surfaceAssertionId: z.string().min(1),
  candidateTypes: z.array(z.number().int()).min(1),
  idempotencyKey: z.string().min(1)
});

const EmbedRequestZod = z.object({
  tenantId: z.string().uuid(),
  texts: z.array(z.string()).min(1),
  idempotencyKey: z.string().min(1)
});

const AbduceRequestZod = z.object({
  tenantId: z.string().uuid(),
  conflictIds: z.array(z.string()).min(1),
  idempotencyKey: z.string().min(1)
});

const CritiqueRequestZod = z.object({
  tenantId: z.string().uuid(),
  intervention: z.object({}).passthrough(),
  plannerFamily: z.number().int().min(1).max(3),
  idempotencyKey: z.string().min(1)
});

const SimilarityRequestZod = z.object({
  queryText: z.string().min(1),
  compareText: z.string().optional(),
  topK: z.number().int().min(1).max(20).default(5)
});

const BrandProfileRequestZod = z.object({
  url: z.string().url(),
  pages: z
    .array(
      z.object({
        url: z.string().min(1),
        title: z.string().optional(),
        metaDescription: z.string().optional(),
        h1s: z.array(z.string()).optional(),
        textSnippet: z.string().optional(),
        jsonLdSummary: z.string().optional()
      })
    )
    .min(1)
    .max(10),
  llmsTxt: z
    .object({
      title: z.string().optional(),
      summary: z.string().optional()
    })
    .optional(),
  deterministicProfile: z.record(z.string(), z.unknown()).optional()
});

async function respondWithSeam<T extends { meta?: SeamMeta | undefined }>(
  c: Context,
  env: GatewayEnv,
  tenantId: string,
  response: T
) {
  c.header("x-trace-id", response.meta?.traceId ?? "");
  const jsonSafe = JSON.parse(
    JSON.stringify(response, (_key, val) => (typeof val === "bigint" ? val.toString() : val))
  ) as Record<string, unknown>;
  if (response.meta?.status === SeamStatus.FALLBACK) {
    const status = await env.budget.getStatus(tenantId);
    if (status && !status.allowed) {
      const retryAfterSeconds = Math.max(60, Math.ceil((status.resetAt.getTime() - Date.now()) / 1000));
      c.header("Retry-After", String(retryAfterSeconds));
      return c.json(
        {
          error: "PlanNotGuess",
          message: "Tenant token budget exhausted; upgrade plan or wait for reset.",
          fallback: jsonSafe,
        },
        429
      );
    }
  }
  return c.json(jsonSafe);
}

function recordSeamMetaTrace(params: {
  tracer?: GatewayTracer | undefined;
  seam: string;
  tenantId: string;
  traceId: string;
  parentSpanId?: string | undefined;
  startedMs: number;
  meta?: SeamMeta | undefined;
  constraintApplied: boolean;
  error?: string | undefined;
}) {
  if (!params.tracer) return;
  const endedMs = Date.now();
  const statusStr: "OK" | "FALLBACK" | "REJECTED" =
    params.meta?.status === SeamStatus.OK
      ? "OK"
      : params.meta?.status === SeamStatus.REJECTED
        ? "REJECTED"
        : "FALLBACK";
  const modelId = params.meta?.modelId || "unknown";
  const provider = modelId.includes("/") ? (modelId.split("/")[0] ?? "litellm") : "litellm";
  params.tracer.record({
    traceId: params.meta?.traceId || params.traceId,
    spanId: randomBytes(8).toString("hex"),
    ...(params.parentSpanId ? { parentSpanId: params.parentSpanId } : {}),
    tenantId: params.tenantId,
    seam: params.seam,
    modelId,
    provider,
    family: params.meta?.family ?? 0,
    promptVersion: params.meta?.promptVersion || `${params.seam}.v1`,
    status: statusStr,
    grounded: Boolean(params.meta?.grounded),
    costTokens: params.meta?.costTokens ?? 0,
    latencyMs: Math.max(0, endedMs - params.startedMs),
    constraintApplied: params.constraintApplied,
    startedAt: new Date(params.startedMs).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    ...(params.error ? { error: params.error } : {})
  });
}

// Seam 1: Extract
app.post("/v1/extract", zValidator("json", ExtractRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;
  const startedMs = Date.now();

  const request = create(ExtractRequestSchema, {
    tenantId: trustedTenantId,
    answer: req.answer,
    knownEntityIds: req.knownEntityIds,
    idempotencyKey: req.idempotencyKey
  });

  const deps: ExtractDeps = {
    llm: env.llm,
    budget: env.budget,
    predicateWhitelist: env.predicateWhitelist
  };

  const response = await runExtract(request, deps);
  const traceErr =
    response.meta?.status !== SeamStatus.OK
      ? env.llm.consumeTraceError?.(response.meta?.traceId || req.idempotencyKey)
      : undefined;
  recordSeamMetaTrace({
    tracer: env.tracer,
    seam: "extract",
    tenantId: trustedTenantId,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId"),
    startedMs,
    meta: response.meta,
    constraintApplied: true,
    ...(traceErr ? { error: traceErr } : {})
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Seam 2: Draft
app.post("/v1/draft", zValidator("json", DraftRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;
  const startedMs = Date.now();

  const request = create(DraftRequestSchema, {
    tenantId: trustedTenantId,
    brandCard: req.brandCard,
    interventionType: req.interventionType,
    gapEntityIds: req.gapEntityIds,
    targetsConflictId: req.targetsConflictId,
    targetSurface: req.targetSurface,
    targetQuery: req.targetQuery,
    idempotencyKey: req.idempotencyKey
  });

  const response = await runDraft(request, {
    llm: env.llm,
    budget: env.budget
  });
  const traceErr =
    response.meta?.status !== SeamStatus.OK
      ? env.llm.consumeTraceError?.(response.meta?.traceId || req.idempotencyKey)
      : undefined;
  recordSeamMetaTrace({
    tracer: env.tracer,
    seam: "draft",
    tenantId: trustedTenantId,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId"),
    startedMs,
    meta: response.meta,
    constraintApplied: true,
    ...(traceErr ? { error: traceErr } : {})
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Seam 3: Adjudicate
app.post("/v1/adjudicate", zValidator("json", AdjudicateRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;
  const startedMs = Date.now();

  const request = create(AdjudicateRequestSchema, {
    tenantId: trustedTenantId,
    brandTruthNodeId: req.brandTruthNodeId,
    surfaceAssertionId: req.surfaceAssertionId,
    candidateTypes: req.candidateTypes,
    idempotencyKey: req.idempotencyKey
  });

  const response = await runAdjudicate(
    { llm: env.llm, budget: env.budget },
    request
  );
  const traceErr =
    response.meta?.status !== SeamStatus.OK
      ? env.llm.consumeTraceError?.(response.meta?.traceId || req.idempotencyKey)
      : undefined;
  recordSeamMetaTrace({
    tracer: env.tracer,
    seam: "adjudicate",
    tenantId: trustedTenantId,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId"),
    startedMs,
    meta: response.meta,
    constraintApplied: true,
    ...(traceErr ? { error: traceErr } : {})
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Seam 4: Embed (real embeddings + tenant vector store + fallback)
app.post("/v1/embed", zValidator("json", EmbedRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;

  const request = create(EmbedRequestSchema, {
    tenantId: trustedTenantId,
    texts: req.texts,
    idempotencyKey: req.idempotencyKey
  });

  const response = await runEmbed(request, {
    llm: env.llm,
    budget: env.budget,
    vectorStore: env.vectorStore,
    tracer: env.tracer,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId")
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Semantic similarity & tenant vector search (Seam 4 read/compare)
app.post("/v1/embed/similarity", zValidator("json", SimilarityRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  const env = c.env as GatewayEnv;
  const traceId = c.get("traceId");

  if (!env.llm || typeof env.llm.embed !== "function") {
    return c.json({ error: "Embeddings client unavailable", status: "FALLBACK", matches: [] }, 503);
  }

  const textsToEmbed = req.compareText ? [req.queryText, req.compareText] : [req.queryText];
  const res = await env.llm.embed(textsToEmbed, traceId);
  if (res.isErr()) {
    return c.json({ error: res.error.message, status: "FALLBACK", matches: [] }, 503);
  }

  const queryVec = res.value.vectors[0] ?? [];
  const matches = env.vectorStore
    ? env.vectorStore.search(trustedTenantId, queryVec, req.topK)
    : [];

  let pairwiseScore: number | null = null;
  if (req.compareText && res.value.vectors[1]) {
    pairwiseScore = Number(cosineSimilarity(queryVec, res.value.vectors[1]).toFixed(6));
  }

  return c.json({
    status: "OK",
    modelId: res.value.modelId,
    dimensions: res.value.dimensions,
    pairwiseSimilarity: pairwiseScore,
    matches
  });
});

// Seam 5: Abduce (falsifiable hypotheses anchored to existing conflictIds)
app.post("/v1/abduce", zValidator("json", AbduceRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;

  const request = create(AbduceRequestSchema, {
    tenantId: trustedTenantId,
    conflictIds: req.conflictIds,
    idempotencyKey: req.idempotencyKey
  });

  const response = await runAbduce(request, {
    llm: env.llm,
    budget: env.budget,
    tracer: env.tracer,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId")
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Seam 6: Critique
app.post("/v1/critique", zValidator("json", CritiqueRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  if (req.tenantId !== trustedTenantId) {
    return c.json({ error: "tenant_id mismatch between x-tenant-id header and request body" }, 403);
  }
  const env = c.env as GatewayEnv;
  const startedMs = Date.now();

  const request = create(CritiqueRequestSchema, {
    tenantId: trustedTenantId,
    intervention: req.intervention,
    plannerFamily: req.plannerFamily,
    idempotencyKey: req.idempotencyKey
  });

  const deps: CritiqueDeps = {
    llm: env.llm,
    budget: env.budget,
    plannerFamily: req.plannerFamily
  };

  const response = await runCritique(deps, request);
  const traceErr =
    response.meta?.status !== SeamStatus.OK
      ? env.llm.consumeTraceError?.(response.meta?.traceId || req.idempotencyKey)
      : undefined;
  recordSeamMetaTrace({
    tracer: env.tracer,
    seam: "critique",
    tenantId: trustedTenantId,
    traceId: c.get("traceId"),
    parentSpanId: c.get("parentSpanId"),
    startedMs,
    meta: response.meta,
    constraintApplied: true,
    ...(traceErr ? { error: traceErr } : {})
  });
  return respondWithSeam(c, env, trustedTenantId, response);
});

// Tenant-scoped Gateway seam trace inspection (OTel + Langfuse spans)
app.get("/v1/traces", (c) => {
  const trustedTenantId = c.get("trustedTenantId");
  const env = c.env as GatewayEnv;
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
  return c.json({
    tenantId: trustedTenantId,
    tracing: env.tracer?.getStatus() ?? { langfuseEnabled: false, otlpEnabled: false, bufferedSpans: 0 },
    spans: env.tracer?.listForTenant(trustedTenantId, limit) ?? []
  });
});

// Grounded Brand Card extraction for website crawl auto-fill (evidence-verified)
app.post("/v1/brand-profile", zValidator("json", BrandProfileRequestZod), async (c) => {
  const req = c.req.valid("json");
  const trustedTenantId = c.get("trustedTenantId");
  const env = c.env as GatewayEnv;

  const result = await runBrandProfileExtract(
    {
      tenantId: trustedTenantId,
      url: req.url,
      pages: req.pages.map((p) => ({
        url: p.url,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.metaDescription !== undefined ? { metaDescription: p.metaDescription } : {}),
        ...(p.h1s !== undefined ? { h1s: p.h1s } : {}),
        ...(p.textSnippet !== undefined ? { textSnippet: p.textSnippet } : {}),
        ...(p.jsonLdSummary !== undefined ? { jsonLdSummary: p.jsonLdSummary } : {})
      })),
      ...(req.llmsTxt
        ? {
            llmsTxt: {
              ...(req.llmsTxt.title !== undefined ? { title: req.llmsTxt.title } : {}),
              ...(req.llmsTxt.summary !== undefined ? { summary: req.llmsTxt.summary } : {})
            }
          }
        : {}),
      ...(req.deterministicProfile ? { deterministicProfile: req.deterministicProfile } : {})
    },
    { llm: env.llm, budget: env.budget }
  );

  return c.json(result);
});

// Health check (no auth, used by infra)
app.get("/health", (c) => {
  const gatewayEnv = c.env as GatewayEnv | undefined;
  const routing =
    typeof gatewayEnv?.llm?.getRoutingSummary === "function"
      ? gatewayEnv.llm.getRoutingSummary()
      : undefined;
  const tracing =
    typeof gatewayEnv?.tracer?.getStatus === "function"
      ? gatewayEnv.tracer.getStatus()
      : undefined;
  return c.json({
    status: "ok",
    service: "gateway",
    ...(routing ? { routing } : {}),
    ...(tracing ? { tracing } : {})
  });
});

// Readiness check (no auth, used by infra)
app.get("/ready", (c) => c.json({ status: "ready", service: "gateway" }));

export type AppType = typeof app;
export { app };