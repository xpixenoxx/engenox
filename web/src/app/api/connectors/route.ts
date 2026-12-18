// web/src/app/api/connectors/route.ts
// Authenticated BFF proxy for GET /v1/connectors on Perception (:9090).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/connectors`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: typeof data.error === 'string' ? data.error : `Perception returned HTTP ${res.status}`, live: true },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      live: false,
      connectors: [],
      error: err instanceof Error ? err.message : 'Perception service unreachable (start :9090)',
    });
  }
}
