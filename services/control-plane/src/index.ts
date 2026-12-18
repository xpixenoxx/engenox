// index.ts — the control-plane service entry point (ADR-0007 M3-thin).
//
// The control-plane is the Temporal client that starts and manages the AtlasCycle.
// It NEVER touches a provider SDK directly — gateway is the ONLY model-touching surface.
// The control-plane calls the gateway's six seams via the generated ConnectRPC client.
//
// Tenant isolation: workflowId = tenantId + idempotencyKey (Temporal deduplication key).
// Trace propagation: traceId = workflow runId → SeamMeta.trace_id (11 §2e).
//
// Cites: 11 §2 (control-plane responsibilities) + 00 §2 inv 3 (Temporal owns loop)
//        + ADR-0007 (thin column: typed plan DAG, one real activity per phase).

import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, createConnectRouter, type HandlerContext } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { getRequestListener } from "@hono/node-server";
import { Client, Connection } from "@temporalio/client";
import { Hono } from "hono";
import { signHs256Jwt, verifyRequestTenant } from "./auth.js";
import { createSseBroker, formatSseComment, formatSseFrame, type SseEventEnvelope } from "./sseBroker.js";

import {
  type CancelAtlasCycleRequestSchema,
  CancelAtlasCycleResponseSchema,
  ControlPlaneService,
  type GetAtlasCycleStatusRequestSchema,
  GetAtlasCycleStatusResponseSchema,
  GetAtlasCycleStatusResponse_Phase,
  type StartAtlasCycleRequestSchema,
  StartAtlasCycleResponseSchema,
} from "@engenox/contracts/service/v1/controlplane";

import type { IncomingMessage, ServerResponse } from "node:http";

const PORT = Number(process.env.PORT) || 8081;
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const PERCEPTION_URL = process.env.PERCEPTION_URL ?? "http://localhost:9090";
const ACTION_URL = process.env.ACTION_URL ?? "http://localhost:9091";
const MEASUREMENT_URL = process.env.MEASUREMENT_URL ?? "http://localhost:8083";
const DECISION_URL = process.env.DECISION_URL ?? "http://localhost:8082";
const TASK_QUEUE = "atlas-cycle";

const sseBroker = createSseBroker();

// Temporal client (singleton)
let temporalClient: Client | null = null;

async function getTemporalClient(): Promise<Client> {
  if (!temporalClient) {
    const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
    temporalClient = new Client(connection);
  }
  return temporalClient;
}

// ============================================================================
// ConnectRPC handlers for ControlPlaneService
// ============================================================================

async function startAtlasCycleHandler(
  request: MessageInitShape<typeof StartAtlasCycleRequestSchema>,
  context: HandlerContext,
): Promise<MessageInitShape<typeof StartAtlasCycleResponseSchema>> {
  const { tenantId } = await verifyRequestTenant(context.requestHeader, request.tenantId);
  const { idempotencyKey } = request;

  // Temporal workflowId = JWT-derived tenantId + idempotencyKey (deduplication key)
  const workflowId = `${tenantId}-${idempotencyKey}`;

  const client = await getTemporalClient();

  // Start the AtlasCycle workflow with verified tenantId
  const handle = await client.workflow.start("atlasCycle", {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [{ ...request, tenantId }],
  });

  sseBroker.publish(tenantId, "cycle_phase", {
    workflowId: handle.workflowId,
    runId: handle.firstExecutionRunId,
    phase: "PERCEPTION_RUNNING",
    currentActivity: "starting",
    completedSurfaces: [],
    errorMessage: "",
  });

  return create(StartAtlasCycleResponseSchema, {
    workflowId: handle.workflowId,
    runId: handle.firstExecutionRunId,
  });
}

