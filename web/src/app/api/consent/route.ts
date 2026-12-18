// web/src/app/api/consent/route.ts
// Authenticated BFF proxy to PerceptionService Consent Ledger (GET/POST /v1/consent).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

const ALLOWED_SURFACES = new Set(['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK']);
const ALLOWED_ACTIONS = new Set(['grant', 'revoke']);

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/consent`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Perception consent service returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      surfaces: [],
      live: false,
      error: err instanceof Error ? err.message : 'Perception service unreachable (start :9090)',
    });
  }
}

const ALLOWED_DSR_TYPES = new Set([
  'ACCESS',
  'RECTIFICATION',
  'ERASURE',
  'RESTRICTION',
  'PORTABILITY',
  'OBJECTION',
  'AUTOMATED_DECISION',
]);
const ALLOWED_DSR_STATUSES = new Set(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED']);

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    kind?: string;
    surface?: string;
    action?: string;
    strategy?: string;
    jurisdiction?: string;
    purposeId?: string;
    granted?: boolean;
    type?: string;
    details?: string;
    dsrId?: string;
    status?: string;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const kind = String(body.kind ?? '').trim().toLowerCase();
  let upstreamPayload: Record<string, unknown>;

  if (kind === 'purpose') {
    const purposeId = String(body.purposeId ?? '').trim();
    if (!purposeId || typeof body.granted !== 'boolean') {
      return NextResponse.json(
        { error: 'purposeId and boolean granted are required for purpose consent.' },
        { status: 400 },
      );
    }
    upstreamPayload = {
      kind: 'purpose',
      purposeId,
      granted: body.granted,
      jurisdiction: body.jurisdiction || 'GDPR_EU',
    };
  } else if (kind === 'dsr') {
    const dsrType = String(body.type ?? '').trim().toUpperCase();
    const details = String(body.details ?? '').trim();
    if (!ALLOWED_DSR_TYPES.has(dsrType)) {
      return NextResponse.json({ error: 'Invalid Data Subject Request type.' }, { status: 400 });
    }
    if (!details) {
      return NextResponse.json({ error: 'Request details are required.' }, { status: 400 });
    }
    upstreamPayload = { kind: 'dsr', type: dsrType, details };
  } else if (kind === 'dsr_status') {
    const dsrId = String(body.dsrId ?? '').trim();
    const status = String(body.status ?? '').trim().toUpperCase();
    if (!dsrId || !ALLOWED_DSR_STATUSES.has(status)) {
      return NextResponse.json(
        { error: 'dsrId and valid status are required for DSR update.' },
        { status: 400 },
      );
    }
    upstreamPayload = { kind: 'dsr_status', dsrId, status };
  } else {
    const surface = String(body.surface ?? '')
      .trim()
      .toUpperCase()
      .replace(/^SURFACE_/, '');
    const action = String(body.action ?? '').trim().toLowerCase();

    if (!ALLOWED_SURFACES.has(surface)) {
      return NextResponse.json(
        { error: 'Invalid surface. Expected CHATGPT, PERPLEXITY, GEMINI, CLAUDE, or GROK.' },
        { status: 400 },
      );
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      return NextResponse.json(
        { error: 'Invalid action. Expected grant or revoke.' },
        { status: 400 },
      );
    }
    upstreamPayload = {
      surface,
      action,
      strategy: body.strategy || 'RCT_ELIGIBLE',
      jurisdiction: body.jurisdiction || 'LOCAL',
    };
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/consent`, {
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
              : `Consent update failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }

    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Perception service unreachable (start :9090)',
        live: false,
      },
      { status: 503 },
    );
  }
}
