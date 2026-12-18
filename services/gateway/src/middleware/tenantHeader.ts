// tenantHeader.ts — Trusted x-tenant-id header enforcement for internal services (15 §3).
//
// The edge/control-plane sets `x-tenant-id` after validating the caller JWT.
// Downstream services never accept a body tenant_id without a matching trusted header.

import { Code, ConnectError } from "@connectrpc/connect";

export interface HeaderReader {
  get(name: string): string | null | undefined;
}

export function requireTrustedTenant(headers: HeaderReader, bodyTenantId?: string): string {
  const headerTenantId = headers.get("x-tenant-id")?.trim() ?? "";
  if (!headerTenantId) {
    throw new ConnectError("missing trusted x-tenant-id header", Code.Unauthenticated);
  }
  if (bodyTenantId && bodyTenantId !== headerTenantId) {
    throw new ConnectError(
      "tenant_id mismatch between x-tenant-id header and request body",
      Code.PermissionDenied
    );
  }
  return headerTenantId;
}
