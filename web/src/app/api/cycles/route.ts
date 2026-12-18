// web/src/app/api/cycles/route.ts
// Authenticated BFF proxy to ControlPlaneService (StartAtlasCycle / GetAtlasCycleStatus).

import { NextResponse } from 'next/server';
import { getSession, mintServiceToken } from '@/lib/auth/session';
import { CONTROL_PLANE_URL, callConnectJson } from '@/lib/connect/connect-client';

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { surfaceIds?: string[]; brandCardOverride?: Record<string, unknown> } = {};
  try {
    body = (await request.json()) as { surfaceIds?: string[]; brandCardOverride?: Record<string, unknown> };
  } catch {
    body = {};
  }

  try {
    const jwt = await mintServiceToken(session);
    const data = await callConnectJson<Record<string, unknown>, { workflowId?: string; runId?: string }>(
      CONTROL_PLANE_URL,
      'engenox.service.v1.ControlPlaneService',
      'StartAtlasCycle',
      {
        tenantId: session.tenantId,
        idempotencyKey: `web-cycle-${Date.now()}`,
        surfaceIds: body.surfaceIds ?? ['CHATGPT'],
        brandCardOverride: body.brandCardOverride ?? {},
      },
      { Authorization: `Bearer ${jwt}` },
    );

    return NextResponse.json({
      workflowId: data.workflowId ?? '',
      runId: data.runId ?? '',
      live: true,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Control-plane unavailable',
        live: false,
        service: 'control-plane',
      },
      { status: 503 },
    );
  }
}

function normalizeCyclePhase(rawPhase: unknown): string {
  if (typeof rawPhase === 'number') {
    const numMap: Record<number, string> = {
      1: 'PERCEPTION_RUNNING',
      2: 'DECISION_RUNNING',
      3: 'ACTION_RUNNING',
      4: 'MEASUREMENT_RUNNING',
      5: 'COMPLETED',
      6: 'FAILED',
      7: 'CANCELLED',
    };
    return numMap[rawPhase] ?? 'UNSPECIFIED';
  }
  if (typeof rawPhase === 'string' && rawPhase.length > 0) {
    return rawPhase.replace(/^PHASE_/, '');
  }
  return 'UNSPECIFIED';
}

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const workflowId = searchParams.get('workflowId') ?? '';
  if (!workflowId) {
    return NextResponse.json({ error: 'workflowId query param required' }, { status: 400 });
  }

  try {
    const jwt = await mintServiceToken(session);
    const data = await callConnectJson<Record<string, unknown>, Record<string, unknown>>(
      CONTROL_PLANE_URL,
      'engenox.service.v1.ControlPlaneService',
      'GetAtlasCycleStatus',
      { workflowId },
      { Authorization: `Bearer ${jwt}` },
    );
    return NextResponse.json({
      ...data,
      phase: normalizeCyclePhase(data.phase),
      completedSurfaces: Array.isArray(data.completedSurfaces) ? data.completedSurfaces : [],
      live: true,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Control-plane unavailable',
        live: false,
        service: 'control-plane',
      },
      { status: 503 },
    );
  }
}
