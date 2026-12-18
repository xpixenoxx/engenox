// web/src/lib/auth/session.ts
// Server-only: read the verified session from the cookie and mint the service
// token that the control-plane verifies (HS256, JWT_SECRET, tenant_id claim).

import { cookies } from 'next/headers';
import { SESSION_COOKIE, verifyOptions } from './config';
import { type SessionClaims, signHs256, verifySessionToken } from './token';

export async function getSession(): Promise<SessionClaims | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token, verifyOptions());
}

/** Short-lived service token for server→control-plane calls. tenant_id comes from the verified session. */
export async function mintServiceToken(session: SessionClaims): Promise<string> {
  const secret = process.env.JWT_SECRET ?? '';
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return signHs256(
    { sub: session.sub, tenant_id: session.tenantId, exp: Math.floor(Date.now() / 1000) + 300 },
    secret,
  );
}
