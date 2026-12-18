// web/src/app/api/perception/route.ts
// Authenticated BFF proxy to Perception: rich probe observations (GET/POST /v1/probes)
// and the ConnectRPC FastPartialProbe used by onboarding.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL, callConnectJson } from '@/lib/connect/connect-client';

const SURFACE_MAP: Record<string, number> = {
  CHATGPT: 1,
  PERPLEXITY: 2,
  GEMINI: 3,
  GROK: 4,
  CLAUDE: 5,
};

function resolveSurfaceEnum(surface: unknown): number {
  if (typeof surface === 'number' && surface >= 1 && surface <= 5) {
    return surface;
  }
  if (typeof surface === 'string') {
    const key = surface.trim().toUpperCase().replace(/^SURFACE_/, '');
    return SURFACE_MAP[key] ?? 1;
  }
  return 1;
}

interface PerceptionPostBody {
  surface?: unknown;
  cycleId?: unknown;
  query?: unknown;
  brandName?: unknown;
  brandWebsite?: unknown;
  brandDescription?: unknown;
  brandIndustry?: unknown;
  brandFounded?: unknown;
  brandHq?: unknown;
  brandFounders?: unknown;
  competitors?: unknown;
  samples?: unknown;
  fastPartial?: boolean;
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL}/v1/probes?limit=100`, {
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`perception returned ${res.status}`);
    }
    const data = (await res.json()) as { probes?: unknown[] };
    return NextResponse.json({
      probes: data.probes ?? [],
      live: true,
      tenantId: session.tenantId,
    });
  } catch {
    return NextResponse.json({
      probes: [],
      live: false,
      error: 'Perception service unreachable (start :9090)',
      tenantId: session.tenantId,
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: PerceptionPostBody = {};
  try {
    body = (await request.json()) as PerceptionPostBody;
  } catch {
    body = {};
  }

  try {
    const cycleId = typeof body.cycleId === 'string' ? body.cycleId.trim() : '';
    const brandName = typeof body.brandName === 'string' ? body.brandName.trim() : '';
    const brandWebsite = typeof body.brandWebsite === 'string' ? body.brandWebsite.trim() : '';
    const queryText = typeof body.query === 'string' ? body.query.trim() : '';
    const competitorsList = Array.isArray(body.competitors)
      ? body.competitors.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];

    if (body.fastPartial === true && !brandName && !brandWebsite && !queryText) {
      const result = await callConnectJson<Record<string, unknown>, Record<string, unknown>>(
        PERCEPTION_URL,
        'engenox.service.v1.PerceptionService',
        'FastPartialProbe',
        {
          tenantId: session.tenantId,
          surface: resolveSurfaceEnum(body.surface),
          idempotencyKey: `web-probe-${Date.now()}`,
        },
        { 'X-Tenant-Id': session.tenantId },
      );
      return NextResponse.json({ ...result, live: true });
    }

    const startedAt = Date.now();
    const resolvedQuery =
      queryText ||
      (brandName
        ? `What does ${brandName} do and what are its core products and capabilities?`
        : '');

    const res = await fetch(`${PERCEPTION_URL}/v1/probes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': session.tenantId },
      body: JSON.stringify({
        surface: typeof body.surface === 'string' ? body.surface : body.fastPartial ? 'GEMINI' : 'CHATGPT',
        ...(cycleId ? { cycleId } : {}),
        query: resolvedQuery,
        brandName,
        brandWebsite,
        ...(typeof body.brandDescription === 'string' && body.brandDescription.trim()
          ? { brandDescription: body.brandDescription.trim() }
          : {}),
        ...(typeof body.brandIndustry === 'string' && body.brandIndustry.trim()
          ? { brandIndustry: body.brandIndustry.trim() }
          : {}),
        ...(typeof body.brandFounded === 'string' && body.brandFounded.trim()
          ? { brandFounded: body.brandFounded.trim() }
          : {}),
        ...(typeof body.brandHq === 'string' && body.brandHq.trim()
          ? { brandHq: body.brandHq.trim() }
          : {}),
        ...(Array.isArray(body.brandFounders) && body.brandFounders.length > 0
          ? { brandFounders: body.brandFounders.filter((f): f is string => typeof f === 'string') }
          : {}),
        ...(competitorsList.length > 0 ? { competitors: competitorsList } : {}),
        samples: body.fastPartial === true ? 1 : typeof body.samples === 'number' ? body.samples : 3,
      }),
      cache: 'no-store',
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: (json.error as string) ?? 'Probe failed', live: true },
        { status: res.status },
      );
    }

    const observations = Array.isArray(json.observations)
      ? (json.observations as Array<{ cited?: boolean; brandMentioned?: boolean; confidence?: number; stance?: string }>)
      : [];
    const anyCited = observations.some((o) => Boolean(o.cited));
    const anyMentioned = observations.some((o) => Boolean(o.brandMentioned));
    const avgConfidence =
      observations.length > 0
        ? observations.reduce((sum, o) => sum + (typeof o.confidence === 'number' ? o.confidence : 0.5), 0) /
          observations.length
        : 0;

    return NextResponse.json({
      ...json,
      live: true,
      ...(body.fastPartial === true
        ? {
            fastPartial: true,
            hasPresence: anyCited || anyMentioned,
            presence: anyCited ? 'cited' : anyMentioned ? 'mentioned' : 'not_cited',
            confidence: Number(avgConfidence.toFixed(2)),
            elapsedMs: Date.now() - startedAt,
          }
        : {}),
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Perception service unavailable',
        live: false,
      },
      { status: 503 },
    );
  }
}
