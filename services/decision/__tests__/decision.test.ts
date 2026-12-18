// __tests__/decision.test.ts — basic import and type checks for decision service.
//
// Cites: 11 §2 + §3 + §4 (Planner + cross-family Critic), 24 §4 (dependency-direction lint).

import { describe, expect, it } from "vitest";
import type { ProposeInterventionsRequest, ProposeInterventionsResponse } from "@engenox/contracts/service/v1/decision";

describe("decision service exports", () => {
  it("has the correct service request/response shapes", () => {
    // Verify type structure exists (compile-time check)
    const _req: ProposeInterventionsRequest = {} as ProposeInterventionsRequest;
    const _resp: ProposeInterventionsResponse = {} as ProposeInterventionsResponse;

    // If we get here, types are correctly re-exported
    expect(_req).toBeDefined();
    expect(_resp).toBeDefined();
  });

  it("serves /health and ConnectRPC DecisionService.GetDecisionTrace over HTTP", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { createClient } = await import("@connectrpc/connect");
    const { createConnectTransport } = await import("@connectrpc/connect-node");
    const { DecisionService, GetDecisionTraceRequestSchema } = await import("@engenox/contracts/service/v1/decision");
    const { createDecisionServer } = await import("../src/index.js");

    const server = createDecisionServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(healthRes.status).toBe(200);

      const transport = createConnectTransport({
        baseUrl: `http://127.0.0.1:${port}`,
        httpVersion: "1.1",
      });
      const client = createClient(
        DecisionService as unknown as Parameters<typeof createClient>[0],
        transport
      ) as unknown as {
        getDecisionTrace: (
          req: unknown,
          opts?: { headers?: Record<string, string> }
        ) => Promise<{ interventions: unknown[] }>;
      };

      const tenantId = "11111111-1111-1111-1111-111111111111";

      // Missing x-tenant-id header must fail with Unauthenticated
      await expect(
        client.getDecisionTrace(
          create(GetDecisionTraceRequestSchema, {
            tenantId,
            traceId: "wire-trace-unauth",
          })
        )
      ).rejects.toMatchObject({ code: 16 }); // Connect Code.Unauthenticated

      // Mismatched x-tenant-id header must fail with PermissionDenied
      await expect(
        client.getDecisionTrace(
          create(GetDecisionTraceRequestSchema, {
            tenantId,
            traceId: "wire-trace-mismatch",
          }),
          { headers: { "x-tenant-id": "22222222-2222-2222-2222-222222222222" } }
        )
      ).rejects.toMatchObject({ code: 7 }); // Connect Code.PermissionDenied

      const resp = await client.getDecisionTrace(
        create(GetDecisionTraceRequestSchema, {
          tenantId,
          traceId: "wire-trace-1",
        }),
        { headers: { "x-tenant-id": tenantId } }
      );
      expect(Array.isArray(resp.interventions)).toBe(true);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("proposeInterventionsHandler fails closed when Critique falls back or returns VETO/UNSPECIFIED", async () => {
    const prevFallback = process.env.GATEWAY_FALLBACK_MODE;
    process.env.GATEWAY_FALLBACK_MODE = "true";
    try {
      const { create } = await import("@bufbuild/protobuf");
      const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
      const { proposeInterventionsHandler } = await import("../src/server/decisionService.js");

      const resp = await proposeInterventionsHandler(
        {
          tenantId: "11111111-1111-1111-1111-111111111111",
          conflictIds: ["conflict-1"],
          brandCard: create(BrandCardSchema, {
            id: "brand-1",
            tenantId: "11111111-1111-1111-1111-111111111111",
            name: "Acme",
          }),
          idempotencyKey: "decision-fail-closed-1",
        },
        "http://127.0.0.1:8080"
      );

      expect(resp.interventions).toEqual([]);
    } finally {
      if (prevFallback === undefined) {
        delete process.env.GATEWAY_FALLBACK_MODE;
      } else {
        process.env.GATEWAY_FALLBACK_MODE = prevFallback;
      }
    }
  });

  it("handles DEMAND_REPLAN, appends to KG, and scopes GetDecisionTrace by tenant", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { timestampFromDate } = await import("@bufbuild/protobuf/wkt");
    const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { InterventionParamsSchema } = await import("@engenox/contracts/entity/v1/intervention");
    const {
      AdjudicateResponseSchema,
      CriticObjectionSchema,
      CriticVerdict,
      CritiqueResponseSchema,
      DraftResponseSchema,
      ModelFamily,
      SeamMetaSchema,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { InMemoryAssertionStore } = await import("@engenox/kg");
    const { proposeInterventionsHandler, getDecisionTraceHandler } = await import(
      "../src/server/decisionService.js"
    );

    const kg = new InMemoryAssertionStore();
    let draftCalls = 0;
    let critiqueCalls = 0;
    const tenantId = "11111111-1111-1111-1111-111111111111";

    const resp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds: ["conflict-perplexity-1"],
        brandCard: create(BrandCardSchema, {
          id: "brand-1",
          tenantId,
          name: "Acme",
        }),
        idempotencyKey: "trace-replan-1",
      },
      "http://127.0.0.1:8080",
      {
        kg,
        callAdjudicate: async () =>
          create(AdjudicateResponseSchema, {
            conflictType: ConflictType.MISSING,
            severity: 0.9,
            explainer: "Missing schema",
          }),
        callDraft: async () => {
          draftCalls++;
          return create(DraftResponseSchema, {
            params: create(InterventionParamsSchema, {
              params: { case: "schemaJsonLd", value: '{"@type":"Organization"}' },
            }),
            schemaValidated: true,
          });
        },
        callCritique: async () => {
          critiqueCalls++;
          if (critiqueCalls === 1) {
            return create(CritiqueResponseSchema, {
              verdict: CriticVerdict.DEMAND_REPLAN,
              criticFamily: ModelFamily.OPENAI,
              objections: [
                create(CriticObjectionSchema, {
                  perturbation: "missing-sameAs",
                  estimatorImpact: "medium",
                  symptom: "Add canonical URL",
                }),
              ],
              meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true }),
            });
          }
          return create(CritiqueResponseSchema, {
            verdict: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
            criticFamily: ModelFamily.OPENAI,
            objections: [],
            meta: create(SeamMetaSchema, {
              status: SeamStatus.OK,
              grounded: true,
              modelId: "gpt-5",
            }),
          });
        },
      }
    );

    expect(draftCalls).toBe(2);
    expect(critiqueCalls).toBe(2);
    expect(resp.interventions).toHaveLength(1);

    const viewRes = kg.view({
      tenantId,
      entityId: `${tenantId}-conflict-perplexity-1-intervention`,
      validAt: timestampFromDate(new Date()),
    });
    expect(viewRes.isOk()).toBe(true);
    if (viewRes.isOk()) {
      expect(viewRes.value).toHaveLength(1);
    }

    const sameTenantTrace = await getDecisionTraceHandler({ tenantId, traceId: "trace-replan-1" });
    expect(sameTenantTrace.interventions).toHaveLength(1);

    const otherTenantTrace = await getDecisionTraceHandler({
      tenantId: "22222222-2222-2222-2222-222222222222",
      traceId: "trace-replan-1",
    });
    expect(otherTenantTrace.interventions).toHaveLength(0);
  });

  it("propagates Draft meta.family as plannerFamily for Groq (OPENAI) vs Gemini (GOOGLE) Critic and skips Critique on Draft FALLBACK", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { InterventionParamsSchema } = await import("@engenox/contracts/entity/v1/intervention");
    const {
      AdjudicateResponseSchema,
      CriticVerdict,
      CritiqueResponseSchema,
      DraftResponseSchema,
      ModelFamily,
      SeamMetaSchema,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { InMemoryAssertionStore } = await import("@engenox/kg");
    const { proposeInterventionsHandler } = await import("../src/server/decisionService.js");

    let seenPlannerFamily: number | undefined;
    const tenantId = "11111111-1111-1111-1111-111111111111";

    const okResp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds: ["conflict-gemini-1"],
        brandCard: create(BrandCardSchema, { id: "brand-1", tenantId, name: "Acme" }),
        idempotencyKey: "trace-cross-family-free",
      },
      "http://127.0.0.1:8080",
      {
        kg: new InMemoryAssertionStore(),
        callAdjudicate: async () =>
          create(AdjudicateResponseSchema, {
            conflictType: ConflictType.MISSING,
            severity: 0.9,
            explainer: "Missing org schema",
            meta: create(SeamMetaSchema, {
              status: SeamStatus.OK,
              grounded: true,
              family: ModelFamily.OPENAI,
              modelId: "groq/llama-3.3-70b-versatile",
            }),
          }),
        callDraft: async () =>
          create(DraftResponseSchema, {
            params: create(InterventionParamsSchema, {
              params: {
                case: "schemaJsonLd",
                value: '{"@context":"https://schema.org","@type":"Organization","name":"Acme"}',
              },
            }),
            schemaValidated: true,
            meta: create(SeamMetaSchema, {
              status: SeamStatus.OK,
              grounded: true,
              family: ModelFamily.OPENAI,
              modelId: "groq/llama-3.3-70b-versatile",
            }),
          }),
        callCritique: async (req) => {
          seenPlannerFamily = req.plannerFamily;
          return create(CritiqueResponseSchema, {
            verdict: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
            criticFamily: ModelFamily.GOOGLE,
            objections: [],
            meta: create(SeamMetaSchema, {
              status: SeamStatus.OK,
              grounded: true,
              family: ModelFamily.GOOGLE,
              modelId: "gemini/gemini-3.8-flash",
            }),
          });
        },
      }
    );

    expect(seenPlannerFamily).toBe(ModelFamily.OPENAI);
    expect(okResp.interventions).toHaveLength(1);
    expect(okResp.interventions[0]?.critiquePassed).toBe(true);

    // When Draft returns FALLBACK, Decision skips Critique rather than burning Critic quota
    let critiqueInvokedOnFallback = false;
    const fbResp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds: ["conflict-fallback-1"],
        brandCard: create(BrandCardSchema, { id: "brand-1", tenantId, name: "Acme" }),
        idempotencyKey: "trace-skip-critique-on-draft-fallback",
      },
      "http://127.0.0.1:8080",
      {
        kg: new InMemoryAssertionStore(),
        callAdjudicate: async () =>
          create(AdjudicateResponseSchema, {
            conflictType: ConflictType.MISSING,
            severity: 0.5,
          }),
        callDraft: async () =>
          create(DraftResponseSchema, {
            schemaValidated: false,
            meta: create(SeamMetaSchema, {
              status: SeamStatus.FALLBACK,
              grounded: false,
              family: ModelFamily.OPENAI,
            }),
          }),
        callCritique: async () => {
          critiqueInvokedOnFallback = true;
          return create(CritiqueResponseSchema, {});
        },
      }
    );

    expect(critiqueInvokedOnFallback).toBe(false);
    expect(fbResp.interventions).toHaveLength(0);
  });

  it("enforces libs/verifier reGroundCritique against same-family Critic, handles persistent DEMAND_REPLAN escalation, and serves /v1/decisions", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { InterventionParamsSchema } = await import("@engenox/contracts/entity/v1/intervention");
    const {
      AdjudicateResponseSchema,
      CriticObjectionSchema,
      CriticVerdict,
      CritiqueResponseSchema,
      DraftResponseSchema,
      ModelFamily,
      SeamMetaSchema,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { InMemoryAssertionStore } = await import("@engenox/kg");
    const { createDecisionServer } = await import("../src/index.js");
    const { listDecisionAudits, proposeInterventionsHandler } = await import(
      "../src/server/decisionService.js"
    );

    const tenantId = "11111111-1111-1111-1111-111111111111";

    // 1. Same-family Critic (OPENAI critiquing OPENAI) MUST be rejected by libs/verifier
    const sameFamilyResp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds: ["conflict-same-family-1"],
        brandCard: create(BrandCardSchema, { id: "bc-1", tenantId }),
        idempotencyKey: "trace-same-family-block",
      },
      "http://127.0.0.1:8080",
      {
        kg: new InMemoryAssertionStore(),
        callAdjudicate: async () =>
          create(AdjudicateResponseSchema, {
            conflictType: ConflictType.MISSING,
            severity: 0.8,
            meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.OPENAI }),
          }),
        callDraft: async () =>
          create(DraftResponseSchema, {
            params: create(InterventionParamsSchema, {
              params: { case: "schemaJsonLd", value: '{"@context":"https://schema.org","@type":"Organization","name":"Acme"}' },
            }),
            schemaValidated: true,
            meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.OPENAI, modelId: "groq/llama-3.3-70b-versatile" }),
          }),
        callCritique: async () =>
          create(CritiqueResponseSchema, {
            verdict: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
            criticFamily: ModelFamily.OPENAI, // Same family breach!
            meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.OPENAI, modelId: "groq/llama-3.3-70b-versatile" }),
          }),
      }
    );
    expect(sameFamilyResp.interventions).toHaveLength(0);
    const sameFamAudit = listDecisionAudits(tenantId, "conflict-same-family-1", 1)[0];
    expect(sameFamAudit?.outcome).toBe("VETOED");
    expect(sameFamAudit?.verifierPassed).toBe(false);
    expect(sameFamAudit?.verifierReason).toContain("critic-same-family");

    // 2. Persistent DEMAND_REPLAN after 1-shot replan escalates cleanly without tiebreaker
    let draftAttempts = 0;
    let critiqueAttempts = 0;
    const escalatedResp = await proposeInterventionsHandler(
      {
        tenantId,
        conflictIds: ["conflict-replan-escalate-1"],
        brandCard: create(BrandCardSchema, { id: "bc-1", tenantId }),
        idempotencyKey: "trace-escalate-1",
      },
      "http://127.0.0.1:8080",
      {
        kg: new InMemoryAssertionStore(),
        callAdjudicate: async () =>
          create(AdjudicateResponseSchema, { conflictType: ConflictType.WRONG, severity: 0.9 }),
        callDraft: async () => {
          draftAttempts++;
          return create(DraftResponseSchema, {
            params: create(InterventionParamsSchema, {
              params: { case: "contentBrief", value: "# Grounded brief without URLs" },
            }),
            schemaValidated: true,
            meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.OPENAI }),
          });
        },
        callCritique: async () => {
          critiqueAttempts++;
          return create(CritiqueResponseSchema, {
            verdict: CriticVerdict.DEMAND_REPLAN,
            criticFamily: ModelFamily.GOOGLE,
            objections: [
              create(CriticObjectionSchema, {
                perturbation: "reindex-lag",
                estimatorImpact: "high",
                symptom: "Missing structured date",
              }),
            ],
            meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.GOOGLE }),
          });
        },
      }
    );
    expect(draftAttempts).toBe(2);
    expect(critiqueAttempts).toBe(2);
    expect(escalatedResp.interventions).toHaveLength(0);
    const escAudit = listDecisionAudits(tenantId, "conflict-replan-escalate-1", 1)[0];
    expect(escAudit?.replanned).toBe(true);
    expect(escAudit?.outcome).toBe("DEMAND_REPLAN_ESCALATED");

    // 3. HTTP /v1/decisions and /v1/decisions/propose enforce X-Tenant-Id and return tenant-scoped audits
    const server = createDecisionServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/v1/decisions`);
      expect(unauth.status).toBe(401);

      const authRes = await fetch(`http://127.0.0.1:${port}/v1/decisions?limit=10`, {
        headers: { "X-Tenant-Id": tenantId },
      });
      expect(authRes.status).toBe(200);
      const authJson = (await authRes.json()) as { count: number; decisions: unknown[] };
      expect(authJson.count).toBeGreaterThanOrEqual(2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("reads conflict context from libs/kg without making cross-service HTTP calls to Perception", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { timestampFromDate } = await import("@bufbuild/protobuf/wkt");
    const { AssertedNodeSchema, EntityType, ProvenanceRefSchema, ProvenanceSourceType, TimeIntervalSchema } = await import("@engenox/contracts/entity/v1");
    const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { InterventionParamsSchema } = await import("@engenox/contracts/entity/v1/intervention");
    const {
      AdjudicateResponseSchema,
      CriticVerdict,
      CritiqueResponseSchema,
      DraftResponseSchema,
      ModelFamily,
      SeamMetaSchema,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { InMemoryAssertionStore } = await import("@engenox/kg");
    const { proposeInterventionsHandler } = await import("../src/server/decisionService.js");

    const kg = new InMemoryAssertionStore();
    const tenantId = "33333333-3333-3333-3333-333333333333";
    const nowSec = BigInt(Math.floor(Date.now() / 1000) - 60);
    kg.append(
      create(AssertedNodeSchema, {
        id: "conf-kg-1",
        tenantId,
        entityType: EntityType.KNOWLEDGE_CONFLICT,
        validTime: create(TimeIntervalSchema, { start: timestampFromDate(new Date(Number(nowSec) * 1000)) }),
        txTime: create(TimeIntervalSchema, { start: timestampFromDate(new Date(Number(nowSec) * 1000)) }),
        provenance: create(ProvenanceRefSchema, {
          sourceType: ProvenanceSourceType.PROBE_SAMPLE,
          sourceId: "What does Acme build?",
          extractedBy: "PERPLEXITY@extract.v3",
        }),
      })
    );

    const originalFetch = globalThis.fetch;
    let perceptionFetchCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes(":9090")) {
        perceptionFetchCount += 1;
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const resp = await proposeInterventionsHandler(
        {
          tenantId,
          conflictIds: ["conf-kg-1"],
          brandCard: create(BrandCardSchema, { id: "brand-kg", tenantId, name: "Acme" }),
          idempotencyKey: "kg-boundary-1",
        },
        "http://127.0.0.1:8080",
        {
          kg,
          callAdjudicate: async () =>
            create(AdjudicateResponseSchema, {
              conflictType: ConflictType.MISSING,
              meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.ANTHROPIC }),
            }),
          callDraft: async () =>
            create(DraftResponseSchema, {
              params: create(InterventionParamsSchema, {
                params: { case: "schemaJsonLd", value: '{"@context":"https://schema.org","@type":"Organization","name":"Acme"}' },
              }),
              schemaValidated: true,
              meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.ANTHROPIC }),
            }),
          callCritique: async () =>
            create(CritiqueResponseSchema, {
              verdict: CriticVerdict.ACCEPT_WITH_RESERVATIONS,
              criticFamily: ModelFamily.GOOGLE,
              meta: create(SeamMetaSchema, { status: SeamStatus.OK, grounded: true, family: ModelFamily.GOOGLE }),
            }),
        }
      );
      expect(perceptionFetchCount).toBe(0);
      expect(resp.interventions).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});