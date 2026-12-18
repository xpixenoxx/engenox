// web/src/app/api/competitors/route.ts
// Authenticated BFF proxy for persisting and loading tenant-scoped Competitors,
// benchmarks, head-to-head Share of Voice reports, and trajectories in libs/kg (:9090/v1/kg/competitors).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/kg/competitors`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        typeof data.error === 'string' && data.error
          ? data.error
          : `Perception KG returned HTTP ${res.status}`,
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      live: false,
      competitors: [],
      benchmarks: {},
      headToHead: null,
      trajectory: [],
      error: err instanceof Error ? err.message : 'Perception KG unreachable (start :9090)',
    });
  }
}

export async function PUT(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let raw: Record<string, unknown> = {};
  try {
    raw = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const patch: Record<string, unknown> = {};
  if (Array.isArray(raw.competitors)) {
    patch.competitors = raw.competitors
      .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
      .map((c) => ({
        id: typeof c.id === 'string' ? c.id.trim() : '',
        name: typeof c.name === 'string' ? c.name.trim() : '',
        website: typeof c.website === 'string' ? c.website.trim() : '',
        industry: typeof c.industry === 'string' ? c.industry.trim() : '',
        ...(typeof c.description === 'string' && c.description.trim()
          ? { description: c.description.trim() }
          : {}),
        addedAt: typeof c.addedAt === 'string' ? c.addedAt.trim() : '',
      }))
      .filter((c) => c.name.length > 0);
  }
  if (raw.benchmarks && typeof raw.benchmarks === 'object' && !Array.isArray(raw.benchmarks)) {
    patch.benchmarks = raw.benchmarks;
  }
  if (raw.clearHeadToHead === true) {
    patch.clearHeadToHead = true;
  } else if (raw.headToHead && typeof raw.headToHead === 'object' && !Array.isArray(raw.headToHead)) {
    patch.headToHead = raw.headToHead;
  }
  if (Array.isArray(raw.trajectory)) {
    patch.trajectory = raw.trajectory;
  }
  if (
    raw.appendTrajectoryPoint &&
    typeof raw.appendTrajectoryPoint === 'object' &&
    !Array.isArray(raw.appendTrajectoryPoint)
  ) {
    patch.appendTrajectoryPoint = raw.appendTrajectoryPoint;
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json(
      { error: 'At least one competitor state field must be provided.' },
      { status: 400 },
    );
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/kg/competitors`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify(patch),
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof data.error === 'string' && data.error
              ? data.error
              : `Competitors KG update failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Perception KG unreachable (start :9090)',
        live: false,
      },
      { status: 503 },
    );
  }
}
