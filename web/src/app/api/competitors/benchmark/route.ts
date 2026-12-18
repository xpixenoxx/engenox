// web/src/app/api/competitors/benchmark/route.ts
// Authenticated BFF endpoint running real-time Perception multi-surface probes + AI-readiness crawl
// for the user's Brand Card or a declared Competitor.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

interface BenchmarkBody {
  mode?: unknown;
  name?: unknown;
  website?: unknown;
  industry?: unknown;
  description?: unknown;
  query?: unknown;
  surface?: unknown;
  samples?: unknown;
  brand?: {
    name?: unknown;
    website?: unknown;
    industry?: unknown;
    description?: unknown;
  };
}

function normalizeHttpUrl(rawWebsite: unknown): string {
  const raw = typeof rawWebsite === 'string' ? rawWebsite.trim() : '';
  if (!raw) return '';
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/health`, {
      method: 'GET',
      cache: 'no-store',
    });
    return NextResponse.json({ live: res.ok });
  } catch {
    return NextResponse.json({ live: false });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: BenchmarkBody = {};
  try {
    body = (await request.json()) as BenchmarkBody;
  } catch {
    body = {};
  }

  const baseUrl = PERCEPTION_URL.replace(/\/$/, '');
  const headers = {
    'Content-Type': 'application/json',
    'X-Tenant-Id': session.tenantId,
  };
  const surface =
    typeof body.surface === 'string' && body.surface.trim()
      ? body.surface.trim().toUpperCase()
      : 'ALL';
  const samples = typeof body.samples === 'number' && body.samples > 0 ? body.samples : 1;

  if (body.mode === 'head_to_head') {
    const sharedQuery = typeof body.query === 'string' ? body.query.trim() : '';
    const brandName =
      typeof body.brand?.name === 'string'
        ? body.brand.name.trim()
        : typeof body.name === 'string'
          ? body.name.trim()
          : '';
    const brandWebsite = normalizeHttpUrl(body.brand?.website ?? body.website);
    if (!sharedQuery) {
      return NextResponse.json({ error: 'Shared buyer query is required' }, { status: 400 });
    }
    if (!brandName || !brandWebsite) {
      return NextResponse.json(
        { error: 'Brand name and a valid http(s) website URL are required.' },
        { status: 400 },
      );
    }
    const brandIndustry =
      typeof body.brand?.industry === 'string'
        ? body.brand.industry.trim()
        : typeof body.industry === 'string'
          ? body.industry.trim()
          : '';
    const brandDescription =
      typeof body.brand?.description === 'string'
        ? body.brand.description.trim()
        : typeof body.description === 'string'
          ? body.description.trim()
          : '';

    try {
      const probeRes = await fetch(`${baseUrl}/v1/probes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          surface,
          query: sharedQuery,
          brandName,
          brandWebsite,
          ...(brandIndustry ? { brandIndustry } : {}),
          ...(brandDescription ? { brandDescription } : {}),
          samples,
        }),
        cache: 'no-store',
      });
      const json = (await probeRes.json().catch(() => ({}))) as {
        observations?: unknown[];
        error?: string;
      };
      if (!probeRes.ok) {
        return NextResponse.json(
          {
            live: false,
            error: json.error ?? `Perception /v1/probes returned ${probeRes.status}`,
          },
          { status: 503 },
        );
      }
      return NextResponse.json({
        live: true,
        mode: 'head_to_head',
        query: sharedQuery,
        probes: Array.isArray(json.observations) ? json.observations : [],
        benchmarkedAt: new Date().toISOString(),
      });
    } catch (err) {
      return NextResponse.json(
        {
          live: false,
          error:
            err instanceof Error ? err.message : 'Perception service unreachable (start :9090)',
        },
        { status: 503 },
      );
    }
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const website = normalizeHttpUrl(body.website);
  if (!name) {
    return NextResponse.json({ error: 'Entity name is required' }, { status: 400 });
  }
  if (!website) {
    return NextResponse.json(
      { error: 'Please provide a valid http:// or https:// website URL.' },
      { status: 400 },
    );
  }

  const industry = typeof body.industry === 'string' ? body.industry.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const query =
    typeof body.query === 'string' && body.query.trim()
      ? body.query.trim()
      : `What does ${name} do and what are its core products and capabilities?`;

  const [probeOutcome, crawlOutcome] = await Promise.allSettled([
    fetch(`${baseUrl}/v1/probes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        surface,
        query,
        brandName: name,
        brandWebsite: website,
        ...(industry ? { brandIndustry: industry } : {}),
        ...(description ? { brandDescription: description } : {}),
        samples,
      }),
      cache: 'no-store',
    }),
    fetch(`${baseUrl}/v1/crawl`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: website,
        maxPages: 5,
        maxDepth: 1,
        concurrency: 3,
      }),
      cache: 'no-store',
    }),
  ]);

  let probes: unknown[] = [];
  let crawl: Record<string, unknown> | null = null;
  let probeOk = false;
  let crawlOk = false;
  const warnings: string[] = [];

  if (probeOutcome.status === 'fulfilled') {
    const json = (await probeOutcome.value.json().catch(() => ({}))) as {
      observations?: unknown[];
      error?: string;
    };
    if (probeOutcome.value.ok) {
      probeOk = true;
      probes = Array.isArray(json.observations) ? json.observations : [];
    } else {
      warnings.push(json.error ?? `Surface probe returned ${probeOutcome.value.status}`);
    }
  } else {
    warnings.push(
      probeOutcome.reason instanceof Error
        ? probeOutcome.reason.message
        : 'Surface probe connection failed',
    );
  }

  if (crawlOutcome.status === 'fulfilled') {
    const json = (await crawlOutcome.value.json().catch(() => ({}))) as Record<string, unknown>;
    if (crawlOutcome.value.ok) {
      crawlOk = true;
      crawl = json;
    } else {
      warnings.push(
        typeof json.error === 'string'
          ? json.error
          : `Crawler returned ${crawlOutcome.value.status}`,
      );
    }
  } else {
    warnings.push(
      crawlOutcome.reason instanceof Error
        ? crawlOutcome.reason.message
        : 'Crawler connection failed',
    );
  }

  if (!probeOk && !crawlOk) {
    return NextResponse.json(
      {
        live: false,
        error: warnings.join('; ') || 'Perception service unreachable (start :9090)',
      },
      { status: 503 },
    );
  }

  return NextResponse.json({
    live: true,
    probes,
    crawl,
    warnings,
    benchmarkedAt: new Date().toISOString(),
  });
}
