// client/perceptionClient.ts — ConnectRPC client for PerceptionService.
//
// The control-plane (and Temporal activities) call PerceptionService via this client.
// Generated from contracts/proto/engenox/service/v1/service.proto.

import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { PerceptionService } from "@engenox/contracts/service/v1/perception";

const PERCEPTION_URL = process.env.PERCEPTION_URL ?? "http://localhost:9090";

const transport = createConnectTransport({
  baseUrl: PERCEPTION_URL,
  httpVersion: "1.1",
});

interface PerceptionRpcClient {
  probeSurface(input: { tenantId: string; surface: number; idempotencyKey: string }): Promise<unknown>;
  assert(input: { node: Record<string, unknown>; idempotencyKey: string }): Promise<unknown>;
}

export const perceptionClient = createClient(
  PerceptionService as unknown as Parameters<typeof createClient>[0],
  transport,
) as unknown as PerceptionRpcClient;

// Helper to call ProbeSurface
export async function probeSurface(input: {
  tenantId: string;
  surface: number; // Surface enum
  idempotencyKey: string;
}) {
  return perceptionClient.probeSurface({
    tenantId: input.tenantId,
    surface: input.surface,
    idempotencyKey: input.idempotencyKey,
  });
}

// Helper to call Assert (direct KG write)
export async function assertNode(input: {
  node: Record<string, unknown>; // AssertedNode
  idempotencyKey: string;
}) {
  return perceptionClient.assert({
    node: input.node,
    idempotencyKey: input.idempotencyKey,
  });
}