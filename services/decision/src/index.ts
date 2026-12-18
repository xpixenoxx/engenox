// index.ts — the DecisionService entry point (M3-thin, ADR-0007).
//
// The Decision layer is the Planner: for each conflict, it orchestrates
// Adjudicate (constrained ConflictType choice) → Draft (artifact) → Critique (cross-family).
// It NEVER touches a provider SDK directly — gateway is the ONLY model-touching surface.
// The ControlPlane calls DecisionService.ProposeInterventions via generated gRPC client.
//
// Cites: 11 §2/§3/§4 (Planner + cross-family Critic), 24 §3 (service boundary), CLAUDE.md §5.

import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type JsonValue, fromJson } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { BrandCardSchema } from "@engenox/contracts/entity/v1/brand";
import {
  DecisionService,
  GetDecisionTraceRequestSchema,
  ProposeInterventionsRequestSchema,
} from "@engenox/contracts/service/v1/decision";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import {
  getDecisionTraceHandler,
  listDecisionAudits,
  proposeInterventionsHandler,
} from "./server/decisionService.js";

const PORT = Number(process.env.PORT) || 8082;
const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";

export function createDecisionServer(gatewayUrl: string = GATEWAY_URL): Server {
  const app = new Hono();

  // Health check endpoint
  app.get("/health", (c) => c.json({ status: "ok", service: "decision" }));
  app.get("/ready", (c) => c.json({ status: "ok", service: "decision" }));

  // Authenticated HTTP audit inspection: GET /v1/decisions
  app.get("/v1/decisions", (c) => {
    const tenantId = c.req.header("x-tenant-id")?.trim() ?? "";
    if (!tenantId) {
      return c.json({ error: "missing trusted x-tenant-id header" }, 401);
    }
    const conflictId = c.req.query("conflictId")?.trim() || undefined;
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 && rawLimit <= 200 ? rawLimit : 50;
    const decisions = listDecisionAudits(tenantId, conflictId, limit);
    return c.json({ tenantId, count: decisions.length, decisions });
  });

  // Authenticated HTTP 3-seam Decision execution: POST /v1/decisions/propose
  app.post("/v1/decisions/propose", async (c) => {
    const tenantId = c.req.header("x-tenant-id")?.trim() ?? "";
    if (!tenantId) {
      return c.json({ error: "missing trusted x-tenant-id header" }, 401);
    }

    let body: {
      conflictId?: unknown;
      conflictIds?: unknown;
      brandCard?: unknown;
      idempotencyKey?: unknown;
    } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "invalid JSON request body" }, 400);
    }

    const conflictIds: string[] = [];
    if (Array.isArray(body.conflictIds)) {
      for (const id of body.conflictIds) {
        if (typeof id === "string" && id.trim()) conflictIds.push(id.trim());
      }
    } else if (typeof body.conflictId === "string" && body.conflictId.trim()) {
      conflictIds.push(body.conflictId.trim());
    }
    if (conflictIds.length === 0) {
      return c.json({ error: "conflictId or conflictIds is required" }, 400);
    }

    let brandCardProto = undefined;
    if (body.brandCard && typeof body.brandCard === "object") {
      try {
        brandCardProto = fromJson(BrandCardSchema, body.brandCard as JsonValue, {
          ignoreUnknownFields: true,
        });
      } catch {
        brandCardProto = undefined;
      }
    }

    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : `http-decision-${Date.now()}`;

    const resp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds,
        brandCard: brandCardProto,
        idempotencyKey,
      },
      gatewayUrl
    );

    const audits = conflictIds
      .flatMap((cid) => listDecisionAudits(tenantId, cid, 5))
      .filter((a) => a.traceId === idempotencyKey || conflictIds.includes(a.conflictId));
    const latestPerConflict = Array.from(
      new Map(audits.map((a) => [a.conflictId, a])).values()
    );

    const acceptedInterventions = resp.interventions ?? [];
    return c.json({
      tenantId,
      traceId: resp.traceId,
      acceptedCount: acceptedInterventions.length,
      interventions: acceptedInterventions,
      audits: latestPerConflict,
    });
  });

  const resolveTrustedTenant = (context: HandlerContext, bodyTenantId?: string): string => {
    const headerTenantId = context.requestHeader.get("x-tenant-id")?.trim() ?? "";
    if (!headerTenantId) {
      throw new ConnectError("missing trusted x-tenant-id header", Code.Unauthenticated);
    }
    if (bodyTenantId && bodyTenantId !== headerTenantId) {
      throw new ConnectError("tenant_id mismatch between x-tenant-id header and request body", Code.PermissionDenied);
    }
    return headerTenantId;
  };

  const connectHandler = connectNodeAdapter({
    routes: (r) =>
      r.service(DecisionService, {
        proposeInterventions: (
          req: MessageInitShape<typeof ProposeInterventionsRequestSchema>,
          context: HandlerContext,
        ) => {
          const tenantId = resolveTrustedTenant(context, req.tenantId);
          return proposeInterventionsHandler({ ...req, tenantId }, gatewayUrl);
        },
        getDecisionTrace: (
          req: MessageInitShape<typeof GetDecisionTraceRequestSchema>,
          context: HandlerContext,
        ) => {
          const tenantId = resolveTrustedTenant(context, req.tenantId);
          return getDecisionTraceHandler({ ...req, tenantId });
        },
      }),
  });

  const honoListener = getRequestListener(app.fetch);

  return createServer((req, res) => {
    if (req.url?.startsWith("/engenox.service.v1.DecisionService/")) {
      connectHandler(req, res);
      return;
    }
    void honoListener(req, res);
  });
}

export function start(port: number = PORT, gatewayUrl: string = GATEWAY_URL): Server {
  const server = createDecisionServer(gatewayUrl);
  server.listen(port, () => {
    console.log(`[decision] ConnectRPC + HTTP listening on :${port}`);
    console.log(`[decision] gateway: ${gatewayUrl}`);
  });
  return server;
}

const isMain = process.argv[1]
  ? resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  : false;

if (isMain) {
  start();
}
