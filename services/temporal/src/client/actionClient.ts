// client/actionClient.ts — ConnectRPC client wrapper for ActionService.
//
// Calls ActionService.ProposeIntervention with trusted x-tenant-id header
// and typed IdempotencyKey (CLAUDE.md §8).

import { create } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import type { InterventionParams } from "@engenox/contracts/entity/v1/intervention";
import {
  ActionService,
  DialDecision,
  ProposeInterventionRequestSchema,
} from "@engenox/contracts/service/v1/action";

const ACTION_URL = process.env.ACTION_URL ?? "http://localhost:9091";

const transport = createConnectTransport({
  baseUrl: ACTION_URL,
  httpVersion: "1.1",
});

interface ActionRpcClient {
  proposeIntervention(
    request: unknown,
    opts?: { headers?: Record<string, string> },
  ): Promise<{ proposalId?: string; prUrl?: string; dialDecision?: number; diffReview?: { blocked?: boolean } }>;
  rollbackProposal(
    request: unknown,
    opts?: { headers?: Record<string, string> },
  ): Promise<{ rolledBack?: boolean; auditPrUrl?: string; rollbackHash?: string }>;
}

export const actionClient = createClient(
  ActionService as unknown as Parameters<typeof createClient>[0],
  transport,
) as unknown as ActionRpcClient;

export interface ProposeInterventionInput {
  tenantId: string;
  conflictId: string;
  params: InterventionParams;
  idempotencyKey: string;
  githubRepo: string;
  baseBranch?: string;
}

export interface ProposeInterventionOutput {
  proposalId: string;
  prUrl: string;
  dialDecision: number;
  blocked: boolean;
}

export async function proposeIntervention(
  input: ProposeInterventionInput
): Promise<ProposeInterventionOutput> {
  const request = create(ProposeInterventionRequestSchema, {
    tenantId: input.tenantId,
    conflictId: input.conflictId,
    params: input.params,
    idempotencyKey: input.idempotencyKey,
    githubRepo: input.githubRepo,
    baseBranch: input.baseBranch ?? "main",
  });

  try {
    const resp = await actionClient.proposeIntervention(request, {
      headers: { "x-tenant-id": input.tenantId },
    });
    return {
      proposalId: resp.proposalId ?? "",
      prUrl: resp.prUrl ?? "",
      dialDecision: Number(resp.dialDecision ?? DialDecision.PROPOSE),
      blocked: Boolean(resp.diffReview?.blocked),
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(`[${input.idempotencyKey}] ActionService unavailable, using fallback:`, error);
      return {
        proposalId: `${input.tenantId}-${input.conflictId}-proposal-fallback`,
        prUrl: "",
        dialDecision: DialDecision.PROPOSE,
        blocked: false,
      };
    }
    throw error;
  }
}

export interface RollbackProposalInput {
  tenantId: string;
  proposalId: string;
  reason: string;
  idempotencyKey: string;
}

export interface RollbackProposalOutput {
  executed: boolean;
  alreadyRolledBack: boolean;
  dialDemoted: boolean;
  rollbackHashApplied?: string;
  rollbackPrUrl?: string;
}

export async function rollbackProposal(
  input: RollbackProposalInput
): Promise<RollbackProposalOutput> {
  const response = await fetch(
    `${ACTION_URL}/v1/proposals/${encodeURIComponent(input.proposalId)}/rollback`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Tenant-Id": input.tenantId,
        "Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify({ reason: input.reason }),
    }
  );
  if (!response.ok) {
    throw new Error(`Action rollback HTTP ${response.status}: ${response.statusText}`);
  }
  const data = (await response.json()) as {
    alreadyRolledBack?: boolean;
    dialDemoted?: boolean;
    rollbackHashApplied?: string;
    proposal?: { rollbackPrUrl?: string };
  };
  return {
    executed: true,
    alreadyRolledBack: Boolean(data.alreadyRolledBack),
    dialDemoted: Boolean(data.dialDemoted ?? true),
    ...(data.rollbackHashApplied ? { rollbackHashApplied: data.rollbackHashApplied } : {}),
    ...(data.proposal?.rollbackPrUrl ? { rollbackPrUrl: data.proposal.rollbackPrUrl } : {}),
  };
}
