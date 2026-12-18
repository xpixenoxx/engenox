// web/src/lib/connect/connect-client.ts
// ConnectRPC client setup for web app - connects to control-plane, gateway, and backend services.

import { createClient, type Client } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { ControlPlaneService } from '@engenox/contracts/service/v1/controlplane';
import { GatewayService } from '@engenox/contracts/service/v1/gateway';

export const CONTROL_PLANE_URL =
  process.env.CONTROL_PLANE_URL ?? process.env.NEXT_PUBLIC_CONTROL_PLANE_URL ?? 'http://localhost:8081';
export const GATEWAY_URL =
  process.env.GATEWAY_URL ?? process.env.NEXT_PUBLIC_GATEWAY_URL ?? 'http://localhost:8080';
export const DECISION_URL = process.env.DECISION_URL ?? 'http://localhost:8082';
export const MEASUREMENT_URL = process.env.MEASUREMENT_URL ?? 'http://localhost:8083';
export const PERCEPTION_URL = process.env.PERCEPTION_URL ?? 'http://localhost:9090';
export const ACTION_URL = process.env.ACTION_URL ?? 'http://localhost:9091';

/**
 * Calls a ConnectRPC unary endpoint using Connect JSON protocol over HTTP.
 */
export async function callConnectJson<TReq, TRes>(
  baseUrl: string,
  servicePath: string,
  method: string,
  body: TReq,
  headers?: Record<string, string>,
): Promise<TRes> {
  const url = `${baseUrl.replace(/\/$/, '')}/${servicePath}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      ...headers,
    },
    body: JSON.stringify(body),
    cache: 'no-store',
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`ConnectRPC ${servicePath}/${method} failed (${res.status}): ${errBody || res.statusText}`);
  }

  return (await res.json()) as TRes;
}

function createTransport(baseUrl: string) {
  return createConnectTransport({
    baseUrl,
    useBinaryFormat: false,
  });
}

// Server-side clients (for Server Components / API routes)
let serverControlPlaneClient: Client<typeof ControlPlaneService> | null = null;
let serverGatewayClient: Client<typeof GatewayService> | null = null;

export function getServerControlPlaneClient() {
  if (!serverControlPlaneClient) {
    serverControlPlaneClient = createClient(
      ControlPlaneService,
      createTransport(CONTROL_PLANE_URL),
    );
  }
  return serverControlPlaneClient;
}

export function getServerGatewayClient() {
  if (!serverGatewayClient) {
    serverGatewayClient = createClient(
      GatewayService,
      createTransport(GATEWAY_URL),
    );
  }
  return serverGatewayClient;
}

// Client-side Transport (for 'use client' components)
let clientTransport: ReturnType<typeof createConnectTransport> | null = null;

function getClientTransport(baseUrl: string) {
  if (!clientTransport) {
    clientTransport = createConnectTransport({
      baseUrl,
      useBinaryFormat: false,
    });
  }
  return clientTransport;
}

let clientControlPlaneClient: Client<typeof ControlPlaneService> | null = null;
let clientGatewayClient: Client<typeof GatewayService> | null = null;

export function getClientControlPlaneClient() {
  if (!clientControlPlaneClient) {
    clientControlPlaneClient = createClient(
      ControlPlaneService,
      getClientTransport(CONTROL_PLANE_URL),
    );
  }
  return clientControlPlaneClient;
}

export function getClientGatewayClient() {
  if (!clientGatewayClient) {
    clientGatewayClient = createClient(
      GatewayService,
      getClientTransport(GATEWAY_URL),
    );
  }
  return clientGatewayClient;
}

export type { ControlPlaneService, GatewayService };
