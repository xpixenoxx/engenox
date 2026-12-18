// web/src/app/api/oauth/github/callback/route.ts
// Handles GitHub App installation & OAuth callback, validates CSRF state, and exchanges
// the installation_id or authorization code with ActionService (:9091).

import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL } from '@/lib/connect/connect-client';

const OAUTH_STATE_COOKIE = 'engenox_gh_oauth_state';

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function redirectToSettings(origin: string, params: Record<string, string>) {
  const target = new URL('/settings', origin);
  target.searchParams.set('tab', 'integrations');
  for (const [k, v] of Object.entries(params)) {
    target.searchParams.set(k, v);
  }
  const res = NextResponse.redirect(target);
  res.cookies.delete(OAUTH_STATE_COOKIE);
  return res;
}

export async function GET(request: Request) {
  const reqUrl = new URL(request.url);
  const session = await getSession();
  if (!session) {
    return redirectToSettings(reqUrl.origin, {
      github: 'error',
      reason: 'Session expired — sign in and retry GitHub connection.',
    });
  }

  const ghError = reqUrl.searchParams.get('error_description') ?? reqUrl.searchParams.get('error');
  if (ghError) {
    return redirectToSettings(reqUrl.origin, { github: 'error', reason: ghError });
  }

  const stateParam = reqUrl.searchParams.get('state')?.trim() ?? '';
  const code = reqUrl.searchParams.get('code')?.trim() ?? '';
  const rawInstallId = reqUrl.searchParams.get('installation_id')?.trim() ?? '';
  const installationId = /^\d+$/.test(rawInstallId) ? Number(rawInstallId) : 0;

  const cookieStore = await cookies();
  const rawCookie = cookieStore.get(OAUTH_STATE_COOKIE)?.value ?? '';
  if (!rawCookie || !stateParam) {
    return redirectToSettings(reqUrl.origin, {
      github: 'error',
      reason: 'Missing or expired GitHub OAuth state parameter.',
    });
  }

  let savedState = '';
  let savedTenant = '';
  try {
    const parsed = JSON.parse(Buffer.from(rawCookie, 'base64url').toString('utf8')) as {
      state?: string;
      tenantId?: string;
    };
    savedState = parsed.state ?? '';
    savedTenant = parsed.tenantId ?? '';
  } catch {
    savedState = '';
  }

  if (!safeEqual(savedState, stateParam) || !safeEqual(savedTenant, session.tenantId)) {
    return redirectToSettings(reqUrl.origin, {
      github: 'error',
      reason: 'GitHub OAuth CSRF state validation failed.',
    });
  }

  if (!code && installationId <= 0) {
    return redirectToSettings(reqUrl.origin, {
      github: 'error',
      reason: 'GitHub callback returned neither an installation_id nor an OAuth code.',
    });
  }

  try {
    const callbackUri = new URL('/api/oauth/github/callback', reqUrl.origin).toString();
    const res = await fetch(`${ACTION_URL.replace(/\/$/, '')}/v1/github/oauth/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-Id': session.tenantId,
      },
      body: JSON.stringify({
        installationId,
        code,
        redirectUri: callbackUri,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      connected?: boolean;
      githubRepo?: string;
      error?: string;
    };

    if (!res.ok || !data.connected) {
      return redirectToSettings(reqUrl.origin, {
        github: 'error',
        reason: data.error ?? `ActionService returned HTTP ${res.status}`,
      });
    }

    return redirectToSettings(reqUrl.origin, {
      github: 'connected',
      repo: data.githubRepo ?? '',
    });
  } catch (err) {
    return redirectToSettings(reqUrl.origin, {
      github: 'error',
      reason: err instanceof Error ? err.message : 'ActionService unreachable (start :9091)',
    });
  }
}
