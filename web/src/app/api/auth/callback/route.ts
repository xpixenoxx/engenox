// web/src/app/api/auth/callback/route.ts
// WorkOS OAuth callback handler. `state` is untrusted: it is reduced to a same-origin path.

import { WorkOS } from '@workos-inc/node';
import { NextResponse } from 'next/server';
import { SESSION_COOKIE } from '@/lib/auth/config';
import { safeRedirectPath } from '@/lib/auth/token';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const state = safeRedirectPath(searchParams.get('state'));
  const error = searchParams.get('error');

  if (error) {
    return NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(error)}`, request.url));
  }

  if (!code) {
    return NextResponse.redirect(new URL('/login?error=missing_code', request.url));
  }

  try {
    const workos = new WorkOS(process.env.WORKOS_API_KEY!);
    const { accessToken } = await workos.userManagement.authenticateWithCode({
      clientId: process.env.WORKOS_CLIENT_ID!,
      code,
    });

    const response = NextResponse.redirect(new URL(state, request.url));
    response.cookies.set(SESSION_COOKIE, accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 60 * 60 * 24,
      path: '/',
    });
    return response;
  } catch (err) {
    console.error('Auth callback error:', err);
    return NextResponse.redirect(new URL('/login?error=auth_failed', request.url));
  }
}
