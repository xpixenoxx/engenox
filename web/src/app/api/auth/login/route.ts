// web/src/app/api/auth/login/route.ts
// Login: WorkOS AuthKit redirect, or a signed local dev session when WorkOS is not configured.

import { WorkOS } from '@workos-inc/node';
import { NextResponse } from 'next/server';
import { DEV_TENANT_ID, SESSION_COOKIE, isDevAuth } from '@/lib/auth/config';
import { safeRedirectPath, signHs256 } from '@/lib/auth/token';

const OAUTH_PROVIDER_MAP = {
  github: 'GitHubOAuth',
  google: 'GoogleOAuth',
  gitlab: 'GitLabOAuth',
} as const;

type AllowedOAuthKey = keyof typeof OAUTH_PROVIDER_MAP;

function resolveProvider(raw: string | null): {
  key: AllowedOAuthKey | 'email';
  workosProvider: 'GitHubOAuth' | 'GoogleOAuth' | 'GitLabOAuth' | 'authkit';
} {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'github' || normalized === 'google' || normalized === 'gitlab') {
    return { key: normalized, workosProvider: OAUTH_PROVIDER_MAP[normalized] };
  }
  return { key: 'email', workosProvider: 'authkit' };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const redirect = safeRedirectPath(url.searchParams.get('redirect'));
  const resolved = resolveProvider(url.searchParams.get('provider'));

  if (isDevAuth()) {
    const secret = process.env.JWT_SECRET ?? '';
    if (!secret) {
      return NextResponse.redirect(new URL('/login?error=jwt_secret_missing', request.url));
    }
    const token = await signHs256(
      {
        sub: resolved.key === 'email' ? 'dev-user' : `dev-${resolved.key}-user`,
        email: 'dev@engenox.local',
        name: resolved.key === 'email' ? 'Local Dev' : `Local Dev (${resolved.key})`,
        tenant_id: DEV_TENANT_ID,
        auth_provider: resolved.key,
        exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24,
      },
      secret,
    );
    const response = NextResponse.redirect(new URL(redirect, request.url));
    response.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: 60 * 60 * 24,
      path: '/',
    });
    return response;
  }

  const workos = new WorkOS(process.env.WORKOS_API_KEY!);
  const authorizationUrl = workos.userManagement.getAuthorizationUrl({
    clientId: process.env.WORKOS_CLIENT_ID!,
    redirectUri: `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/callback`,
    state: redirect,
    provider: resolved.workosProvider,
  });

  return NextResponse.redirect(authorizationUrl);
}
