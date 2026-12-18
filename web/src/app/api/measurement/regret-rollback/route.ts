// web/src/app/api/measurement/regret-rollback/route.ts
// Authenticated BFF proxy for POST /v1/measurements/regret-rollback (12 §7 + §8 quarantine guard).

import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { MEASUREMENT_URL } from '@/lib/connect/connect-client';

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { intervention_id?: unknown; outcome_id?: unknown; reason?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const interventionId =
    typeof body.intervention_id === 'string' ? body.intervention_id.trim() : '';
  const outcomeId = typeof body.outcome_id === 'string' ? body.outcome_id.trim() : undefined;
  const reason =
    typeof body.reason === 'string' && body.reason.trim()
      ? body.reason.trim()
      : 'Confirmed realized regret in causal measurement window';

  if (!interventionId) {
    return NextResponse.json({ error: 'intervention_id is required' }, { status: 400 });
  }

  const idempotencyKey =
    request.headers.get('idempotency-key')?.trim() ||
    `regret-rb-${session.tenantId}-${interventionId}-${crypto.randomUUID().slice(0, 8)}`;

  try {
    const res = await fetch(`${MEASUREMENT_URL.replace(/\/$/, '')}/v1/measurements/regret-rollback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-ID': session.tenantId,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        intervention_id: interventionId,
        ...(outcomeId ? { outcome_id: outcomeId } : {}),
        reason,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof data.detail === 'string'
              ? data.detail
              : typeof data.error === 'string'
                ? data.error
                : `Measurement regret-rollback failed (${res.status})`,
        },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Measurement (:8083) unreachable', live: false },
      { status: 503 },
    );
  }
}
