// client/decisionClient.ts — ConnectRPC client wrapper for DecisionService.
//
// Uses the generated @engenox/contracts ConnectRPC client to call
// DecisionService.ProposeInterventions and GetDecisionTrace.
//
// M3-thin: real gRPC client calling the decision service with fallback for dev.
// M4-thicken: retry, timeout, and observability enhancements.

import { create, fromJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { DecisionService } from "@engenox/contracts/service/v1/decision";
import type { ProposeInterventionsResponse, ProposedIntervention } from "@engenox/contracts/service/v1/decision";
import type { BrandCard } from "@engenox/contracts/entity/v1/brand";
import { BrandCardSchema } from "@engenox/contracts/entity/v1/brand";

const DECISION_URL = process.env.DECISION_URL ?? "http://localhost:8082";

const transport = createConnectTransport({
  baseUrl: DECISION_URL,
  httpVersion: "1.1",
});

interface TemporalDecisionRpcClient {
  proposeInterventions(
    req: { tenantId: string; conflictIds: string[]; brandCard: BrandCard; idempotencyKey: string },
    opts?: { headers?: Record<string, string> },
  ): Promise<{ interventions: ProposedIntervention[]; traceId: string }>;
  getDecisionTrace(
    req: { tenantId: string; traceId: string },
    opts?: { headers?: Record<string, string> },
  ): Promise<{ interventions: ProposedIntervention[] }>;
}

export const decisionClient = createClient(
  DecisionService as unknown as Parameters<typeof createClient>[0],
  transport,
) as unknown as TemporalDecisionRpcClient;

export interface ProposeInterventionsInput {
  tenantId: string;
  conflictIds: string[];
  brandCard: JsonObject | Record<string, unknown>; // Plain JSON from workflow
  idempotencyKey: string;
}

export interface ProposeInterventionsOutput {
  interventions: ProposedIntervention[];
  traceId: string;
}

export async function proposeInterventions(input: ProposeInterventionsInput): Promise<ProposeInterventionsOutput> {
  try {
    // Convert plain JSON back to protobuf message for gRPC call
    const brandCardProto = fromJson(BrandCardSchema, input.brandCard as JsonValue);
    const response = await decisionClient.proposeInterventions(
      {
        tenantId: input.tenantId,
        conflictIds: input.conflictIds,
        brandCard: brandCardProto,
        idempotencyKey: input.idempotencyKey,
      },
      { headers: { "x-tenant-id": input.tenantId } },
    );
    return {
      interventions: response.interventions,
      traceId: response.traceId,
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(`[${input.idempotencyKey}] Decision service unavailable, using fallback:`, error);
      // M3-thin fallback: return synthetic intervention that passes critique
      return {
        interventions: [{
          conflictId: input.conflictIds[0] ?? "default-conflict",
          interventionType: 1, // CONTENT_UPDATE
          params: { case: "contentUpdateParams", value: { targetSelector: "h1", suggestedHtml: "Fallback title" } },
          critiquePassed: true,
          dialSetting: 1, // PROPOSE
          idempotencyKey: input.idempotencyKey,
        } as unknown as ProposedIntervention],
        traceId: `fallback-${input.idempotencyKey}`,
      };
    }
    throw error;
  }
}

export interface GetDecisionTraceInput {
  tenantId: string;
  traceId: string;
}

export async function getDecisionTrace(input: GetDecisionTraceInput): Promise<{ interventions: ProposedIntervention[] }> {
  try {
    const response = await decisionClient.getDecisionTrace(
      {
        tenantId: input.tenantId,
        traceId: input.traceId,
      },
      { headers: { "x-tenant-id": input.tenantId } },
    );
    return { interventions: response.interventions };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(`[${input.traceId}] Decision service unavailable, using fallback:`, error);
      return { interventions: [] };
    }
    throw error;
  }
}