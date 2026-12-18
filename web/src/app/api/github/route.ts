// web/src/app/api/github/route.ts
// Authenticated BFF proxy to ActionService /v1/github/config for real GitHub PR target connection.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL } from '@/lib/connect/connect-client';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${ACTION_URL.replace(/\/$/, '')}/v1/github/config`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        typeof data.error === 'string' && data.error
          ? data.error
          : `ActionService returned HTTP ${res.status}`,
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json({
      live: false,
      connected: false,
      error: err instanceof Error ? err.message : 'ActionService unreachable (start :9091)',
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { githubRepo?: unknown; baseBranch?: unknown; token?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const githubRepo = typeof body.githubRepo === 'string' ? body.githubRepo.trim() : '';
  const baseBranch = typeof body.baseBranch === 'string' ? body.baseBranch.trim() : '';
  const token = typeof body.token === 'string' ? body.token.trim() : '';

  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(githubRepo)) {
    return NextResponse.json(
      { error: 'Repository must be in owner/repo format (e.g., acme/marketing-site).' },
      { status: 400 },
    );
  }

  try {
    const res = await fetch(`${ACTION_URL.replace(/\/$/, '')}/v1/github/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify({ githubRepo, baseBranch, token }),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof data.error === 'string' && data.error
              ? data.error
              : `GitHub verification failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'ActionService unreachable (start :9091)',
        live: false,
      },
      { status: 503 },
    );
  }
}

export async function DELETE() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${ACTION_URL.replace(/\/$/, '')}/v1/github/config`, {
      method: 'DELETE',
      headers: { 'X-Tenant-Id': session.tenantId },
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
              : `Failed to disconnect repository (${res.status})`,
        },
        { status: res.status },
      );
    }
    return NextResponse.json({ ...data, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'ActionService unreachable (start :9091)',
        live: false,
      },
      { status: 503 },
    );
  }
}
