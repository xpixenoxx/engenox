// web/src/app/api/oauth/github/start/route.ts
// Initiates the 1-click GitHub App installation / OAuth flow backed by ActionService (:9091).

import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL } from '@/lib/connect/connect-client';

const OAUTH_STATE_COOKIE = 'engenox_gh_oauth_state';

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const reqUrl = new URL(request.url);
  const mode = reqUrl.searchParams.get('mode') ?? 'json';
  const callbackUrl = new URL('/api/oauth/github/callback', reqUrl.origin).toString();
  const state = crypto.randomBytes(24).toString('hex');

  try {
    const startUrl = new URL(`${ACTION_URL.replace(/\/$/, '')}/v1/github/oauth/start`);
    startUrl.searchParams.set('state', state);
    startUrl.searchParams.set('callbackUrl', callbackUrl);

    const res = await fetch(startUrl.toString(), {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      configured?: boolean;
      mode?: string;
      authorizeUrl?: string;
      appInstallConfigured?: boolean;
      oauthConfigured?: boolean;
      appSlug?: string;
      setupHint?: string;
      error?: string;
    };

    if (!res.ok) {
      return NextResponse.json(
        { error: data.error ?? `ActionService returned HTTP ${res.status}` },
        { status: res.status },
      );
    }

    const cookieValue = Buffer.from(
      JSON.stringify({ state, tenantId: session.tenantId, issuedAt: Date.now() }),
      'utf8',
    ).toString('base64url');

    if (
      mode === 'redirect' &&
      data.configured === true &&
      typeof data.authorizeUrl === 'string' &&
      data.authorizeUrl.startsWith('https://github.com/')
    ) {
      const response = NextResponse.redirect(data.authorizeUrl);
      response.cookies.set(OAUTH_STATE_COOKIE, cookieValue, {
        httpOnly: true,
        sameSite: 'lax',
        secure: reqUrl.protocol === 'https:',
        path: '/',
        maxAge: 600,
      });
      return response;
    }

    const response = NextResponse.json(data);
    if (data.configured === true) {
      response.cookies.set(OAUTH_STATE_COOKIE, cookieValue, {
        httpOnly: true,
        sameSite: 'lax',
        secure: reqUrl.protocol === 'https:',
        path: '/',
        maxAge: 600,
      });
    }
    return response;
  } catch (err) {
    return NextResponse.json(
      {
        configured: false,
        error: err instanceof Error ? err.message : 'ActionService unreachable (start :9091)',
      },
      { status: 503 },
    );
  }
}
