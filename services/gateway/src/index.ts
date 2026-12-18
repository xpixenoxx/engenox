// index.ts — the gateway service entry point (CLAUDE.md §5: gateway is leaf-only).
//
// Server-to-server only: the control-plane calls these endpoints after validating
// the WorkOS JWT + injecting tenant_id from the session. The web client NEVER
// calls these directly (watchdog cat-4: client-supplied tenant_id).
//
// OTel: spans propagate trace_id → SeamMeta.trace_id (11 §2e).
// Budget: TokenBudgetStore enforces per-tenant limits (11 §2d).
// Constrained decoding: Extract seam uses grammar + post-hoc validation (ADR-0007 M2-thin).

import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type HandlerContext } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { type SeamMeta, SeamStatus } from "@engenox/contracts/service/v1/gateway";
import { GatewayService } from "@engenox/contracts/service/v1/gateway/connect";
import { getRequestListener } from "@hono/node-server";
import { LiteLLMClient } from "./client/litellm.js";
import { loadLocalEnvFile } from "./config/env.js";
import { DEFAULT_PREDICATES } from "./constraints/extract.js";
import { requireTrustedTenant } from "./middleware/tenantHeader.js";
import { TokenBudgetStore } from "./middleware/tokenBudget.js";
import { type GatewayEnv, app } from "./router/index.js";
import {
  EmbeddingVectorStore,
  runAbduce,
  runAdjudicate,
  runCritique,
  runDraft,
  runEmbed,
  runExtract
} from "./seams/index.js";
import { GatewayTracer, parseTraceparent } from "./telemetry/tracer.js";

// Auto-load `.env.local` before reading routing environment variables (never prints secrets)
const loadedEnvPath = loadLocalEnvFile();

const PORT = Number(process.env.PORT) || 8080;
const LITELLM_BASE_URL = process.env.LITELLM_BASE_URL?.trim() || "http://localhost:4000";

// Build the gateway environment
export const env: GatewayEnv = {
  llm: LiteLLMClient.fromEnv(process.env),
  budget: new TokenBudgetStore(
    100_000, // default Starter limit
    (tenantId: string): number => {
      const planLimits: Record<string, number> = {
        starter: 100_000,
        growth: 500_000,
        enterprise: 2_000_000
      };
      const plan = process.env[`TENANT_${tenantId.toUpperCase()}_PLAN`] ?? "starter";
      return (planLimits[plan] ?? planLimits.starter) as number;
    }
  ),
  predicateWhitelist: [...DEFAULT_PREDICATES], // M2-thin: base predicates; thickening: per-tenant SHACL
  vectorStore: new EmbeddingVectorStore(),
  tracer: GatewayTracer.fromEnv(process.env)
};

function recordConnectTrace(
  tracer: GatewayTracer | undefined,
  header: Headers,
  seam: string,
  tenantId: string,
  startedMs: number,
  meta: SeamMeta | undefined,
  constraintApplied: boolean,
  error?: string
): void {
  if (!tracer) return;
  const tp = parseTraceparent(header.get("traceparent") ?? undefined);
  const traceId = meta?.traceId || header.get("x-trace-id")?.trim() || tp.traceId || randomUUID();
  const endedMs = Date.now();
  const modelId = meta?.modelId || "unknown";
  const provider = modelId.includes("/") ? (modelId.split("/")[0] ?? "litellm") : "litellm";
  const statusStr: "OK" | "FALLBACK" | "REJECTED" =
    meta?.status === SeamStatus.OK
      ? "OK"
      : meta?.status === SeamStatus.REJECTED
        ? "REJECTED"
        : "FALLBACK";
  tracer.record({
    traceId,
    spanId: randomBytes(8).toString("hex"),
    ...(tp.parentSpanId ? { parentSpanId: tp.parentSpanId } : {}),
    tenantId,
    seam,
    modelId,
    provider,
    family: meta?.family ?? 0,
    promptVersion: meta?.promptVersion || `${seam}.v1`,
    status: statusStr,
    grounded: Boolean(meta?.grounded),
    costTokens: meta?.costTokens ?? 0,
    latencyMs: Math.max(0, endedMs - startedMs),
    constraintApplied,
    startedAt: new Date(startedMs).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    ...(error ? { error } : {})
  });
}

