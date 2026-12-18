// web/src/app/api/system/status/route.ts
// Authenticated BFF health aggregator probing all 6 closed-loop backend services.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import {
  ACTION_URL,
  CONTROL_PLANE_URL,
  DECISION_URL,
  GATEWAY_URL,
  MEASUREMENT_URL,
  PERCEPTION_URL,
} from '@/lib/connect/connect-client';

interface ServiceProbeOutcome {
  key: string;
  name: string;
  url: string;
  healthy: boolean;
  details: Record<string, unknown> | null;
  error?: string;
}

async function probeServiceHealth(
  key: string,
  name: string,
  baseUrl: string,
): Promise<ServiceProbeOutcome> {
  const cleanUrl = baseUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${cleanUrl}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) {
      return {
        key,
        name,
        url: cleanUrl,
        healthy: false,
        details: null,
        error: `HTTP ${res.status}`,
      };
    }
    const details = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      key,
      name,
      url: cleanUrl,
      healthy: true,
      details,
    };
  } catch (err) {
    return {
      key,
      name,
      url: cleanUrl,
      healthy: false,
      details: null,
      error: err instanceof Error ? err.message : 'Unreachable',
    };
  }
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const results = await Promise.all([
    probeServiceHealth('controlPlane', 'Control Plane (:8081)', CONTROL_PLANE_URL),
    probeServiceHealth('gateway', 'LLM Gateway (:8080)', GATEWAY_URL),
    probeServiceHealth('perception', 'Perception (:9090)', PERCEPTION_URL),
    probeServiceHealth('decision', 'Decision (:8082)', DECISION_URL),
    probeServiceHealth('action', 'Action (:9091 · 0 LLMs)', ACTION_URL),
    probeServiceHealth('measurement', 'Measurement (:8083)', MEASUREMENT_URL),
  ]);

  const services: Record<string, ServiceProbeOutcome> = {};
  let healthyCount = 0;
  for (const item of results) {
    services[item.key] = item;
    if (item.healthy) {
      healthyCount += 1;
    }
  }

  return NextResponse.json({
    checkedAt: new Date().toISOString(),
    allHealthy: healthyCount === results.length,
    healthyCount,
    totalCount: results.length,
    services,
  });
}
