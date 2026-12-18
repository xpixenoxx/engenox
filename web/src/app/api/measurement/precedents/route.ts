// web/src/app/api/measurement/precedents/route.ts
// Authenticated BFF proxy for GET /v1/corpus/precedents on Measurement (:8083) — Panel 4 Corpus Precedents.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { MEASUREMENT_URL } from '@/lib/connect/connect-client';

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const reqUrl = new URL(request.url);
  const surface = reqUrl.searchParams.get('surface');
  const interventionType = reqUrl.searchParams.get('intervention_type');
  const limit = reqUrl.searchParams.get('limit') ?? '5';

  const target = new URL(`${MEASUREMENT_URL.replace(/\/$/, '')}/v1/corpus/precedents`);
  if (surface) target.searchParams.set('surface', surface);
  if (interventionType) target.searchParams.set('intervention_type', interventionType);
  target.searchParams.set('limit', limit);

  try {
    const res = await fetch(target.toString(), {
      method: 'GET',
      headers: { 'X-Tenant-ID': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: typeof data.detail === 'string' ? data.detail : `Measurement returned HTTP ${res.status}`, live: true },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      live: false,
      prior_count: 0,
      small_n_threshold: 10,
      is_small_n: true,
      small_n_disclosure:
        'Measurement service offline — no comparable corpus priors available yet; the CI remains wide.',
      mean_lift: null,
      ci_low: null,
      ci_high: null,
      regret_count: 0,
      rct_eligible_count: 0,
      quasi_experimental_count: 0,
      observational_count: 0,
      exemplars: [],
      error: err instanceof Error ? err.message : 'Measurement (:8083) unreachable',
    });
  }
}