export function createGatewayServer(customEnv: GatewayEnv = env): Server {
  type ConnectServiceArg = Parameters<Parameters<typeof connectNodeAdapter>[0]["routes"]> extends (
    router: infer R,
  ) => unknown
    ? R extends { service(service: infer S, impl: unknown): unknown }
      ? S
      : never
    : never;

  const connectHandler = connectNodeAdapter({
    routes: (r) =>
      r.service(GatewayService as unknown as ConnectServiceArg, {
        extract: async (
          req: Parameters<typeof runExtract>[0],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const startedMs = Date.now();
          const res = await runExtract({ ...req, tenantId }, {
            llm: customEnv.llm,
            budget: customEnv.budget,
            predicateWhitelist: customEnv.predicateWhitelist
          });
          const traceErr =
            res.meta?.status !== SeamStatus.OK
              ? customEnv.llm.consumeTraceError?.(res.meta?.traceId || req.idempotencyKey)
              : undefined;
          recordConnectTrace(customEnv.tracer, context.requestHeader, "extract", tenantId, startedMs, res.meta, true, traceErr);
          return res;
        },
        draft: async (
          req: Parameters<typeof runDraft>[0],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const startedMs = Date.now();
          const res = await runDraft({ ...req, tenantId }, {
            llm: customEnv.llm,
            budget: customEnv.budget
          });
          const traceErr =
            res.meta?.status !== SeamStatus.OK
              ? customEnv.llm.consumeTraceError?.(res.meta?.traceId || req.idempotencyKey)
              : undefined;
          recordConnectTrace(customEnv.tracer, context.requestHeader, "draft", tenantId, startedMs, res.meta, true, traceErr);
          return res;
        },
        adjudicate: async (
          req: Parameters<typeof runAdjudicate>[1],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const startedMs = Date.now();
          const res = await runAdjudicate(
            {
              llm: customEnv.llm,
              budget: customEnv.budget
            },
            { ...req, tenantId }
          );
          const traceErr =
            res.meta?.status !== SeamStatus.OK
              ? customEnv.llm.consumeTraceError?.(res.meta?.traceId || req.idempotencyKey)
              : undefined;
          recordConnectTrace(customEnv.tracer, context.requestHeader, "adjudicate", tenantId, startedMs, res.meta, true, traceErr);
          return res;
        },
        embed: (
          req: Parameters<typeof runEmbed>[0],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const tp = parseTraceparent(context.requestHeader.get("traceparent") ?? undefined);
          return runEmbed({ ...req, tenantId }, {
            llm: customEnv.llm,
            budget: customEnv.budget,
            vectorStore: customEnv.vectorStore,
            tracer: customEnv.tracer,
            traceId: context.requestHeader.get("x-trace-id")?.trim() || tp.traceId,
            parentSpanId: tp.parentSpanId
          });
        },
        abduce: (
          req: Parameters<typeof runAbduce>[0],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const tp = parseTraceparent(context.requestHeader.get("traceparent") ?? undefined);
          return runAbduce({ ...req, tenantId }, {
            llm: customEnv.llm,
            budget: customEnv.budget,
            tracer: customEnv.tracer,
            traceId: context.requestHeader.get("x-trace-id")?.trim() || tp.traceId,
            parentSpanId: tp.parentSpanId
          });
        },
        critique: async (
          req: Parameters<typeof runCritique>[1],
          context: HandlerContext,
        ) => {
          const tenantId = requireTrustedTenant(context.requestHeader, req.tenantId);
          const startedMs = Date.now();
          const res = await runCritique(
            {
              llm: customEnv.llm,
              budget: customEnv.budget,
              plannerFamily: req.plannerFamily
            },
            { ...req, tenantId }
          );
          const traceErr =
            res.meta?.status !== SeamStatus.OK
              ? customEnv.llm.consumeTraceError?.(res.meta?.traceId || req.idempotencyKey)
              : undefined;
          recordConnectTrace(customEnv.tracer, context.requestHeader, "critique", tenantId, startedMs, res.meta, true, traceErr);
          return res;
        }
      })
  });

  const honoListener = getRequestListener((request) => app.fetch(request, customEnv));

  return createServer((req, res) => {
    if (req.url?.startsWith("/engenox.service.v1.GatewayService/")) {
      connectHandler(req, res);
      return;
    }
    void honoListener(req, res);
  });
}

export function start(port: number = PORT, customEnv: GatewayEnv = env): Server {
  const server = createGatewayServer(customEnv);
  const summary = customEnv.llm.getRoutingSummary?.();
  server.listen(port, () => {
    console.log(`[gateway] ConnectRPC + HTTP listening on :${port}`);
    if (loadedEnvPath) {
      console.log(`[gateway] Loaded env file: ${loadedEnvPath}`);
    }
    if (summary) {
      console.log(
        `[gateway] Routing mode: ${summary.mode} (providers: ${summary.activeProviders.join(", ") || "none"})`
      );
      for (const [seam, info] of Object.entries(summary.seams)) {
        console.log(
          `  ${seam}: ${info.modelId} (provider=${info.provider}, family=${info.family}, live=${info.live})`
        );
      }
      if (summary.mode === "direct-free" && !summary.crossFamilyCritiqueReady) {
        console.log(
          "[gateway] Tip: Configure a second provider from a different model family (e.g. GROQ_API_KEY or GITHUB_MODELS_TOKEN alongside GOOGLE_API_KEY) to enable live Cross-Family Critique."
        );
      }
    } else {
      console.log(`[gateway] LiteLLM: ${LITELLM_BASE_URL}`);
    }
  });
  return server;
}

export { app };

const isMain = process.argv[1]
  ? resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  : false;

if (isMain) {
  start();
}