async function getAtlasCycleStatusHandler(
  request: MessageInitShape<typeof GetAtlasCycleStatusRequestSchema>,
  context: HandlerContext,
): Promise<MessageInitShape<typeof GetAtlasCycleStatusResponseSchema>> {
  const { tenantId } = await verifyRequestTenant(context.requestHeader);
  const workflowId = request.workflowId ?? "";
  if (!workflowId.startsWith(`${tenantId}-`)) {
    throw new ConnectError("workflow does not belong to authenticated tenant", Code.PermissionDenied);
  }

  const client = await getTemporalClient();
  const handle = client.workflow.getHandle(workflowId);

  // Query the workflow for status
  const status = await handle.query<{
    phase: string;
    currentActivity: string;
    completedSurfaces: string[];
    traceId: string;
    errorMessage: string | null;
    startedAt: string;
    updatedAt: string;
  }>("getStatus");

  // Map workflow phase to protobuf enum
  const phaseMap: Record<string, GetAtlasCycleStatusResponse_Phase> = {
    PERCEPTION_RUNNING: GetAtlasCycleStatusResponse_Phase.PERCEPTION_RUNNING,
    DECISION_RUNNING: GetAtlasCycleStatusResponse_Phase.DECISION_RUNNING,
    ACTION_RUNNING: GetAtlasCycleStatusResponse_Phase.ACTION_RUNNING,
    MEASUREMENT_RUNNING: GetAtlasCycleStatusResponse_Phase.MEASUREMENT_RUNNING,
    COMPLETED: GetAtlasCycleStatusResponse_Phase.COMPLETED,
    FAILED: GetAtlasCycleStatusResponse_Phase.FAILED,
    CANCELLED: GetAtlasCycleStatusResponse_Phase.CANCELLED,
  };

  return create(GetAtlasCycleStatusResponseSchema, {
    phase: phaseMap[status.phase] ?? GetAtlasCycleStatusResponse_Phase.UNSPECIFIED,
    currentActivity: status.currentActivity,
    completedSurfaces: status.completedSurfaces,
    startedAt: { seconds: BigInt(Math.floor(new Date(status.startedAt).getTime() / 1000)), nanos: 0 },
    updatedAt: { seconds: BigInt(Math.floor(new Date(status.updatedAt).getTime() / 1000)), nanos: 0 },
    errorMessage: status.errorMessage ?? "",
  });
}

async function cancelAtlasCycleHandler(
  request: MessageInitShape<typeof CancelAtlasCycleRequestSchema>,
  context: HandlerContext,
): Promise<MessageInitShape<typeof CancelAtlasCycleResponseSchema>> {
  const { tenantId } = await verifyRequestTenant(context.requestHeader);
  const workflowId = request.workflowId ?? "";
  if (!workflowId.startsWith(`${tenantId}-`)) {
    throw new ConnectError("workflow does not belong to authenticated tenant", Code.PermissionDenied);
  }
  const reason = request.reason ?? "cancelled by control-plane";

  const client = await getTemporalClient();
  const handle = client.workflow.getHandle(workflowId);

  // Send cancel signal to workflow
  await handle.signal("cancel", reason);

  sseBroker.publish(tenantId, "cycle_phase", {
    workflowId,
    phase: "CANCELLED",
    currentActivity: "cancelled",
    completedSurfaces: [],
    errorMessage: reason,
  });

  return create(CancelAtlasCycleResponseSchema, {
    cancelled: true,
  });
}

// ============================================================================
// Hono server setup with ConnectRPC
// ============================================================================

// Create Connect router with ControlPlaneService implementation
const router = createConnectRouter();
router.service(ControlPlaneService, {
  startAtlasCycle: startAtlasCycleHandler,
  getAtlasCycleStatus: getAtlasCycleStatusHandler,
  cancelAtlasCycle: cancelAtlasCycleHandler,
});

// Build the Connect handler (Node.js http handler)
const connectHandler = connectNodeAdapter({
  routes: (r) => r.service(ControlPlaneService, {
    startAtlasCycle: startAtlasCycleHandler,
    getAtlasCycleStatus: getAtlasCycleStatusHandler,
    cancelAtlasCycle: cancelAtlasCycleHandler,
  }),
});

// Type for the env bindings from @hono/node-server
type NodeBindings = {
  incoming: IncomingMessage;
  outgoing: ServerResponse;
};

const app = new Hono();

// Health check endpoint
app.get("/health", (c) => c.json({ status: "ok", service: "control-plane" }));
app.get("/ready", (c) => c.json({ status: "ok", service: "control-plane" }));

const TERMINAL_CYCLE_PHASES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

