// web/src/app/api/connectors/[connector]/route.ts
// Authenticated BFF proxy for configuring, syncing, and removing GSC/GA4/CMS/Git connectors.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { PERCEPTION_URL } from '@/lib/connect/connect-client';

const ALLOWED_CONNECTORS = new Set(['gsc', 'ga4', 'cms', 'git']);

export async function POST(
  request: Request,
  context: { params: Promise<{ connector: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { connector } = await context.params;
  const slug = connector.trim().toLowerCase();
  if (!ALLOWED_CONNECTORS.has(slug)) {
    return NextResponse.json(
      { error: `Unsupported connector "${slug}". Expected gsc, ga4, cms, or git.` },
      { status: 400 },
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const isSync = body.action === 'sync';
  const targetPath = isSync
    ? `/v1/connectors/${slug}/sync`
    : `/v1/connectors/${slug}/config`;

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}${targetPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: isSync ? '{}' : JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: typeof data.error === 'string' ? data.error : `Connector request failed (${res.status})`, ...data, live: true },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Perception service unreachable (start :9090)', live: false },
      { status: 503 },
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ connector: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { connector } = await context.params;
  const slug = connector.trim().toLowerCase();
  if (!ALLOWED_CONNECTORS.has(slug)) {
    return NextResponse.json(
      { error: `Unsupported connector "${slug}". Expected gsc, ga4, cms, or git.` },
      { status: 400 },
    );
  }

  try {
    const res = await fetch(`${PERCEPTION_URL.replace(/\/$/, '')}/v1/connectors/${slug}/config`, {
      method: 'DELETE',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        { error: typeof data.error === 'string' ? data.error : `Failed to disconnect ${slug}` },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Perception service unreachable (start :9090)', live: false },
      { status: 503 },
    );
  }
}
