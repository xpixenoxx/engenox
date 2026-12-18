// modules/r2/auth-proxy.js — Cloudflare Worker edge auth proxy (M7 T01).
//
// Validates WorkOS RS256 JWTs via Web Crypto against WORKOS_JWKS_URL, evaluates
// the Cedar policy gate, and forwards requests with canonical X-Tenant-Id header.

function base64UrlToUint8Array(b64url) {
  const padLen = (4 - (b64url.length % 4)) % 4;
  const base64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtJson(b64url) {
  const bytes = base64UrlToUint8Array(b64url);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function verifyWorkosJwtWebCrypto(token, env) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("malformed JWT");
  }
  const [encodedHeader, encodedPayload, encodedSig] = parts;
  const header = decodeJwtJson(encodedHeader);
  const claims = decodeJwtJson(encodedPayload);

  if (header.alg !== "RS256") {
    throw new Error(`unsupported JWT alg: ${String(header.alg)}`);
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === "number" && now >= claims.exp) {
    throw new Error("token expired");
  }
  if (typeof claims.nbf === "number" && now < claims.nbf) {
    throw new Error("token not yet valid");
  }
  if (env.WORKOS_AUDIENCE && claims.aud !== env.WORKOS_AUDIENCE) {
    throw new Error("invalid audience");
  }

  const jwksUrl = env.WORKOS_JWKS_URL || env.WORKOS_JWKS_URI;
  if (!jwksUrl) {
    throw new Error("WORKOS_JWKS_URL not configured");
  }
  const jwksResp = await fetch(jwksUrl, { cf: { cacheTtl: 900, cacheEverything: true } });
  if (!jwksResp.ok) {
    throw new Error(`JWKS fetch failed (${jwksResp.status})`);
  }
  const { keys = [] } = await jwksResp.json();
  const candidates = header.kid
    ? keys.filter((k) => k.kid === header.kid || !k.kid)
    : keys.filter((k) => k.kty === "RSA");

  const data = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const sig = base64UrlToUint8Array(encodedSig);

  for (const jwk of candidates) {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    if (ok) {
      return claims;
    }
  }
  throw new Error("invalid RS256 signature");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cedarEndpoint = env.CEDAR_ENDPOINT || env.CEDAR_DECIDE_URL;
    const gatewayEndpoint = env.CONTROL_PLANE_ORIGIN || env.GATEWAY_ENDPOINT;
    if (!cedarEndpoint || !gatewayEndpoint) {
      return new Response("Worker misconfigured: missing CEDAR_ENDPOINT or CONTROL_PLANE_ORIGIN", {
        status: 500,
      });
    }

    // 1. Extract JWT from Authorization header
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response("Unauthorized: missing Bearer token", { status: 401 });
    }
    const token = authHeader.slice(7).trim();

    // 2. Validate WorkOS RS256 JWT via Web Crypto JWKS
    let claims;
    try {
      claims = await verifyWorkosJwtWebCrypto(token, env);
    } catch (e) {
      return new Response(`Unauthorized: invalid JWT - ${e instanceof Error ? e.message : String(e)}`, {
        status: 401,
      });
    }

    const tenantId = claims.org_id || claims.tenant_id;
    if (!tenantId) {
      return new Response("Unauthorized: missing tenant/org claim", { status: 401 });
    }

    // 3. Cedar authorization: tuple (principal, action, resource)
    const principal = `Tenant::"${tenantId}"`;
    const action = `Action::"${url.pathname.split("/")[1] || "root"}"`;
    const resource = `Resource::"${tenantId}"`;

    const cedarResp = await fetch(cedarEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(env.CEDAR_API_TOKEN ? { Authorization: `Bearer ${env.CEDAR_API_TOKEN}` } : {}),
      },
      body: JSON.stringify({ principal, action, resource, context: { dial: "propose" } }),
    });

    if (!cedarResp.ok) {
      const errText = await cedarResp.text();
      return new Response(`Forbidden: Cedar policy denied - ${errText}`, { status: 403 });
    }

    const { decision } = await cedarResp.json();
    if (decision !== "allow") {
      return new Response("Forbidden: Cedar policy denied", { status: 403 });
    }

    // 4. Proxy upstream with canonical X-Tenant-Id header
    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.set("X-Tenant-Id", tenantId);
    forwardHeaders.set("X-Engenox-Dial", "propose");

    const gatewayReq = new Request(`${gatewayEndpoint.replace(/\/$/, "")}${url.pathname}${url.search}`, {
      method: request.method,
      headers: forwardHeaders,
      body: request.body,
      redirect: "manual",
    });

    return fetch(gatewayReq);
  },
};
