// web/src/app/api/decision/route.ts
// Authenticated BFF proxy to DecisionService (:8082) for running the 3-seam
// Planner pipeline (Adjudicate -> Draft -> Cross-Family Critique) and reading audits.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { type BrandCardProfile } from '@/lib/brand-card-storage';
import { DECISION_URL } from '@/lib/connect/connect-client';

interface DecisionPostBody {
  conflictId?: unknown;
  conflictIds?: unknown;
  brandCard?: Partial<BrandCardProfile>;
  idempotencyKey?: unknown;
}

function buildBrandCardJson(
  tenantId: string,
  profile?: Partial<BrandCardProfile>,
): Record<string, unknown> | undefined {
  if (!profile) return undefined;
  const name = typeof profile.name === 'string' ? profile.name.trim() : '';
  const website = typeof profile.website === 'string' ? profile.website.trim() : '';
  const industry = typeof profile.industry === 'string' ? profile.industry.trim() : '';
  const description = typeof profile.description === 'string' ? profile.description.trim() : '';
  const founded = typeof profile.founded === 'string' ? profile.founded.trim() : '';
  const hq = typeof profile.hq === 'string' ? profile.hq.trim() : '';
  const founders = Array.isArray(profile.founders)
    ? profile.founders.map((f) => String(f).trim()).filter(Boolean)
    : [];

  return {
    id: `${tenantId}-brand-card`,
    tenantId,
    organization: {
      id: `${tenantId}-org`,
      tenantId,
      legalName: name,
      primaryUrl: website,
      category: industry,
      foundedDate: founded,
      voice: description,
      founders,
      hq: { locality: hq },
    },
  };
}

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const query = new URLSearchParams();
  const conflictId = url.searchParams.get('conflictId');
  const limit = url.searchParams.get('limit');
  if (conflictId) query.set('conflictId', conflictId);
  if (limit) query.set('limit', limit);

  try {
    const res = await fetch(`${DECISION_URL}/v1/decisions?${query.toString()}`, {
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Decision returned ${res.status}`);
    }
    const json = (await res.json()) as Record<string, unknown>;
    return NextResponse.json({ ...json, live: true });
  } catch (err) {
    return NextResponse.json({
      decisions: [],
      count: 0,
      live: false,
      error: err instanceof Error ? err.message : 'Decision service unreachable (start :8082)',
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: DecisionPostBody = {};
  try {
    body = (await request.json()) as DecisionPostBody;
  } catch {
    body = {};
  }

  const conflictIds: string[] = [];
  if (Array.isArray(body.conflictIds)) {
    for (const id of body.conflictIds) {
      if (typeof id === 'string' && id.trim()) conflictIds.push(id.trim());
    }
  } else if (typeof body.conflictId === 'string' && body.conflictId.trim()) {
    conflictIds.push(body.conflictId.trim());
  }

  if (conflictIds.length === 0) {
    return NextResponse.json({ error: 'conflictId or conflictIds is required' }, { status: 400 });
  }

  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim()
      : `web-decision-${Date.now()}`;

  try {
    const res = await fetch(`${DECISION_URL}/v1/decisions/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify({
        conflictIds,
        brandCard: buildBrandCardJson(session.tenantId, body.brandCard),
        idempotencyKey,
      }),
      cache: 'no-store',
    });

    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: (json.error as string) ?? 'Decision execution failed', live: true },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...json, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Decision service unreachable (start :8082)',
        live: false,
      },
      { status: 503 },
    );
  }
}