async function fetchJsonWithTimeout<T>(url: string, headers: Record<string, string>, timeoutMs = 1500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

app.get("/v1/events/stream", async (c) => {
  let tenantId: string;
  try {
    ({ tenantId } = await verifyRequestTenant(c.req.raw.headers));
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const workflowId = c.req.query("workflowId")?.trim() ?? "";
  if (workflowId && !workflowId.startsWith(`${tenantId}-`)) {
    return c.json({ error: "workflow does not belong to authenticated tenant" }, 403);
  }

  const rawLastId = c.req.header("last-event-id") ?? c.req.query("lastEventId") ?? "";
  const parsedLastSeq = rawLastId ? Number.parseInt(rawLastId, 10) : Number.NaN;
  const lastEventSeq = Number.isFinite(parsedLastSeq) ? parsedLastSeq : undefined;

  const encoder = new TextEncoder();
  let cleanupStream: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe: (() => void) | null = null;
      let workflowTimer: ReturnType<typeof setInterval> | null = null;
      let telemetryTimer: ReturnType<typeof setInterval> | null = null;
      let initialTelemetryTimer: ReturnType<typeof setTimeout> | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      const writeChunk = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (workflowTimer) clearInterval(workflowTimer);
        if (telemetryTimer) clearInterval(telemetryTimer);
        if (initialTelemetryTimer) clearTimeout(initialTelemetryTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        workflowTimer = null;
        telemetryTimer = null;
        initialTelemetryTimer = null;
        heartbeatTimer = null;
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      };
      cleanupStream = cleanup;

      c.req.raw.signal.addEventListener("abort", cleanup, { once: true });

      const connectedEnvelope: SseEventEnvelope = {
        id: `${tenantId}:connected`,
        seq: 0,
        tenantId,
        type: "connected",
        timestamp: new Date().toISOString(),
        data: {
          tenantId,
          source: "control-plane",
          serverTime: new Date().toISOString(),
          bufferedCount: sseBroker.getBufferedEvents(tenantId, lastEventSeq).length,
          workflowId: workflowId || null,
        },
      };
      writeChunk(formatSseFrame(connectedEnvelope));

      unsubscribe = sseBroker.subscribe(
        tenantId,
        (envelope) => {
          writeChunk(formatSseFrame(envelope));
        },
        lastEventSeq,
      );

      let lastCycleKey = "";
      const pollCyclePhase = async () => {
        if (closed || !workflowId) return;
        try {
          const client = await getTemporalClient();
          const handle = client.workflow.getHandle(workflowId);
          const status = await handle.query<{
            phase?: string;
            currentActivity?: string;
            completedSurfaces?: string[];
            errorMessage?: string | null;
          }>("getStatus");
          const phase = String(status.phase ?? "UNSPECIFIED");
          const currentActivity = String(status.currentActivity ?? "");
          const completedSurfaces = Array.isArray(status.completedSurfaces) ? status.completedSurfaces : [];
          const errorMessage = String(status.errorMessage ?? "");
          const key = `${phase}|${currentActivity}|${completedSurfaces.length}|${errorMessage}`;
          if (key !== lastCycleKey) {
            lastCycleKey = key;
            sseBroker.publish(tenantId, "cycle_phase", {
              workflowId,
              phase,
              currentActivity,
              completedSurfaces,
              errorMessage,
            });
          }
          if (TERMINAL_CYCLE_PHASES.has(phase) && workflowTimer) {
            clearInterval(workflowTimer);
            workflowTimer = null;
          }
        } catch {
          // Temporal unavailable or workflow query transient failure
        }
      };

      if (workflowId && process.env.SSE_DISABLE_BACKGROUND_POLL !== "true") {
        void pollCyclePhase();
        workflowTimer = setInterval(() => {
          void pollCyclePhase();
        }, 1200);
      }

      let lastAlertKey = "";
      let lastProbeKey = "";
      let lastSpineKey = "";

      const pollTelemetry = async () => {
        if (closed) return;
        const tenantHeaders = { "X-Tenant-Id": tenantId };
        const [dialData, outcomesData, probesData, healthResults] = await Promise.all([
          fetchJsonWithTimeout<{
            currentDialLevel?: string;
            demoteOnAlert?: { active?: boolean; reason?: string; alertCount?: number };
          }>(`${ACTION_URL.replace(/\/$/, "")}/v1/dial`, tenantHeaders),
          fetchJsonWithTimeout<{
            outcomes?: Array<{
              outcome_id?: string;
              outcomeId?: string;
              foreign_change_status?: number;
              foreignChangeStatus?: number;
            }>;
          }>(`${MEASUREMENT_URL.replace(/\/$/, "")}/v1/measurements/outcomes`, tenantHeaders),
          fetchJsonWithTimeout<{
            probes?: Array<{ id?: string; surface?: string; mode?: string; query?: string }>;
          }>(`${PERCEPTION_URL.replace(/\/$/, "")}/v1/probes`, tenantHeaders),
          Promise.all([
            fetchJsonWithTimeout(`${GATEWAY_URL.replace(/\/$/, "")}/health`, {}, 1000),
            fetchJsonWithTimeout(`${PERCEPTION_URL.replace(/\/$/, "")}/health`, {}, 1000),
            fetchJsonWithTimeout(`${DECISION_URL.replace(/\/$/, "")}/health`, {}, 1000),
            fetchJsonWithTimeout(`${ACTION_URL.replace(/\/$/, "")}/health`, {}, 1000),
            fetchJsonWithTimeout(`${MEASUREMENT_URL.replace(/\/$/, "")}/health`, {}, 1000),
          ]),
        ]);
        if (closed) return;

        const demoteActive = Boolean(dialData?.demoteOnAlert?.active);
        const alertCount = Number(dialData?.demoteOnAlert?.alertCount ?? 0);
        const demoteReason = String(dialData?.demoteOnAlert?.reason ?? "");
        const outcomes = Array.isArray(outcomesData?.outcomes) ? outcomesData.outcomes : [];
        const quarantinedCount = outcomes.filter((o) => {
          const st = Number(o.foreign_change_status ?? o.foreignChangeStatus ?? 0);
          return st === 3 || st === 4;
        }).length;

        const alertActive = demoteActive || quarantinedCount > 0;
        const alertKey = `${alertActive}|${alertCount}|${quarantinedCount}|${demoteReason}`;
        if (alertKey !== lastAlertKey && (lastAlertKey !== "" || alertActive)) {
          lastAlertKey = alertKey;
          sseBroker.publish(tenantId, "degradation_alert", {
            active: alertActive,
            demoteActive,
            alertCount,
            quarantinedOutcomes: quarantinedCount,
            dialLevel: dialData?.currentDialLevel ?? "propose",
            reason:
              demoteReason ||
              (quarantinedCount > 0
                ? `${quarantinedCount} measurement window(s) quarantined due to foreign AI model shift.`
                : ""),
          });
        } else if (lastAlertKey === "") {
          lastAlertKey = alertKey;
        }

        const probes = Array.isArray(probesData?.probes) ? probesData.probes : [];
        const latestProbe = probes[0];
        const probeKey = `${probes.length}|${latestProbe?.id ?? ""}`;
        if (lastProbeKey !== "" && probeKey !== lastProbeKey && latestProbe) {
          sseBroker.publish(tenantId, "probe_partial", {
            totalProbes: probes.length,
            latestProbeId: latestProbe.id ?? "",
            surface: latestProbe.surface ?? "",
            mode: latestProbe.mode ?? "",
            query: latestProbe.query ?? "",
          });
        }
        lastProbeKey = probeKey;

        const onlineServices = 1 + healthResults.filter(Boolean).length;
        const spineKey = `${onlineServices}/6`;
        if (lastSpineKey !== "" && spineKey !== lastSpineKey) {
          sseBroker.publish(tenantId, "spine_health", {
            healthyCount: onlineServices,
            totalCount: 6,
          });
        }
        lastSpineKey = spineKey;
      };

      if (process.env.SSE_DISABLE_BACKGROUND_POLL !== "true") {
        initialTelemetryTimer = setTimeout(() => {
          void pollTelemetry();
        }, 100);
        telemetryTimer = setInterval(() => {
          void pollTelemetry();
        }, 5000);
      }

      heartbeatTimer = setInterval(() => {
        writeChunk(formatSseComment("ping"));
      }, 15000);
    },
    cancel() {
      cleanupStream?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

export function createControlPlaneServer(): Server {
  const honoListener = getRequestListener(app.fetch);
  return createServer((req, res) => {
    if (req.url?.startsWith("/engenox.service.v1.ControlPlaneService/")) {
      connectHandler(req, res);
      return;
    }
    void honoListener(req, res);
  });
}

// Start server
function start(port: number = PORT): Server {
  const server = createControlPlaneServer();
  server.listen(port, () => {
    console.log(`[control-plane] ConnectRPC + HTTP listening on :${port}`);
    console.log(`[control-plane] Temporal: ${TEMPORAL_ADDRESS}`);
    console.log(`[control-plane] Gateway: ${GATEWAY_URL}`);
    console.log(
      `[control-plane] JWT_SECRET: ${process.env.JWT_SECRET || process.env.WORKOS_JWT_SECRET ? "configured" : "MISSING"}`,
    );
  });
  return server;
}

function loadLocalEnv(): void {
  if (process.env.NODE_ENV === "production") return;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(here, "../.env.local"), resolve(here, "../../../.env.local")];
  for (const envPath of candidates) {
    if (existsSync(envPath) && typeof process.loadEnvFile === "function") {
      process.loadEnvFile(envPath);
    }
  }
}

// Export for testing
export { start, app, sseBroker, getTemporalClient, signHs256Jwt, verifyRequestTenant };

// Only start the server if this module is run directly (not imported)
const isMain = process.argv[1]
  ? resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  : false;

if (isMain) {
  loadLocalEnv();
  start();
}