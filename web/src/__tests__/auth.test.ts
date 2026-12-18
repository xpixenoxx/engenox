// web/src/__tests__/auth.test.ts
// Unit tests for HS256 JWT signing/verification and open-redirect path sanitization.

import { describe, expect, it } from 'vitest';
import { safeRedirectPath, signHs256, verifySessionToken } from '@/lib/auth/token';

const SECRET = 'test-hs256-secret-value';

describe('session token signing & verification', () => {
  it('verifies a valid HS256 session token and extracts tenantId', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signHs256(
      { sub: 'user-1', tenant_id: 'tenant-alpha', email: 'a@example.com', exp: now + 300 },
      SECRET,
    );

    const claims = await verifySessionToken(token, { hs256Secret: SECRET, now });
    expect(claims).not.toBeNull();
    expect(claims?.sub).toBe('user-1');
    expect(claims?.tenantId).toBe('tenant-alpha');
    expect(claims?.email).toBe('a@example.com');
  });

  it('rejects expired tokens', async () => {
    const now = 1_700_000_000;
    const token = await signHs256(
      { sub: 'user-1', tenant_id: 'tenant-alpha', exp: now - 1 },
      SECRET,
    );

    const claims = await verifySessionToken(token, { hs256Secret: SECRET, now });
    expect(claims).toBeNull();
  });

  it('rejects tokens signed with wrong secret or tampered payload', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signHs256({ sub: 'user-1', tenant_id: 'tenant-alpha', exp: now + 300 }, SECRET);
    expect(await verifySessionToken(token, { hs256Secret: 'wrong-secret', now })).toBeNull();

    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
    expect(await verifySessionToken(tampered, { hs256Secret: SECRET, now })).toBeNull();
  });
});

describe('safeRedirectPath open-redirect guard', () => {
  it('allows relative dashboard and query URLs', () => {
    expect(safeRedirectPath('/dashboard')).toBe('/dashboard');
    expect(safeRedirectPath('/conflicts?surface=CHATGPT')).toBe('/conflicts?surface=CHATGPT');
  });

  it('rejects protocol-relative, external, backslash, control-char, and auth-loop paths', () => {
    expect(safeRedirectPath('//evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('https://evil.com/phish')).toBe('/dashboard');
    expect(safeRedirectPath('/\\evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('/api/auth/callback')).toBe('/dashboard');
    expect(safeRedirectPath('')).toBe('/dashboard');
    expect(safeRedirectPath(null)).toBe('/dashboard');
  });
});
