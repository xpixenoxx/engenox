// web/src/app/api/pixel/route.ts
// Authenticated BFF for F8 AI-Referral Pixel configuration, snippet generation,
// test beacon dispatch, and conservative referral summary.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

const TEST_REFERRERS: Record<string, string> = {
  CHATGPT: 'https://chatgpt.com/',
  PERPLEXITY: 'https://www.perplexity.ai/',
  GEMINI: 'https://gemini.google.com/',
  CLAUDE: 'https://claude.ai/',
  GROK: 'https://grok.com/',
};

function buildEndpoints(request: Request, siteKey: string): {
  scriptEndpoint: string;
  collectEndpoint: string;
  snippet: string;
} {
  const cfUrl = process.env.CLOUDFLARE_PIXEL_URL?.trim();
  if (cfUrl) {
    const base = cfUrl.replace(/\/$/, '');
    const scriptEndpoint = `${base}/pixel.js?k=${encodeURIComponent(siteKey)}`;
    const collectEndpoint = `${base}/collect`;
    return {
      scriptEndpoint,
      collectEndpoint,
      snippet: `<script async src="${scriptEndpoint}"></script>`,
    };
  }

  let origin = 'http://localhost:3000';
  try {
    origin = new URL(request.url).origin;
  } catch {
    origin = 'http://localhost:3000';
  }
  const scriptEndpoint = `${origin}/api/pixel/script?k=${encodeURIComponent(siteKey)}`;
  const collectEndpoint = `${origin}/api/pixel/collect`;
  return {
    scriptEndpoint,
    collectEndpoint,
    snippet: `<script async src="${scriptEndpoint}"></script>`,
  };
}

async function fetchSummaryPayload(request: Request, tenantId: string) {
  const res = await fetch(`${PERCEPTION_URL}/v1/pixel/summary`, {
    method: 'GET',
    headers: { 'X-Tenant-Id': tenantId },
    cache: 'no-store',
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) {
    throw new Error(`Perception returned ${res.status}`);
  }
  const summary = (await res.json()) as { siteKey?: string } & Record<string, unknown>;
  const siteKey = typeof summary.siteKey === 'string' ? summary.siteKey : '';
  const endpoints = buildEndpoints(request, siteKey);
  return {
    live: true,
    ...endpoints,
    ...summary,
  };
}

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const payload = await fetchSummaryPayload(request, session.tenantId);
    return NextResponse.json(payload);
  } catch {
    return NextResponse.json({
      live: false,
      siteKey: '',
      snippet: '',
      scriptEndpoint: '',
      collectEndpoint: '',
      totalEvents: 0,
      totalAiReferrals: 0,
      highConfidenceCount: 0,
      mediumConfidenceCount: 0,
      unattributedCount: 0,
      uniqueSessions: 0,
      verified: false,
      bySurface: { CHATGPT: 0, PERPLEXITY: 0, GEMINI: 0, CLAUDE: 0, GROK: 0 },
      dailySeries: [],
      topLandingPaths: [],
      recentEvents: [],
      candorNotice:
        'Perception service (:9090) offline — start services/perception to generate your site key and capture AI referrals.',
    });
  }
}

interface PixelPostBody {
  action?: string;
  surface?: string;
  landingPath?: string;
  allowedDomain?: string;
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: PixelPostBody = {};
  try {
    body = (await request.json()) as PixelPostBody;
  } catch {
    body = {};
  }

  const action = (body.action ?? '').trim().toLowerCase();

  try {
    if (action === 'rotate_key' || action === 'update_domain') {
      const cfgRes = await fetch(`${PERCEPTION_URL}/v1/pixel/config`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-Id': session.tenantId,
        },
        body: JSON.stringify(
          action === 'rotate_key'
            ? { action: 'rotate' }
            : { allowedDomain: typeof body.allowedDomain === 'string' ? body.allowedDomain.trim() : '' },
        ),
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      if (!cfgRes.ok) {
        return NextResponse.json({ error: 'Failed to update pixel config', live: true }, { status: cfgRes.status });
      }
      const payload = await fetchSummaryPayload(request, session.tenantId);
      return NextResponse.json({ ...payload, action });
    }

    if (action === 'send_test_beacon') {
      const cfgRes = await fetch(`${PERCEPTION_URL}/v1/pixel/config`, {
        method: 'GET',
        headers: { 'X-Tenant-Id': session.tenantId },
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      if (!cfgRes.ok) {
        return NextResponse.json({ error: 'Unable to fetch site key', live: true }, { status: cfgRes.status });
      }
      const cfg = (await cfgRes.json()) as { siteKey?: string };
      const siteKey = typeof cfg.siteKey === 'string' ? cfg.siteKey : '';
      const surfaceKey = (body.surface ?? 'CHATGPT').trim().toUpperCase();
      const referrer = TEST_REFERRERS[surfaceKey] ?? TEST_REFERRERS.CHATGPT;
      const landingPath = typeof body.landingPath === 'string' && body.landingPath.trim() ? body.landingPath.trim() : '/';

      const evRes = await fetch(`${PERCEPTION_URL}/v1/pixel/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: siteKey,
          referrer,
          landingPath,
          utmMedium: 'ai_answer',
          sessionHash: `test-${surfaceKey}-${Date.now()}`,
          isTest: true,
        }),
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      if (!evRes.ok) {
        const errBody = (await evRes.json().catch(() => ({}))) as { error?: string };
        return NextResponse.json(
          { error: errBody.error ?? 'Test beacon rejected', live: true },
          { status: evRes.status },
        );
      }
      const payload = await fetchSummaryPayload(request, session.tenantId);
      return NextResponse.json({ ...payload, testSent: true, testedSurface: surfaceKey });
    }

    return NextResponse.json(
      { error: 'Unsupported pixel action (expected rotate_key, update_domain, or send_test_beacon)' },
      { status: 400 },
    );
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
