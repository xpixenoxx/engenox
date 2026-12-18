// client/perceptionClient.ts — ConnectRPC client wrapper for PerceptionService.
//
// Uses the generated @engenox/contracts ConnectRPC client to call
// PerceptionService.ProbeSurface and Assert.
//
// M3-thin: real gRPC client calling the perception service with fallback for dev.
// M4-thicken: retry, timeout, and observability enhancements.

import { create } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { PerceptionService } from "@engenox/contracts/service/v1/perception";
import type { ProbeSurfaceResponse, AssertResponse } from "@engenox/contracts/service/v1/perception";
import { ProbeSurfaceResponseSchema, AssertResponseSchema } from "@engenox/contracts/service/v1/perception";
// Assertion is in event/v1, not entity/v1/surface
import type { Assertion } from "@engenox/contracts/event/v1";

const PERCEPTION_URL = process.env.PERCEPTION_URL ?? "http://localhost:9090";

const transport = createConnectTransport({
  baseUrl: PERCEPTION_URL,
  httpVersion: "1.1",
});

interface TemporalPerceptionRpcClient {
  probeSurface(
    req: { tenantId: string; surface: number; idempotencyKey: string },
    opts?: { headers?: Record<string, string> },
  ): Promise<ProbeSurfaceResponse>;
  assert(
    req: { node: Record<string, unknown>; idempotencyKey: string },
    opts?: { headers?: Record<string, string> },
  ): Promise<{ eventId: string }>;
}

export const perceptionClient = createClient(
  PerceptionService as unknown as Parameters<typeof createClient>[0],
  transport,
) as unknown as TemporalPerceptionRpcClient;

export interface ProbeSurfaceInput {
  tenantId: string;
  surface: number; // Surface enum
  idempotencyKey: string;
}

export async function probeSurface(input: ProbeSurfaceInput): Promise<ProbeSurfaceResponse> {
  if (!input.tenantId) throw new Error("NO TENANT ID in probeSurface");
  try {
    const response = await perceptionClient.probeSurface(
      {
        tenantId: input.tenantId,
        surface: input.surface,
        idempotencyKey: input.idempotencyKey,
      },
      { headers: { "x-tenant-id": input.tenantId } },
    );
    // Ensure assertions array exists
    return { ...response, assertions: response?.assertions ?? [] };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(`[${input.idempotencyKey}] Perception service unavailable, using fallback:`, error);
      // M3-thin fallback: return synthetic assertions for validation
      const fallbackObj = {
        assertions: [
          {
            subjectId: `${input.tenantId}-entity-brand`,
            predicate: "hasAttribute",
            object: { case: "objectLiteral", value: "test value" },
            surfaceId: "surface-1",
            confidence: 0.8,
            extractedAt: new Date().toISOString(),
          },
        ],
        gscResponseId: `fallback-${input.idempotencyKey}`,
        probedAt: new Date().toISOString(),
      };
      return fallbackObj as unknown as ProbeSurfaceResponse;
    }
    throw error;
  }
}

export interface AssertNodeInput {
  node: { /* AssertedNode */ };
  idempotencyKey: string;
}

export interface RichProbeObservation {
  id: string;
  cycleId?: string;
  surface: string;
  providerMode: string;
  query: string;
  answerSnippet: string;
  cited: boolean;
  brandDomainCited: boolean;
  citedSources: string[];
  matchedTerms?: string[];
  stance: "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "MISREPRESENTED" | "OMITTED" | string;
  entityResolved?: boolean;
  stanceReason?: string;
  stanceDistribution?: Record<string, number>;
  sampleCount: number;
  citationCount: number;
  confidence: number;
  ciLower: number;
  ciUpper: number;
  assertionsFound: number;
  consentStatus?: string;
  identificationStrategy?: string;
  extractStatus?: string;
  extractModelId?: string;
  extractGrounded?: boolean;
  kgNodeIds?: string[];
  conflictId?: string;
  conflictType?: string;
  latencyMs: number;
  observedAt: string;
}

export interface RunRichSurfaceProbeInput {
  tenantId: string;
  cycleId?: string;
  surface: string;
  query: string;
  brandName: string;
  brandWebsite: string;
  brandDescription?: string;
  brandIndustry?: string;
  brandFounded?: string;
  brandHq?: string;
  brandFounders?: string[];
  competitors?: string[];
  samples?: number;
}

