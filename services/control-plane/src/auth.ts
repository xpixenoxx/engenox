// auth.ts — Verified HS256 & WorkOS RS256 JWKS JWT / tenant extraction for the control-plane edge (15 §3).
//
// Client-supplied tenant_id is NEVER trusted on its own: the control-plane validates
// the caller's JWT signature (HS256 shared secret OR WorkOS RS256 JWKS) and derives
// tenant_id from the verified claims.

import {
  createHmac,
  createPublicKey,
  verify as cryptoVerify,
  timingSafeEqual,
} from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";

export interface VerifiedTenantContext {
  tenantId: string;
  subject: string;
}

export interface JwkKey {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  [prop: string]: unknown;
}

export interface VerifyTenantOptions {
  jwksProvider?: () => Promise<readonly JwkKey[]>;
  nowSeconds?: number;
}

const JWKS_CACHE_TTL_MS = 15 * 60 * 1000;
let cachedJwks: { url: string; keys: readonly JwkKey[]; fetchedAt: number } | null = null;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

function resolveWorkosJwksUrl(): string {
  const explicit = process.env.WORKOS_JWKS_URL?.trim();
  if (explicit) return explicit;
  const clientId = process.env.WORKOS_CLIENT_ID?.trim();
  if (clientId) return `https://api.workos.com/sso/jwks/${clientId}`;
  return "";
}

async function fetchWorkosJwks(): Promise<readonly JwkKey[]> {
  const url = resolveWorkosJwksUrl();
  if (!url) {
    throw new ConnectError("WORKOS_JWKS_URL or WORKOS_CLIENT_ID is not configured for RS256 JWTs", Code.FailedPrecondition);
  }
  const now = Date.now();
  if (cachedJwks && cachedJwks.url === url && now - cachedJwks.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cachedJwks.keys;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new ConnectError(`failed to fetch WorkOS JWKS (${res.status})`, Code.Unavailable);
  }
  const body = (await res.json()) as { keys?: readonly JwkKey[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  cachedJwks = { url, keys, fetchedAt: now };
  return keys;
}

/**
 * Signs an HS256 JWT payload with the given secret.
 * Used by local dev callers and automated tests.
 */
export function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

/**
 * Verifies an incoming Authorization: Bearer <jwt> header (HS256 or WorkOS RS256 JWKS)
 * and extracts the tenantId.
 * Throws ConnectError(Unauthenticated) when missing/invalid/expired, or
 * ConnectError(PermissionDenied) if requestTenantId disagrees with the JWT claim.
 */
export async function verifyRequestTenant(
  headers: Headers,
  requestTenantId?: string,
  options?: VerifyTenantOptions,
): Promise<VerifiedTenantContext> {
  const authHeader = headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  if (!token) {
    throw new ConnectError("missing or invalid Authorization bearer token", Code.Unauthenticated);
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new ConnectError("malformed JWT token", Code.Unauthenticated);
  }

  const encodedHeader = parts[0];
  const encodedPayload = parts[1];
  const encodedSig = parts[2];
  if (!encodedHeader || !encodedPayload || !encodedSig) {
    throw new ConnectError("malformed JWT token", Code.Unauthenticated);
  }

  let parsedHeader: { alg?: unknown; kid?: unknown };
  let parsedPayload: Record<string, unknown>;
  try {
    parsedHeader = JSON.parse(base64UrlDecode(encodedHeader).toString("utf8")) as {
      alg?: unknown;
      kid?: unknown;
    };
    parsedPayload = JSON.parse(base64UrlDecode(encodedPayload).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new ConnectError("invalid JWT encoding", Code.Unauthenticated);
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const actualSig = base64UrlDecode(encodedSig);

  if (parsedHeader.alg === "HS256") {
    const secret = process.env.JWT_SECRET ?? process.env.WORKOS_JWT_SECRET ?? "";
    if (!secret) {
      throw new ConnectError("JWT_SECRET is not configured", Code.FailedPrecondition);
    }
    const expectedSig = createHmac("sha256", secret).update(signingInput).digest();
    if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
      throw new ConnectError("invalid JWT signature", Code.Unauthenticated);
    }
  } else if (parsedHeader.alg === "RS256") {
    const keys = options?.jwksProvider ? await options.jwksProvider() : await fetchWorkosJwks();
    const kid = typeof parsedHeader.kid === "string" ? parsedHeader.kid : "";
    const candidates = kid
      ? keys.filter((k) => k.kid === kid || !k.kid)
      : keys.filter((k) => k.kty === "RSA");

    let verified = false;
    for (const jwk of candidates) {
      try {
        const pubKey = createPublicKey({ key: jwk, format: "jwk" });
        if (cryptoVerify("RSA-SHA256", Buffer.from(signingInput), pubKey, actualSig)) {
          verified = true;
          break;
        }
      } catch {
        // Try next candidate JWK
      }
    }
    if (!verified) {
      throw new ConnectError("invalid RS256 JWT signature", Code.Unauthenticated);
    }
  } else {
    throw new ConnectError("unsupported JWT algorithm", Code.Unauthenticated);
  }

  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof parsedPayload.exp === "number" && nowSec >= parsedPayload.exp) {
    throw new ConnectError("JWT token expired", Code.Unauthenticated);
  }
  if (typeof parsedPayload.nbf === "number" && nowSec < parsedPayload.nbf) {
    throw new ConnectError("JWT token not yet valid", Code.Unauthenticated);
  }

  const rawTenant = parsedPayload.tenant_id ?? parsedPayload.org_id ?? parsedPayload.tenantId;
  const tenantId = typeof rawTenant === "string" ? rawTenant.trim() : "";
  if (!tenantId) {
    throw new ConnectError("JWT missing tenant_id claim", Code.Unauthenticated);
  }

  if (requestTenantId && requestTenantId !== tenantId) {
    throw new ConnectError("request tenant_id does not match authenticated JWT tenant", Code.PermissionDenied);
  }

  const subject = typeof parsedPayload.sub === "string" && parsedPayload.sub ? parsedPayload.sub : "unknown";
  return { tenantId, subject };
}
