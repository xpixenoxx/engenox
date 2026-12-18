// web/src/app/api/pixel/collect/route.ts
// Public CORS-enabled AI-referral beacon collector (F8).
// Uses opaque site key only — zero PII, zero cookies, zero client workspace IDs accepted.

import { NextResponse } from 'next/server';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

interface CollectPayload {
  key?: unknown;
  referrer?: unknown;
  landingUrl?: unknown;
  landingPath?: unknown;
  utmSource?: unknown;
  utmMedium?: unknown;
  sessionHash?: unknown;
}

export async function POST(request: Request) {
  let body: CollectPayload = {};
  try {
    body = (await request.json()) as CollectPayload;
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON beacon payload' },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const key = typeof body.key === 'string' ? body.key.trim() : '';
  if (!key) {
    return NextResponse.json(
      { error: 'Pixel site key is required' },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  try {
    const res = await fetch(`${PERCEPTION_URL}/v1/pixel/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key,
        referrer: typeof body.referrer === 'string' ? body.referrer : '',
        landingUrl: typeof body.landingUrl === 'string' ? body.landingUrl : '',
        landingPath: typeof body.landingPath === 'string' ? body.landingPath : '',
        utmSource: typeof body.utmSource === 'string' ? body.utmSource : '',
        utmMedium: typeof body.utmMedium === 'string' ? body.utmMedium : '',
        sessionHash: typeof body.sessionHash === 'string' ? body.sessionHash : '',
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(2500),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return NextResponse.json(data, { status: res.status, headers: CORS_HEADERS });
  } catch {
    return NextResponse.json(
      { error: 'Perception service unreachable' },
      { status: 503, headers: CORS_HEADERS },
    );
  }
}
