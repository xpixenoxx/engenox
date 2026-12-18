// web/src/app/api/conflicts/route.ts
// Authenticated BFF endpoint diagnosing real-time brand-truth conflicts from live
// Perception probe observations (:9090/v1/probes) reconciled against the tenant's Brand Card.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { type BrandCardProfile, DEFAULT_BRAND_CARD } from '@/lib/brand-card-storage';
import {
  type LiveProbeObservation,
  type ReconcileStats,
  reconcileProbesToConflicts,
} from '@/lib/conflict-reconciler';
import { DECISION_URL, PERCEPTION_URL } from '@/lib/connect/connect-client';

const EMPTY_STATS: ReconcileStats = {
  analyzedProbes: 0,
  healthyProbes: 0,
  totalConflicts: 0,
  openCount: 0,
  criticalCount: 0,
};

async function checkDecisionHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${DECISION_URL}/health`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function loadTenantKGBrandCard(tenantId: string): Promise<Partial<BrandCardProfile> | undefined> {
  try {
    const res = await fetch(`${PERCEPTION_URL}/v1/kg/brand-card`, {
      headers: { 'X-Tenant-Id': tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { exists?: boolean; brandCard?: Partial<BrandCardProfile> | null };
    if (data.exists && data.brandCard) {
      return data.brandCard;
    }
  } catch {
    // Best-effort KG read
  }
  return undefined;
}

async function buildLiveConflictsResponse(
  tenantId: string,
  brandOverride?: Partial<BrandCardProfile>,
  surfaceFilter?: string,
) {
  const effectiveOverride = brandOverride ?? (await loadTenantKGBrandCard(tenantId));
  const brand: BrandCardProfile = {
    ...DEFAULT_BRAND_CARD,
    ...effectiveOverride,
    founders: Array.isArray(effectiveOverride?.founders)
      ? effectiveOverride.founders
      : DEFAULT_BRAND_CARD.founders,
  };

  try {
    const queryParams = new URLSearchParams({ limit: '50' });
    if (surfaceFilter && surfaceFilter.toLowerCase() !== 'all') {
      queryParams.set('surface', surfaceFilter.toUpperCase());
    }

    const [probeRes, decisionLive] = await Promise.all([
      fetch(`${PERCEPTION_URL}/v1/probes?${queryParams.toString()}`, {
        headers: { 'X-Tenant-Id': tenantId },
        cache: 'no-store',
      }),
      checkDecisionHealth(),
    ]);

    if (!probeRes.ok) {
      throw new Error(`Perception returned ${probeRes.status}`);
    }

    const payload = (await probeRes.json()) as { probes?: LiveProbeObservation[] };
    const probes = payload.probes ?? [];
    const reconciled = reconcileProbesToConflicts(probes, brand);

    return NextResponse.json({
      conflicts: reconciled.conflicts,
      stats: reconciled.stats,
      live: true,
      decisionLive,
      tenantId,
    });
  } catch {
    return NextResponse.json({
      conflicts: [],
      stats: EMPTY_STATS,
      live: false,
      decisionLive: false,
      error: 'Perception service unreachable (start :9090)',
      tenantId,
    });
  }
}

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const surface = url.searchParams.get('surface') ?? undefined;
  const brandName = url.searchParams.get('brandName') ?? undefined;
  const brandWebsite = url.searchParams.get('brandWebsite') ?? undefined;

  return buildLiveConflictsResponse(
    session.tenantId,
    brandName || brandWebsite
      ? {
          ...(brandName ? { name: brandName } : {}),
          ...(brandWebsite ? { website: brandWebsite } : {}),
        }
      : undefined,
    surface,
  );
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { brandCard?: Partial<BrandCardProfile>; surface?: string } = {};
  try {
    body = (await request.json()) as { brandCard?: Partial<BrandCardProfile>; surface?: string };
  } catch {
    body = {};
  }

  return buildLiveConflictsResponse(session.tenantId, body.brandCard, body.surface);
}
