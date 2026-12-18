// web/src/app/api/events/stream/route.ts
// Authenticated BFF Server-Sent Events (SSE) broker proxy & live telemetry stream.

import { NextResponse } from 'next/server';
import { getSession, mintServiceToken } from '@/lib/auth/session';
import {
  ACTION_URL,
  CONTROL_PLANE_URL,
  DECISION_URL,
  GATEWAY_URL,
  MEASUREMENT_URL,
  PERCEPTION_URL,
  callConnectJson,
} from '@/lib/connect/connect-client';

export const dynamic = 'force-dynamic';

const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

const TERMINAL_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

function normalizePhase(rawPhase: unknown): string {
  if (typeof rawPhase === 'number') {
    const map: Record<number, string> = {
      1: 'PERCEPTION_RUNNING',
      2: 'DECISION_RUNNING',
      3: 'ACTION_RUNNING',
      4: 'MEASUREMENT_RUNNING',
      5: 'COMPLETED',
      6: 'FAILED',
      7: 'CANCELLED',
    };
    return map[rawPhase] ?? 'UNSPECIFIED';
  }
  if (typeof rawPhase === 'string' && rawPhase.length > 0) {
    return rawPhase.replace(/^PHASE_/, '');
  }
  return 'UNSPECIFIED';
}

