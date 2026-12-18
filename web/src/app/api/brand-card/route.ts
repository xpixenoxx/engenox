// web/src/app/api/brand-card/route.ts
// Authenticated BFF proxy for persisting and loading the tenant's Brand Card
// as Organization + BuyerQuery nodes in libs/kg via PerceptionService (:9090/v1/kg/brand-card).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/kg/brand-card`, {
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
      exists: false,
      brandCard: null,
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
    raw = {};
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    return NextResponse.json({ error: 'Brand name is required.' }, { status: 400 });
  }

  const cleanCard = {
    name,
    type: typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'Organization',
    website: typeof raw.website === 'string' ? raw.website.trim() : '',
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    founded: typeof raw.founded === 'string' ? raw.founded.trim() : '',
    founders: Array.isArray(raw.founders)
      ? raw.founders.map((f) => String(f).trim()).filter(Boolean)
      : [],
    employees: typeof raw.employees === 'string' ? raw.employees.trim() : '',
    industry: typeof raw.industry === 'string' ? raw.industry.trim() : '',
    hq: typeof raw.hq === 'string' ? raw.hq.trim() : '',
    buyerQueries: Array.isArray(raw.buyerQueries)
      ? raw.buyerQueries.map((q) => String(q).trim()).filter(Boolean)
      : [],
  };

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/kg/brand-card`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify(cleanCard),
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
              : `KG save failed (${res.status})`,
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
