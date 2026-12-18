// web/src/middleware.ts
// Route protection: every app page except marketing/legal/login requires a verified session.
// Verification uses Web Crypto (Edge-safe).

import { type NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE, verifyOptions } from '@/lib/auth/config';
import { verifySessionToken } from '@/lib/auth/token';

const PROTECTED_PREFIXES = [
  '/dashboard',
  '/brand-card',
  '/competitors',
  '/conflicts',
  '/consent',
  '/interventions',
  '/perception',
  '/report',
  '/settings',
  '/onboarding',
  '/admin',
];

function isProtected(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!isProtected(pathname)) return NextResponse.next();

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySessionToken(token, verifyOptions()) : null;
  if (session) return NextResponse.next();

  const loginUrl = new URL('/login', request.url);
  loginUrl.searchParams.set('redirect', `${pathname}${search}`);
  const response = NextResponse.redirect(loginUrl);
  if (token) response.cookies.delete(SESSION_COOKIE);
  return response;
}

export const config = {
  matcher: [
    '/dashboard/:path*',
    '/brand-card/:path*',
    '/competitors/:path*',
    '/conflicts/:path*',
    '/consent/:path*',
    '/interventions/:path*',
    '/perception/:path*',
    '/report/:path*',
    '/settings/:path*',
    '/onboarding/:path*',
    '/admin/:path*',
  ],
};