function encodeSseEvent(seq: number, eventType: string, tenantId: string, data: Record<string, unknown>): string {
  const envelope = {
    id: `${tenantId}:bff:${seq}`,
    seq,
    tenantId,
    type: eventType,
    timestamp: new Date().toISOString(),
    data,
  };
  return `id: ${seq}\nevent: ${eventType}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

async function fetchJsonSafe<T>(url: string, headers: Record<string, string>, timeoutMs = 1500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const workflowId = searchParams.get('workflowId')?.trim() ?? '';
  if (workflowId && !workflowId.startsWith(`${session.tenantId}-`)) {
    return NextResponse.json({ error: 'Forbidden workflowId' }, { status: 403 });
  }

  // Try connecting directly to the Control Plane SSE broker (:8081/v1/events/stream)
  const upstreamController = new AbortController();
  const connectTimer = setTimeout(() => {
    upstreamController.abort();
  }, 2000);
  const onClientAbort = () => upstreamController.abort();
  request.signal.addEventListener('abort', onClientAbort, { once: true });

  try {
    const jwt = await mintServiceToken(session);
    const upstreamUrl = new URL(`${CONTROL_PLANE_URL.replace(/\/$/, '')}/v1/events/stream`);
    if (workflowId) {
      upstreamUrl.searchParams.set('workflowId', workflowId);
    }

    const upstreamHeaders: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      Accept: 'text/event-stream',
    };
    const lastEventId = request.headers.get('last-event-id')?.trim();
    if (lastEventId) {
      upstreamHeaders['Last-Event-ID'] = lastEventId;
    }

    const upstreamRes = await fetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: upstreamHeaders,
      cache: 'no-store',
      signal: upstreamController.signal,
    });
    clearTimeout(connectTimer);

    const contentType = upstreamRes.headers.get('content-type') ?? '';
    if (upstreamRes.ok && upstreamRes.body && contentType.includes('text/event-stream')) {
      return new Response(upstreamRes.body, {
        status: 200,
        headers: SSE_HEADERS,
      });
    }
  } catch {
    clearTimeout(connectTimer);
  }

  // Graceful BFF SSE stream when Control Plane SSE broker is unavailable or restarting
  request.signal.removeEventListener('abort', onClientAbort);

  const encoder = new TextEncoder();
  let cleanupStream: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let seq = 0;
      let initialTimer: ReturnType<typeof setTimeout> | null = null;
      let cycleTimer: ReturnType<typeof setInterval> | null = null;
      let telemetryTimer: ReturnType<typeof setInterval> | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      const write = (payload: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(payload));
        } catch {
          cleanup();
        }
      };

      const emit = (eventType: string, data: Record<string, unknown>) => {
        seq += 1;
        write(encodeSseEvent(seq, eventType, session.tenantId, data));
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (initialTimer) clearTimeout(initialTimer);
        if (cycleTimer) clearInterval(cycleTimer);
        if (telemetryTimer) clearInterval(telemetryTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        initialTimer = null;
        cycleTimer = null;
        telemetryTimer = null;
        heartbeatTimer = null;
        try {
          controller.close();
        } catch {
          // Already closed
        }
      };
      cleanupStream = cleanup;

      request.signal.addEventListener('abort', cleanup, { once: true });

      emit('connected', {
        tenantId: session.tenantId,
        source: 'bff-fallback',
        serverTime: new Date().toISOString(),
        workflowId: workflowId || null,
      });

      let lastCycleKey = '';
      const checkCycleStatus = async () => {
        if (closed || !workflowId) return;
        try {
          const jwt = await mintServiceToken(session);
          const data = await callConnectJson<Record<string, unknown>, Record<string, unknown>>(
            CONTROL_PLANE_URL,
            'engenox.service.v1.ControlPlaneService',
            'GetAtlasCycleStatus',
            { workflowId },
            { Authorization: `Bearer ${jwt}` },
          );
          if (closed) return;
          const phase = normalizePhase(data.phase);
          const currentActivity = String(data.currentActivity ?? '');
          const completedSurfaces = Array.isArray(data.completedSurfaces)
            ? data.completedSurfaces.map(String)
            : [];
          const errorMessage = String(data.errorMessage ?? '');
          const key = `${phase}|${currentActivity}|${completedSurfaces.length}|${errorMessage}`;
          if (key !== lastCycleKey) {
            lastCycleKey = key;
            emit('cycle_phase', {
              workflowId,
              phase,
              currentActivity,
              completedSurfaces,
              errorMessage,
            });
          }
          if (TERMINAL_PHASES.has(phase) && cycleTimer) {
            clearInterval(cycleTimer);
            cycleTimer = null;
          }
        } catch {
          // Control-plane RPC unavailable
        }
      };

      let lastAlertKey = '';
      let lastProbeKey = '';
      let lastSpineKey = '';
      let lastMeasurementKey = '';
      const checkTelemetry = async () => {
        if (closed) return;
        const headers = { 'X-Tenant-Id': session.tenantId };
        const [dialData, outcomesData, probesData, healthChecks] = await Promise.all([
          fetchJsonSafe<{
            currentDialLevel?: string;
            demoteOnAlert?: { active?: boolean; reason?: string; alertCount?: number };
          }>(`${ACTION_URL.replace(/\/$/, '')}/v1/dial`, headers),
          fetchJsonSafe<{
            outcomes?: Array<{
              outcome_id?: string;
              outcomeId?: string;
              foreign_change_status?: number;
              foreignChangeStatus?: number;
            }>;
          }>(`${MEASUREMENT_URL.replace(/\/$/, '')}/v1/measurements/outcomes`, headers, 4000),
          fetchJsonSafe<{
            probes?: Array<{ id?: string; surface?: string; mode?: string; query?: string }>;
          }>(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/probes`, headers),
          Promise.all([
            fetchJsonSafe(`${CONTROL_PLANE_URL.replace(/\/$/, '')}/health`, {}, 1000),
            fetchJsonSafe(`${PERCEPTION_URL.replace(/\/$/, '')}/health`, {}, 1000),
            fetchJsonSafe(`${GATEWAY_URL.replace(/\/$/, '')}/health`, {}, 1000),
            fetchJsonSafe(`${DECISION_URL.replace(/\/$/, '')}/health`, {}, 1000),
            fetchJsonSafe(`${ACTION_URL.replace(/\/$/, '')}/health`, {}, 1000),
            fetchJsonSafe(`${MEASUREMENT_URL.replace(/\/$/, '')}/health`, {}, 1000),
          ]),
        ]);
        if (closed) return;

        const demoteActive = Boolean(dialData?.demoteOnAlert?.active);
        const alertCount = Number(dialData?.demoteOnAlert?.alertCount ?? 0);
        const demoteReason = String(dialData?.demoteOnAlert?.reason ?? '');
        const outcomes = Array.isArray(outcomesData?.outcomes) ? outcomesData.outcomes : [];
        const quarantinedOutcomes = outcomes.filter((o) => {
          const st = Number(o.foreign_change_status ?? o.foreignChangeStatus ?? 0);
          return st >= 2;
        }).length;

        const latestOutcomeId =
          outcomes[0]?.outcome_id ?? outcomes[0]?.outcomeId ?? '';
        const measurementKey = `${outcomes.length}|${latestOutcomeId}|${quarantinedOutcomes}`;
        if (lastMeasurementKey !== '' && measurementKey !== lastMeasurementKey) {
          emit('measurement_update', {
            outcomeCount: outcomes.length,
            latestOutcomeId,
            quarantinedOutcomes,
          });
        }
        lastMeasurementKey = measurementKey;

        const alertActive = demoteActive || quarantinedOutcomes > 0;
        const alertKey = `${alertActive}|${alertCount}|${quarantinedOutcomes}|${demoteReason}`;
        if (alertKey !== lastAlertKey && (lastAlertKey !== '' || alertActive)) {
          lastAlertKey = alertKey;
          emit('degradation_alert', {
            active: alertActive,
            demoteActive,
            alertCount,
            quarantinedOutcomes,
            dialLevel: dialData?.currentDialLevel ?? 'propose',
            reason:
              demoteReason ||
              (quarantinedOutcomes > 0
                ? `${quarantinedOutcomes} measurement window(s) quarantined due to foreign AI model shift.`
                : ''),
          });
        } else if (lastAlertKey === '') {
          lastAlertKey = alertKey;
        }

        const probes = Array.isArray(probesData?.probes) ? probesData.probes : [];
        const latestProbe = probes[0];
        const probeKey = `${probes.length}|${latestProbe?.id ?? ''}`;
        if (lastProbeKey !== '' && probeKey !== lastProbeKey && latestProbe) {
          emit('probe_partial', {
            totalProbes: probes.length,
            latestProbeId: latestProbe.id ?? '',
            surface: latestProbe.surface ?? '',
            mode: latestProbe.mode ?? '',
            query: latestProbe.query ?? '',
          });
        }
        lastProbeKey = probeKey;

        const healthyCount = healthChecks.filter(Boolean).length;
        const spineKey = `${healthyCount}/6`;
        if (lastSpineKey !== '' && spineKey !== lastSpineKey) {
          emit('spine_health', { healthyCount, totalCount: 6 });
        }
        lastSpineKey = spineKey;
      };

      initialTimer = setTimeout(() => {
        if (workflowId) {
          void checkCycleStatus();
          cycleTimer = setInterval(() => {
            void checkCycleStatus();
          }, 1500);
        }
        void checkTelemetry();
        telemetryTimer = setInterval(() => {
          void checkTelemetry();
        }, 5000);
      }, 150);

      heartbeatTimer = setInterval(() => {
        write(': ping\n\n');
      }, 15000);
    },
    cancel() {
      cleanupStream?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: SSE_HEADERS,
  });
}
