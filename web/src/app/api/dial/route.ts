// web/src/app/api/dial/route.ts
// Authenticated BFF proxy to ActionService Autonomy Dial & Dial Ledger endpoints.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL } from '@/lib/connect/connect-client';

const ALLOWED_DIAL_ACTIONS = new Set(['propose', 'escalate', 'demote', 'alert', 'regret']);

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${ACTION_URL}/v1/dial`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Action dial service returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      live: false,
      error: err instanceof Error ? err.message : 'Action service unreachable (start :9091)',
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    action?: string;
    blastRadius?: string;
    dialLevel?: string;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const action = String(body.action ?? '').trim().toLowerCase();
  if (!ALLOWED_DIAL_ACTIONS.has(action)) {
    return NextResponse.json(
      { error: 'Invalid dial action. Expected propose, escalate, demote, alert, or regret.' },
      { status: 400 },
    );
  }

  const isAlertKind = action === 'alert' || action === 'regret';
  const upstreamUrl = isAlertKind
    ? `${ACTION_URL}/v1/dial/alert`
    : `${ACTION_URL}/v1/dial/evaluate`;
  const upstreamPayload = isAlertKind
    ? { kind: action }
    : {
        action,
        blastRadius: body.blastRadius || 'single_page',
        dialLevel: body.dialLevel || 'propose',
      };

  try {
    const res = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify(upstreamPayload),
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof data.error === 'string' && data.error
              ? data.error
              : `Dial evaluation failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }

    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Action service unreachable (start :9091)',
        live: false,
      },
      { status: 503 },
    );
  }
}