/**
 * Calls Perception's /v1/probes endpoint with explicit Brand Card context
 * (brandName, brandWebsite, buyer query, and Free-tier-safe sample count).
 */
export async function runRichSurfaceProbe(
  input: RunRichSurfaceProbeInput,
): Promise<{ observations: RichProbeObservation[] }> {
  if (!input.tenantId) {
    throw new Error("NO TENANT ID in runRichSurfaceProbe");
  }

  const resp = await fetch(`${PERCEPTION_URL}/v1/probes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Tenant-Id": input.tenantId,
    },
    body: JSON.stringify({
      surface: input.surface,
      ...(input.cycleId ? { cycleId: input.cycleId } : {}),
      query: input.query,
      brandName: input.brandName,
      brandWebsite: input.brandWebsite,
      ...(input.brandDescription ? { brandDescription: input.brandDescription } : {}),
      ...(input.brandIndustry ? { brandIndustry: input.brandIndustry } : {}),
      ...(input.brandFounded ? { brandFounded: input.brandFounded } : {}),
      ...(input.brandHq ? { brandHq: input.brandHq } : {}),
      ...(input.brandFounders && input.brandFounders.length > 0
        ? { brandFounders: input.brandFounders }
        : {}),
      ...(input.competitors && input.competitors.length > 0
        ? { competitors: input.competitors }
        : {}),
      samples: input.samples ?? 1,
    }),
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => "");
    throw new Error(`Perception /v1/probes (${input.surface}) returned HTTP ${resp.status}: ${errBody.slice(0, 240)}`);
  }

  const data = (await resp.json()) as { observations?: RichProbeObservation[] };
  return { observations: Array.isArray(data.observations) ? data.observations : [] };
}

export interface WebsiteCrawlSummary {
  score?: {
    overall?: number;
    crawlability?: number;
    structuredData?: number;
    metadata?: number;
    technicalHealth?: number;
  };
  robots?: {
    found?: boolean;
    botAccess?: Array<{ bot?: string; allowed?: boolean; matchedRule?: string }>;
  };
  llmsTxt?: {
    found?: boolean;
    soft404?: boolean;
  };
  pages?: Array<{
    url?: string;
    finalUrl?: string;
    statusCode?: number;
    jsonLdTypes?: string[];
    noIndex?: boolean;
  }>;
  findings?: Array<{
    code?: string;
    severity?: string;
    conflictType?: string;
    title?: string;
    detail?: string;
  }>;
}

/**
 * Calls Perception's /v1/crawl AI-Readiness Website Crawler with explicit tenant header.
 */
export async function runWebsiteCrawl(input: {
  tenantId: string;
  url: string;
  maxPages?: number;
  maxDepth?: number;
}): Promise<WebsiteCrawlSummary> {
  if (!input.tenantId) {
    throw new Error("NO TENANT ID in runWebsiteCrawl");
  }

  const resp = await fetch(`${PERCEPTION_URL}/v1/crawl`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Tenant-Id": input.tenantId,
    },
    body: JSON.stringify({
      url: input.url,
      maxPages: input.maxPages ?? 5,
      maxDepth: input.maxDepth ?? 1,
      concurrency: 3,
    }),
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => "");
    throw new Error(
      `Perception /v1/crawl returned HTTP ${resp.status}: ${errBody.slice(0, 240)}`,
    );
  }

  return (await resp.json()) as WebsiteCrawlSummary;
}

export async function assertNode(input: AssertNodeInput): Promise<{ eventId: string }> {
  try {
    const nodeTenantId = (input.node as { tenantId?: string })?.tenantId ?? "";
    const response = await perceptionClient.assert(
      {
        node: input.node as Record<string, unknown>,
        idempotencyKey: input.idempotencyKey,
      },
      nodeTenantId ? { headers: { "x-tenant-id": nodeTenantId } } : undefined,
    );
    return { eventId: response.eventId };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(`[${input.idempotencyKey}] Perception service unavailable, using fallback:`, error);
      return { eventId: `fallback-${input.idempotencyKey}` };
    }
    throw error;
  }
}