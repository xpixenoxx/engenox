// web/src/lib/auth/config.ts
// Auth mode + WorkOS JWKS cache (Edge + Node safe).

import type { VerifyOptions } from './token';

export const SESSION_COOKIE = 'wos_session';

/** Local dev mode: no real WorkOS credentials AND not production. */
export function isDevAuth(): boolean {
  const key = process.env.WORKOS_API_KEY ?? '';
  return process.env.NODE_ENV !== 'production' && (key === '' || key === 'mock');
}

export const DEV_TENANT_ID = process.env.DEV_TENANT_ID ?? '967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a';

let jwksCache: { fetchedAt: number; keys: Array<{ kid?: string; [k: string]: unknown }> } | null = null;

async function getWorkosJwk(kid: string) {
  const clientId = process.env.WORKOS_CLIENT_ID ?? '';
  const now = Date.now();
  if (!jwksCache || now - jwksCache.fetchedAt > 10 * 60 * 1000 || !jwksCache.keys.some((k) => k.kid === kid)) {
    const res = await fetch(`https://api.workos.com/sso/jwks/${clientId}`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { keys?: Array<{ kid?: string; [k: string]: unknown }> };
    jwksCache = { fetchedAt: now, keys: body.keys ?? [] };
  }
  return jwksCache.keys.find((k) => k.kid === kid);
}

export function verifyOptions(): VerifyOptions {
  const secret = process.env.JWT_SECRET ?? '';
  if (isDevAuth()) {
    return { hs256Secret: secret || undefined };
  }
  return { getJwk: getWorkosJwk };
}
