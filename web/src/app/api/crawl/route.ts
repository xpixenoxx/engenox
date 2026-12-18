// web/src/app/api/crawl/route.ts
// Authenticated BFF proxy to PerceptionService's HTTP /v1/crawl AI-Readiness Website Crawler.
// Supports both real-time NDJSON progress streaming (`stream: true`) and full JSON response mode.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { GATEWAY_URL, PERCEPTION_URL } from '@/lib/connect/connect-client';
import {
  mergeCrawledBrandProfile,
  type ExtractedBrandProfile,
  type GatewayBrandProfileResponse,
} from '@/lib/brand-card-autofill';

export const dynamic = 'force-dynamic';
export const maxDuration = 3600;

interface CrawlPayload {
  url?: string;
  maxPages?: number;
  crawlAll?: boolean;
  maxDepth?: number;
  concurrency?: number;
  respectRobots?: boolean;
  prioritizeIdentity?: boolean;
  stream?: boolean;
}

interface CrawledPageInput {
  url?: string;
  finalUrl?: string;
  title?: string;
  metaDescription?: string;
  h1s?: string[];
  textSnippet?: string;
  jsonLdEntities?: Array<{
    types?: string[];
    name?: string;
    description?: string;
    foundingDate?: string;
    founders?: string[];
    address?: string;
    numberOfEmployees?: string;
    industry?: string;
  }>;
}

function normalizeInputWebsiteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return /^https?:\/\/.+/i.test(trimmed) ? trimmed : null;
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/:?#].*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: CrawlPayload = {};
  try {
    body = (await request.json()) as CrawlPayload;
  } catch {
    body = {};
  }

  const rawInput = typeof body.url === 'string' ? body.url : '';
  const rawUrl = normalizeInputWebsiteUrl(rawInput);
  if (!rawUrl) {
    return NextResponse.json(
      { error: 'Please provide a valid http:// or https:// website URL.' },
      { status: 400 },
    );
  }

  const isCrawlAll =
    body.crawlAll === true || (typeof body.maxPages === 'number' && body.maxPages <= 0);
  const resolvedMaxPages = isCrawlAll
    ? 25000
    : typeof body.maxPages === 'number' && body.maxPages > 0
      ? body.maxPages
      : 10;
  const defaultConcurrency =
    isCrawlAll || resolvedMaxPages >= 100 ? 3 : 2;
  const resolvedMaxDepth =
    typeof body.maxDepth === 'number' && body.maxDepth > 0
      ? body.maxDepth
      : isCrawlAll
        ? 16
        : 2;

  const upstreamPayload = {
    url: rawUrl,
    maxPages: resolvedMaxPages,
    ...(isCrawlAll ? { crawlAll: true } : {}),
    maxDepth: resolvedMaxDepth,
    concurrency:
      typeof body.concurrency === 'number' && body.concurrency > 0
        ? body.concurrency
        : defaultConcurrency,
    ...(typeof body.respectRobots === 'boolean' ? { respectRobots: body.respectRobots } : {}),
    ...(body.prioritizeIdentity === true ? { prioritizeIdentity: true } : {}),
    ...(body.stream === true ? { stream: true } : {}),
  };

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
        ...(body.stream === true ? { Accept: 'application/x-ndjson' } : {}),
      },
      body: JSON.stringify(upstreamPayload),
      cache: 'no-store',
      signal: request.signal,
    });

    if (body.stream === true && res.ok && res.body) {
      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/x-ndjson')) {
        return new Response(res.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
          },
        });
      }
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: (data.error as string | undefined) ?? `Crawler returned ${res.status}` },
        { status: res.status },
      );
    }

    if (body.prioritizeIdentity === true && Array.isArray(data.pages) && data.pages.length > 0) {
      const compactPages = (data.pages as CrawledPageInput[]).slice(0, 6).map((p) => {
        const jsonLdSummary = (p.jsonLdEntities ?? [])
          .map((e) => {
            const parts = [
              e.types?.join('/'),
              e.name ? `name=${e.name}` : '',
              e.foundingDate ? `founded=${e.foundingDate}` : '',
              e.founders && e.founders.length > 0 ? `founders=${e.founders.join(', ')}` : '',
              e.address ? `address=${e.address}` : '',
              e.numberOfEmployees ? `employees=${e.numberOfEmployees}` : '',
              e.industry ? `industry=${e.industry}` : '',
              e.description ? `description=${e.description}` : '',
            ].filter(Boolean);
            return parts.join('; ');
          })
          .filter(Boolean)
          .join(' | ');

        return {
          url: p.finalUrl ?? p.url ?? rawUrl,
          ...(p.title ? { title: p.title } : {}),
          ...(p.metaDescription ? { metaDescription: p.metaDescription } : {}),
          ...(p.h1s && p.h1s.length > 0 ? { h1s: p.h1s.slice(0, 3) } : {}),
          ...(p.textSnippet ? { textSnippet: p.textSnippet } : {}),
          ...(jsonLdSummary ? { jsonLdSummary } : {}),
        };
      });

      const llmsObj = data.llmsTxt as { title?: string; summary?: string; found?: boolean; soft404?: boolean } | undefined;
      let gatewayEnriched = false;
      let gatewayModelId: string | undefined;
      let mergedProfile = data.brandProfile as ExtractedBrandProfile | undefined;

      try {
        const gwRes = await fetch(`${GATEWAY_URL.replace(/\/$/, '')}/v1/brand-profile`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Tenant-Id': session.tenantId,
          },
          body: JSON.stringify({
            url: rawUrl,
            pages: compactPages,
            ...(llmsObj?.found && !llmsObj.soft404
              ? {
                  llmsTxt: {
                    ...(llmsObj.title ? { title: llmsObj.title } : {}),
                    ...(llmsObj.summary ? { summary: llmsObj.summary } : {}),
                  },
                }
              : {}),
            ...(mergedProfile ? { deterministicProfile: mergedProfile } : {}),
          }),
          cache: 'no-store',
          signal: AbortSignal.timeout(6000),
        });

        if (gwRes.ok) {
          const gwData = (await gwRes.json()) as GatewayBrandProfileResponse;
          if (gwData.live) {
            gatewayEnriched = true;
            gatewayModelId = gwData.modelId;
            mergedProfile = mergeCrawledBrandProfile(mergedProfile, gwData, rawUrl);
          }
        }
      } catch {
        // Gateway unavailable or timed out — return deterministic crawl brandProfile cleanly.
      }

      return NextResponse.json({
        ...data,
        ...(mergedProfile ? { brandProfile: mergedProfile } : {}),
        autofillMeta: {
          gatewayEnriched,
          ...(gatewayModelId ? { gatewayModelId } : {}),
        },
        live: true,
      });
    }

    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Perception crawler unreachable (:9090) — ${err.message}`
            : 'Perception crawler unreachable (start :9090)',
        live: false,
      },
      { status: 503 },
    );
  }
}
