// web/src/lib/auth/token.ts
// Session-token helpers built ONLY on Web Crypto so they run in both the Edge
// middleware and Node route handlers.
//
//  - HS256 : local dev sessions + the service token the control-plane verifies
//            (same JWT_SECRET contract as services/control-plane/src/auth.ts).
//  - RS256 : WorkOS access tokens, verified against the WorkOS JWKS.
//
// tenant_id is NEVER taken from the browser; it is derived from verified claims.

export interface SessionClaims {
  sub: string;
  tenantId: string;
  email?: string;
  name?: string;
  exp?: number;
}

const encoder = new TextEncoder();

function b64urlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (input.length % 4)) % 4);
  const b64 = (input + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function strToB64url(s: string): string {
  return bytesToB64url(encoder.encode(s));
}

async function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

export async function signHs256(payload: Record<string, unknown>, secret: string): Promise<string> {
  const head = strToB64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = strToB64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${bytesToB64url(new Uint8Array(sig))}`;
}

interface Jwk {
  kid?: string;
  [k: string]: unknown;
}

export interface VerifyOptions {
  hs256Secret?: string | undefined;
  /** Resolver for RS256 keys (WorkOS JWKS); omitted in dev. */
  getJwk?: ((kid: string) => Promise<Jwk | undefined>) | undefined;
  now?: number | undefined;
}

function claimsFrom(payload: Record<string, unknown>): SessionClaims | null {
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const rawTenant = payload.tenant_id ?? payload.org_id ?? payload.tenantId;
  const tenantId = typeof rawTenant === 'string' ? rawTenant : '';
  if (!sub || !tenantId) return null;
  const claims: SessionClaims = { sub, tenantId };
  if (typeof payload.email === 'string') claims.email = payload.email;
  if (typeof payload.name === 'string') claims.name = payload.name;
  if (typeof payload.exp === 'number') claims.exp = payload.exp;
  return claims;
}

/** Returns verified claims or null. Never throws on bad input. */
export async function verifySessionToken(token: string, opts: VerifyOptions): Promise<SessionClaims | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h))) as { alg?: string; kid?: string };
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p))) as Record<string, unknown>;
    const signingInput = encoder.encode(`${h}.${p}`);
    const sig = b64urlToBytes(s);

    let ok = false;
    if (header.alg === 'HS256' && opts.hs256Secret) {
      ok = await crypto.subtle.verify('HMAC', await hmacKey(opts.hs256Secret, 'verify'), sig, signingInput);
    } else if (header.alg === 'RS256' && opts.getJwk && header.kid) {
      const jwk = await opts.getJwk(header.kid);
      if (!jwk) return null;
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk as JsonWebKey,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signingInput);
    }
    if (!ok) return null;

    const now = opts.now ?? Math.floor(Date.now() / 1000);
    if (typeof payload.exp === 'number' && now >= payload.exp) return null;
    return claimsFrom(payload);
  } catch {
    return null;
  }
}

/**
 * Open-redirect guard: only same-origin relative paths are allowed.
 * Rejects absolute URLs, protocol-relative (//evil), backslash tricks and /api/auth loops.
 */
export function safeRedirectPath(input: string | null | undefined, fallback = '/dashboard'): string {
  if (!input) return fallback;
  if (!input.startsWith('/')) return fallback;
  if (input.startsWith('//') || input.includes('\\')) return fallback;
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) <= 31) return fallback;
  }
  if (input.startsWith('/api/auth')) return fallback;
  return input;
}
