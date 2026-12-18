// __tests__/gateway.test.ts — minimal gateway seam tests (M2-thin).
//
// Tests the candor floor invariants: verifier-reject on Extract hallucinations,
// cross-family Critic invariant, FALLBACK status is always rendered (never silent).
//
// Cites: 11 §2c (re-grounding), §2d (budget), §3 (seams), §4 (cross-family),
//        §6 (FALLBACK candor), 26 §6 (candor floor), CLAUDE.md §8 (watchdog).

import { describe, it, expect } from "vitest";
import type { CritiqueResponse } from "@engenox/contracts/service/v1/gateway";
import { reGroundExtract, reGroundCritique, reGroundHypothesis } from "@engenox/verifier/verifier";
import type { LiteLLMClient } from "../src/client/litellm.js";

describe("Verifier re-grounding tests (independent second opinion)", () => {
  it("reGroundExtract passes valid assertions", () => {
    const result = reGroundExtract({
      assertions: [
        { subjectId: "brand-A", predicate: "competes_with", object: { case: "objectId", value: "brand-B" } }
      ],
      mentions: [],
    }, ["brand-A", "brand-B"]);

    expect(result.isOk()).toBe(true);
  });

  it("reGroundExtract rejects hallucinated subject_id", () => {
    const result = reGroundExtract({
      assertions: [
        { subjectId: "brand-Z", predicate: "competes_with", object: { case: "objectId", value: "brand-B" } }
      ],
      mentions: [],
    }, ["brand-A", "brand-B"]);

    expect(result.isErr()).toBe(true);
    expect(result.error.kind).toBe("extract-hallucination");
  });

  it("reGroundCritique passes when Critic family != Planner family", () => {
    const response = {
      verdict: 1,
      objections: [],
      criticFamily: 2,
      summary: "ok",
      meta: { status: 1, modelId: "gpt-5", family: 2, promptVersion: "v1", grounded: true, costTokens: 0, traceId: "t", ranAt: new Date() }
    } as unknown as CritiqueResponse;

    const result = reGroundCritique(response, 1);
    expect(result.isOk()).toBe(true);
  });

  it("reGroundCritique rejects when Critic family == Planner family", () => {
    const response = {
      verdict: 1,
      objections: [],
      criticFamily: 1,
      summary: "ok",
      meta: { status: 1, modelId: "gpt-5", family: 1, promptVersion: "v1", grounded: true, costTokens: 0, traceId: "t", ranAt: new Date() }
    } as unknown as CritiqueResponse;

    const result = reGroundCritique(response, 1);
    expect(result.isErr()).toBe(true);
    expect(result.error.kind).toBe("critic-same-family");
  });

  it("reGroundHypothesis rejects missing conflict back-pointer", () => {
    const hypothesis = { hypothesis: "X causes Y", referencesConflictId: "", falsificationTest: "test" };
    const result = reGroundHypothesis(hypothesis, 0);
    expect(result.isErr()).toBe(true);
    expect(result.error.kind).toBe("hypothesis-missing-backpointer");
  });

  it("reGroundHypothesis passes with valid back-pointer", () => {
    const hypothesis = { hypothesis: "X causes Y", referencesConflictId: "conflict-1", falsificationTest: "test" };
    const result = reGroundHypothesis(hypothesis, 0);
    expect(result.isOk()).toBe(true);
  });
});

describe("Gateway ConnectRPC wire integration", () => {
  it("serves /health and ConnectRPC GatewayService methods over HTTP", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { createClient } = await import("@connectrpc/connect");
    const { createConnectTransport } = await import("@connectrpc/connect-node");
    const { GatewayService, EmbedRequestSchema, AbduceRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { createGatewayServer } = await import("../src/index.js");
    const { LiteLLMClient } = await import("../src/client/litellm.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { EmbeddingVectorStore } = await import("../src/seams/vectorStore.js");
    const { GatewayTracer } = await import("../src/telemetry/tracer.js");

    const customTracer = new GatewayTracer();
    const server = createGatewayServer({
      llm: new LiteLLMClient("http://127.0.0.1:1", "offline-key"),
      budget: new TokenBudgetStore(100_000, () => 100_000),
      predicateWhitelist: ["mentionsEntity", "hasAttribute", "competesWith"],
      vectorStore: new EmbeddingVectorStore(),
      tracer: customTracer,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        status: string;
        service: string;
        routing?: {
          mode: string;
          activeProviders: string[];
          crossFamilyCritiqueReady: boolean;
          seams: Record<string, unknown>;
        };
        tracing?: {
          langfuseEnabled: boolean;
          otlpEnabled: boolean;
          bufferedSpans: number;
        };
      };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.service).toBe("gateway");
      expect(healthJson.routing).toBeDefined();
      expect(["litellm", "direct-free"]).toContain(healthJson.routing?.mode);
      expect(Array.isArray(healthJson.routing?.activeProviders)).toBe(true);
      expect(typeof healthJson.routing?.crossFamilyCritiqueReady).toBe("boolean");
      expect(healthJson.routing?.seams).toHaveProperty("extract");
      expect(healthJson.routing?.seams).toHaveProperty("draft");
      expect(healthJson.routing?.seams).toHaveProperty("adjudicate");
      expect(healthJson.routing?.seams).toHaveProperty("embed");
      expect(healthJson.routing?.seams).toHaveProperty("abduce");
      expect(healthJson.routing?.seams).toHaveProperty("critique");
      expect(healthJson.tracing).toBeDefined();
      expect(healthJson.tracing?.langfuseEnabled).toBe(false);
      expect(healthJson.tracing?.otlpEnabled).toBe(false);

      const transport = createConnectTransport({
        baseUrl: `http://127.0.0.1:${port}`,
        httpVersion: "1.1",
      });
      type GatewayTestClient = {
        embed: (req: unknown, opts?: { headers?: Record<string, string> }) => Promise<{ meta?: { status?: number } }>;
        abduce: (req: unknown, opts?: { headers?: Record<string, string> }) => Promise<{ meta?: { status?: number } }>;
      };
      const client = createClient(
        GatewayService as unknown as Parameters<typeof createClient>[0],
        transport
      ) as unknown as GatewayTestClient;

      const tenantId = "11111111-1111-1111-1111-111111111111";

      // Missing x-tenant-id header must fail with Unauthenticated
      await expect(
        client.embed(
          create(EmbedRequestSchema, {
            tenantId,
            texts: ["hello engenox"],
            idempotencyKey: "wire-test-embed-unauth",
          })
        )
      ).rejects.toMatchObject({ code: 16 }); // Connect Code.Unauthenticated

      // Mismatched x-tenant-id header must fail with PermissionDenied
      await expect(
        client.embed(
          create(EmbedRequestSchema, {
            tenantId,
            texts: ["hello engenox"],
            idempotencyKey: "wire-test-embed-mismatch",
          }),
          { headers: { "x-tenant-id": "22222222-2222-2222-2222-222222222222" } }
        )
      ).rejects.toMatchObject({ code: 7 }); // Connect Code.PermissionDenied

      const embedResp = await client.embed(
        create(EmbedRequestSchema, {
          tenantId,
          texts: ["hello engenox"],
          idempotencyKey: "wire-test-embed-1",
        }),
        { headers: { "x-tenant-id": tenantId } }
      );
      expect(embedResp.meta?.status).toBe(SeamStatus.FALLBACK);

      const abduceResp = await client.abduce(
        create(AbduceRequestSchema, {
          tenantId,
          conflictIds: ["conflict-1"],
          idempotencyKey: "wire-test-abduce-1",
        }),
        { headers: { "x-tenant-id": tenantId } }
      );
      expect(abduceResp.meta?.status).toBe(SeamStatus.FALLBACK);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe("Critic fail-closed behavior", () => {
  it("runCritique returns VETO + FALLBACK when budget is exhausted or LLM fails", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const {
      CritiqueRequestSchema,
      CriticVerdict,
      ModelFamily,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { runCritique } = await import("../src/seams/critique.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const exhaustedBudget = new TokenBudgetStore(0, () => 0);
    const resp = await runCritique(
      {
        llm: { call: async () => { throw new Error("should not call"); } } as unknown as LiteLLMClient,
        budget: exhaustedBudget,
        plannerFamily: ModelFamily.ANTHROPIC,
      },
      create(CritiqueRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        plannerFamily: ModelFamily.ANTHROPIC,
        idempotencyKey: "critique-fail-closed-1",
      })
    );

    expect(resp.verdict).toBe(CriticVerdict.VETO);
    expect(resp.meta?.status).toBe(SeamStatus.FALLBACK);
    expect(resp.meta?.grounded).toBe(false);
    expect(resp.objections.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Gateway model assignments & single bounded retry loop", () => {
  it("SEAM_MODEL_SPECS strips @promptVersion suffixes and defines planner opus-4-8", async () => {
    const { SEAM_MODEL_SPECS } = await import("../src/client/litellm.js");

    for (const [name, spec] of Object.entries(SEAM_MODEL_SPECS)) {
      expect(spec.modelId, `${name} modelId must not contain @`).not.toContain("@");
      expect(spec.promptVersion.length).toBeGreaterThan(0);
    }
    expect(SEAM_MODEL_SPECS.planner?.modelId).toBe("claude-opus-4-8");
  });

  it("runCritique invokes deps.llm.call exactly once on error (no 9x retry storm)", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { err } = await import("neverthrow");
    const { CritiqueRequestSchema, CriticVerdict, ModelFamily, SeamStatus } = await import(
      "@engenox/contracts/service/v1/gateway"
    );
    const { runCritique } = await import("../src/seams/critique.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    let callCount = 0;
    const resp = await runCritique(
      {
        llm: {
          call: async () => {
            callCount++;
            return err(new Error("upstream 503"));
          },
        } as unknown as LiteLLMClient,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        plannerFamily: ModelFamily.ANTHROPIC,
      },
      create(CritiqueRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        plannerFamily: ModelFamily.ANTHROPIC,
        idempotencyKey: "no-retry-storm-1",
      })
    );

    expect(callCount).toBe(1);
    expect(resp.verdict).toBe(CriticVerdict.VETO);
    expect(resp.meta?.status).toBe(SeamStatus.FALLBACK);
  });

  it("serializes Protobuf Timestamp (bigint seconds) in Extract prompts without crashing", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { TimestampSchema } = await import("@bufbuild/protobuf/wkt");
    const { AnswerEventSchema } = await import("@engenox/contracts/entity/v1/surface");
    const { ExtractRequestSchema } = await import("@engenox/contracts/service/v1/gateway");
    const { buildExtractPrompt } = await import("../src/constraints/extract.js");

    const prompt = buildExtractPrompt(
      create(ExtractRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        idempotencyKey: "bigint-ts-test",
        answer: create(AnswerEventSchema, {
          id: "ans-1",
          tenantId: "11111111-1111-1111-1111-111111111111",
          capturedAt: create(TimestampSchema, { seconds: 1797077000n, nanos: 0 }),
        }),
      }),
      ["cited_brand"]
    );

    expect(prompt).toContain('"seconds": "1797077000"');
  });

  it("validateExtractResponse accepts canonical MentionRef stance (MISREPRESENTED) and rejects invalid stance", async () => {
    const { validateExtractResponse } = await import("../src/constraints/extract.js");

    const ok = validateExtractResponse(
      {
        assertions: [],
        mentions: [
          {
            entity_id: "",
            entity_name: "Giva, Inc.",
            stance: "MISREPRESENTED",
            span_start: 10,
            span_end: 20,
            ranked_at: 1,
          },
        ],
      },
      ["giva"],
      ["cited_brand"]
    );
    expect(ok.ok).toBe(true);

    const bad = validateExtractResponse(
      {
        assertions: [],
        mentions: [
          {
            entity_id: "giva",
            stance: "FAKE_STANCE",
          },
        ],
      },
      ["giva"],
      ["cited_brand"]
    );
    expect(bad.ok).toBe(false);
  });
});

describe("Free Multi-Provider Routing & Active Seam Parsing", () => {
  it("resolves explicit LITELLM_BASE_URL to LiteLLM proxy mode", async () => {
    const { resolveGatewayRouting } = await import("../src/client/litellm.js");

    const routing = resolveGatewayRouting({
      LITELLM_BASE_URL: "http://localhost:4000",
      GROQ_API_KEY: "gsk_test",
      GOOGLE_API_KEY: "AIza_test",
    });

    expect(routing.mode).toBe("litellm");
    expect(routing.activeProviders).toEqual(["litellm"]);
    expect(routing.crossFamilyCritiqueReady).toBe(true);
    expect(routing.routes.extract?.isLiteLLMProxy).toBe(true);
  });

  it("routes GROQ_API_KEY + GOOGLE_API_KEY as Cross-Family Planner (OPENAI) vs Critic (GOOGLE)", async () => {
    const { resolveGatewayRouting } = await import("../src/client/litellm.js");

    const routing = resolveGatewayRouting({
      GROQ_API_KEY: "gsk_test_123",
      GOOGLE_API_KEY: "AIza_test_456",
    });

    expect(routing.mode).toBe("direct-free");
    expect(routing.activeProviders).toEqual(["groq", "gemini"]);
    expect(routing.crossFamilyCritiqueReady).toBe(true);
    expect(routing.routes.extract?.provider).toBe("groq");
    expect(routing.routes.extract?.apiModel).toBe("llama-3.3-70b-versatile");
    expect(routing.routes.extract?.family).toBe(2);
    expect(routing.routes.draft?.provider).toBe("groq");
    expect(routing.routes.adjudicate?.provider).toBe("groq");
    expect(routing.routes.critique?.provider).toBe("gemini");
    expect(routing.routes.critique?.family).toBe(3);

    const customExtractRouting = resolveGatewayRouting({
      GROQ_API_KEY: "gsk_test_123",
      GROQ_EXTRACT_MODEL: "llama-3.1-8b-instant",
    });
    expect(customExtractRouting.routes.extract?.apiModel).toBe("llama-3.1-8b-instant");
  });

  it("routes GITHUB_MODELS_TOKEN + GOOGLE_API_KEY with gpt-4o-mini Planner and Gemini Critic", async () => {
    const { resolveGatewayRouting } = await import("../src/client/litellm.js");

    const routing = resolveGatewayRouting({
      GITHUB_MODELS_TOKEN: "github_pat_test",
      GOOGLE_API_KEY: "AIza_test_456",
    });

    expect(routing.mode).toBe("direct-free");
    expect(routing.crossFamilyCritiqueReady).toBe(true);
    expect(routing.routes.draft?.provider).toBe("github");
    expect(routing.routes.draft?.apiModel).toBe("gpt-4o-mini");
    expect(routing.routes.draft?.family).toBe(2);
    expect(routing.routes.critique?.provider).toBe("gemini");
    expect(routing.routes.critique?.family).toBe(3);
  });

  it("disables Critique fail-closed when only a single provider (GOOGLE_API_KEY) is set", async () => {
    const { resolveGatewayRouting, LiteLLMClient } = await import("../src/client/litellm.js");

    const envVars = { GOOGLE_API_KEY: "AIza_only_gemini" };
    const routing = resolveGatewayRouting(envVars);
    expect(routing.mode).toBe("direct-free");
    expect(routing.crossFamilyCritiqueReady).toBe(false);
    expect(routing.routes.extract?.provider).toBe("gemini");
    expect(routing.routes.critique).toBeUndefined();

    const client = LiteLLMClient.fromEnv(envVars);
    expect(client.isSeamAvailable("extract")).toBe(true);
    expect(client.isSeamAvailable("critique")).toBe(false);
  });

  it("LiteLLMClient.call strips markdown code fences, omits extra_body on direct providers, and does not retry 429", async () => {
    const { LiteLLMClient } = await import("../src/client/litellm.js");
    const originalFetch = globalThis.fetch;

    try {
      const capturedBodies: Array<Record<string, unknown>> = [];
      let fetchCount = 0;

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        fetchCount++;
        if (init?.body) {
          capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '```json\n{"conflict_type": 3, "severity": 0.8}\n```' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const directClient = LiteLLMClient.fromEnv({ GROQ_API_KEY: "gsk_test" });
      const resOk = await directClient.call(
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxTokens: 100,
          temperature: 0,
          grammar: '{"required":["conflict_type"]}',
          traceId: "trace-fence",
          adaptiveThinking: true,
        },
        directClient.getSeamSpec("adjudicate")
      );
      expect(resOk.isOk()).toBe(true);
      if (resOk.isOk()) {
        expect(resOk.value.content).toBe('{"conflict_type": 3, "severity": 0.8}');
      }
      expect(capturedBodies[0]).not.toHaveProperty("extra_body");
      expect(capturedBodies[0]).not.toHaveProperty("thinking");

      const proxyClient = LiteLLMClient.fromEnv({ LITELLM_BASE_URL: "http://localhost:4000" });
      await proxyClient.call(
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxTokens: 100,
          temperature: 0,
          grammar: '{"required":["conflict_type"]}',
          traceId: "trace-proxy",
          adaptiveThinking: true,
        },
        proxyClient.getSeamSpec("adjudicate")
      );
      expect(capturedBodies[1]).toHaveProperty("extra_body");
      expect(capturedBodies[1]).toHaveProperty("thinking");

      // Non-retryable 429 must call fetch exactly once
      fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return new Response('{"error":"rate_limited"}', { status: 429 });
      }) as typeof fetch;

      const res429 = await directClient.call(
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxTokens: 100,
          temperature: 0,
          traceId: "trace-429",
        },
        directClient.getSeamSpec("adjudicate")
      );
      expect(res429.isErr()).toBe(true);
      expect(fetchCount).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("runExtract maps subject_id -> protobuf subjectId and passes reGroundExtract", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { ok } = await import("neverthrow");
    const { AnswerEventSchema } = await import("@engenox/contracts/entity/v1/surface");
    const { ExtractRequestSchema, ModelFamily, SeamStatus } = await import(
      "@engenox/contracts/service/v1/gateway"
    );
    const { runExtract } = await import("../src/seams/extract.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const resp = await runExtract(
      create(ExtractRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        knownEntityIds: ["giva"],
        idempotencyKey: "extract-map-1",
        answer: create(AnswerEventSchema, {
          id: "ans-1",
          tenantId: "11111111-1111-1111-1111-111111111111",
        }),
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.1-8b-instant",
            family: ModelFamily.OPENAI,
            promptVersion: "extract.v3",
            seam: "extract",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                assertions: [
                  {
                    subject_id: "giva",
                    predicate: "mentionsEntity",
                    object: { case: "objectLiteral", value: "D2C silver jewellery" },
                  },
                ],
                mentions: [{ entity_id: "giva", entity_name: "Giva", stance: "POSITIVE" }],
              }),
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            }),
        } as unknown as LiteLLMClient,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        predicateWhitelist: ["mentionsEntity"],
      }
    );

    expect(resp.meta?.status).toBe(SeamStatus.OK);
    expect(resp.assertions).toHaveLength(1);
    expect(resp.assertions[0]?.subjectId).toBe("giva");
    expect(resp.assertions[0]?.object.case).toBe("objectLiteral");
  });

  it("runAdjudicate, runDraft, and runCritique accept real LLM JSON formats & enforce cross-family", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { ok } = await import("neverthrow");
    const { BrandCardSchema } = await import("@engenox/contracts/entity/v1/brand");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { InterventionType } = await import("@engenox/contracts/entity/v1/intervention");
    const {
      AdjudicateRequestSchema,
      CriticVerdict,
      CritiqueRequestSchema,
      DraftRequestSchema,
      ModelFamily,
      SeamStatus,
    } = await import("@engenox/contracts/service/v1/gateway");
    const { runAdjudicate } = await import("../src/seams/adjudicate.js");
    const { runDraft } = await import("../src/seams/draft.js");
    const { runCritique } = await import("../src/seams/critique.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const budget = new TokenBudgetStore(100_000, () => 100_000);

    const adjResp = await runAdjudicate(
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.3-70b-versatile",
            family: ModelFamily.OPENAI,
            promptVersion: "adjudicate.v1",
            seam: "adjudicate",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                conflict_type: "MISSING",
                severity: 0.85,
                explainer: "Brand is omitted on category query.",
              }),
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            }),
        } as unknown as LiteLLMClient,
        budget,
      },
      create(AdjudicateRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        brandTruthNodeId: "bt-1",
        surfaceAssertionId: "sa-1",
        candidateTypes: [ConflictType.MISSING, ConflictType.WRONG],
        idempotencyKey: "adj-str-1",
      })
    );
    expect(adjResp.meta?.status).toBe(SeamStatus.OK);
    expect(adjResp.conflictType).toBe(ConflictType.MISSING);

    const draftSchemaResp = await runDraft(
      create(DraftRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        brandCard: create(BrandCardSchema, { id: "bc-1", name: "Acme" }),
        interventionType: InterventionType.ADD_SCHEMA_ELEMENT,
        targetsConflictId: "c-1",
        targetQuery: "What is Acme?",
        idempotencyKey: "draft-schema-1",
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.3-70b-versatile",
            family: ModelFamily.OPENAI,
            promptVersion: "draft.v2",
            seam: "draft",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                schema_json_ld: {
                  "@context": "https://schema.org",
                  "@type": "Organization",
                  name: "Acme",
                },
              }),
              usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
            }),
        } as unknown as LiteLLMClient,
        budget,
      }
    );
    expect(draftSchemaResp.meta?.status).toBe(SeamStatus.OK);
    expect(draftSchemaResp.schemaValidated).toBe(true);
    expect(draftSchemaResp.params?.params.case).toBe("schemaJsonLd");

    const draftBriefResp = await runDraft(
      create(DraftRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        brandCard: create(BrandCardSchema, { id: "bc-1", name: "Acme" }),
        interventionType: InterventionType.ADD_CONTENT_BRIEF,
        targetsConflictId: "c-2",
        targetQuery: "Best CRM",
        idempotencyKey: "draft-brief-1",
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.3-70b-versatile",
            family: ModelFamily.OPENAI,
            promptVersion: "draft.v2",
            seam: "draft",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                content_brief: "# Brief\n\nMention acme.example without https://acme.example links.",
              }),
              usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
            }),
        } as unknown as LiteLLMClient,
        budget,
      }
    );
    expect(draftBriefResp.meta?.status).toBe(SeamStatus.OK);
    expect(draftBriefResp.params?.params.case).toBe("contentBrief");
    if (draftBriefResp.params?.params.case === "contentBrief") {
      expect(draftBriefResp.params.params.value).not.toMatch(/https?:\/\//i);
    }

    // Cross-family Critique: OPENAI (2) Planner vs GOOGLE (3) Critic -> PASS
    const critiqueOkResp = await runCritique(
      {
        llm: {
          isSeamAvailable: () => true,
          getSeamSpec: () => ({
            modelId: "gemini/gemini-3.8-flash",
            family: ModelFamily.GOOGLE,
            promptVersion: "critique.v1",
            seam: "critique",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                verdict: "ACCEPT_WITH_RESERVATIONS",
                objections: [
                  {
                    perturbation: "competitor-update",
                    estimator_impact: "low",
                    symptom: "Verify post-merge indexing latency",
                  },
                ],
                summary: "Safe Organization schema grounded in Brand Card.",
              }),
              usage: { promptTokens: 15, completionTokens: 15, totalTokens: 30 },
            }),
        } as unknown as LiteLLMClient,
        budget,
        plannerFamily: ModelFamily.OPENAI,
      },
      create(CritiqueRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        plannerFamily: ModelFamily.OPENAI,
        idempotencyKey: "critique-cross-ok",
      })
    );
    expect(critiqueOkResp.meta?.status).toBe(SeamStatus.OK);
    expect(critiqueOkResp.verdict).toBe(CriticVerdict.ACCEPT_WITH_RESERVATIONS);
    expect(critiqueOkResp.criticFamily).toBe(ModelFamily.GOOGLE);

    // Fail-closed without calling upstream when Critique is unavailable (1 provider only)
    let calledUpstream = false;
    const critiqueBlockedResp = await runCritique(
      {
        llm: {
          isSeamAvailable: () => false,
          getSeamSpec: () => ({
            modelId: "gemini/gemini-3.8-flash",
            family: ModelFamily.GOOGLE,
            promptVersion: "critique.v1",
            seam: "critique",
          }),
          call: async () => {
            calledUpstream = true;
            return ok({ content: "{}", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
          },
        } as unknown as LiteLLMClient,
        budget,
        plannerFamily: ModelFamily.OPENAI,
      },
      create(CritiqueRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        plannerFamily: ModelFamily.OPENAI,
        idempotencyKey: "critique-unavailable-skip",
      })
    );
    expect(calledUpstream).toBe(false);
    expect(critiqueBlockedResp.verdict).toBe(CriticVerdict.VETO);
    expect(critiqueBlockedResp.meta?.status).toBe(SeamStatus.FALLBACK);
  });

  it("runExtract normalizes primitive object literals and lowercase stance while rejecting hallucinations", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { ok } = await import("neverthrow");
    const { AnswerEventSchema, Stance } = await import("@engenox/contracts/entity/v1/surface");
    const { ExtractRequestSchema, ModelFamily, SeamStatus } = await import(
      "@engenox/contracts/service/v1/gateway"
    );
    const { runExtract } = await import("../src/seams/extract.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const budget = new TokenBudgetStore(100_000, () => 100_000);
    const respOk = await runExtract(
      create(ExtractRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        knownEntityIds: ["nike"],
        idempotencyKey: "extract-normalize-1",
        answer: create(AnswerEventSchema, {
          id: "ans-nike-1",
          tenantId: "11111111-1111-1111-1111-111111111111",
        }),
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.3-70b-versatile",
            family: ModelFamily.OPENAI,
            promptVersion: "extract.v3",
            seam: "extract",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                assertions: [
                  {
                    subject_id: "nike",
                    predicate: "mentionsEntity",
                    object: "Athletic footwear and sportswear brand",
                  },
                ],
                mentions: [{ entity_id: "nike", entity_name: "Nike", stance: "neutral" }],
              }),
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            }),
        } as unknown as LiteLLMClient,
        budget,
        predicateWhitelist: ["mentionsEntity"],
      }
    );

    expect(respOk.meta?.status).toBe(SeamStatus.OK);
    expect(respOk.assertions).toHaveLength(1);
    expect(respOk.assertions[0]?.object.case).toBe("objectLiteral");
    expect(respOk.mentions[0]?.stance).toBe(Stance.NEUTRAL);

    // Hallucinated subject_id must still fail closed to FALLBACK
    const respBad = await runExtract(
      create(ExtractRequestSchema, {
        tenantId: "11111111-1111-1111-1111-111111111111",
        knownEntityIds: ["nike"],
        idempotencyKey: "extract-reject-hallucination",
        answer: create(AnswerEventSchema, {
          id: "ans-nike-2",
          tenantId: "11111111-1111-1111-1111-111111111111",
        }),
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.3-70b-versatile",
            family: ModelFamily.OPENAI,
            promptVersion: "extract.v3",
            seam: "extract",
          }),
          call: async () =>
            ok({
              content: JSON.stringify({
                assertions: [
                  {
                    subject_id: "adidas-hallucinated",
                    predicate: "mentionsEntity",
                    object: "Sports brand",
                  },
                ],
                mentions: [],
              }),
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            }),
        } as unknown as LiteLLMClient,
        budget,
        predicateWhitelist: ["mentionsEntity"],
      }
    );
    expect(respBad.meta?.status).toBe(SeamStatus.FALLBACK);
    expect(respBad.assertions).toHaveLength(0);
  });

  it("runExtract normalizes GIVA case/slug variants, fenced JSON, predicate aliases, and unresolved mentions while staying grounded", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { ok } = await import("neverthrow");
    const { AnswerEventSchema, Stance } = await import("@engenox/contracts/entity/v1/surface");
    const { ExtractRequestSchema, ModelFamily, SeamStatus } = await import(
      "@engenox/contracts/service/v1/gateway"
    );
    const { runExtract } = await import("../src/seams/extract.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const budget = new TokenBudgetStore(100_000, () => 100_000);
    const resp = await runExtract(
      create(ExtractRequestSchema, {
        tenantId: "967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a",
        knownEntityIds: ["giva", "web-giva-co"],
        idempotencyKey: "extract-giva-variants-1",
        answer: create(AnswerEventSchema, {
          id: "ans-giva-1",
          tenantId: "967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a",
        }),
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "groq/llama-3.1-8b-instant",
            family: ModelFamily.OPENAI,
            promptVersion: "extract.v3",
            seam: "extract",
          }),
          call: async () =>
            ok({
              content:
                "Here is the extraction:\n```json\n" +
                JSON.stringify({
                  assertions: [
                    {
                      subject_id: "GIVA",
                      predicate: "hasProduct",
                      object: "925 sterling silver, gold, and lab-grown diamond jewellery",
                    },
                    {
                      subject_id: "web.giva.co",
                      predicate: "citesSource",
                      object: { case: "objectLiteral", value: "https://web.giva.co/" },
                    },
                  ],
                  mentions: [
                    { entity_id: "Giva Jewellery", entity_name: "GIVA", stance: "mixed" },
                    { entity_id: "ishendra-agarwal", entity_name: "Ishendra Agarwal", stance: "neutral" },
                  ],
                }) +
                "\n```",
              usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 },
            }),
        } as unknown as LiteLLMClient,
        budget,
        predicateWhitelist: ["hasFeature", "mentionsEntity", "citesSource"],
      }
    );

    expect(resp.meta?.status).toBe(SeamStatus.OK);
    expect(resp.assertions).toHaveLength(2);
    expect(resp.assertions[0]?.subjectId).toBe("giva");
    expect(resp.assertions[0]?.predicate).toBe("hasFeature");
    expect(resp.assertions[1]?.subjectId).toBe("web-giva-co");
    expect(resp.mentions[0]?.entityId).toBe("giva");
    expect(resp.mentions[0]?.stance).toBe(Stance.NEUTRAL);
    expect(resp.mentions[1]?.entityId).toBe("");
    expect(resp.mentions[1]?.entityName).toBe("Ishendra Agarwal");
  });

  it("runExtract forwards ExtractResponseSchema JSON grammar in CallInput", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { AnswerEventSchema } = await import("@engenox/contracts/entity/v1/surface");
    const { ExtractRequestSchema, ModelFamily } = await import("@engenox/contracts/service/v1/gateway");
    const { runExtract } = await import("../src/seams/extract.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { err } = await import("neverthrow");

    let capturedGrammar: string | undefined;
    await runExtract(
      create(ExtractRequestSchema, {
        tenantId: "967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a",
        knownEntityIds: ["giva"],
        idempotencyKey: "extract-grammar-pass-1",
        answer: create(AnswerEventSchema, {
          id: "ans-grammar-1",
          tenantId: "967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a",
        }),
      }),
      {
        llm: {
          getSeamSpec: () => ({
            modelId: "openai/gpt-4o-mini",
            family: ModelFamily.OPENAI,
            promptVersion: "extract.v3",
            seam: "extract",
          }),
          call: async (input: { grammar?: string }) => {
            capturedGrammar = input.grammar;
            return err(new Error("stop after capture"));
          },
        } as unknown as LiteLLMClient,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        predicateWhitelist: ["mentionsEntity"],
      }
    );

    expect(typeof capturedGrammar).toBe("string");
    const parsed = JSON.parse(capturedGrammar!) as { required?: string[] };
    expect(parsed.required).toEqual(["assertions", "mentions"]);
  });
});

describe("Seam 4 (Embed) + EmbeddingVectorStore + /v1/embed/similarity", () => {
  it("persists real embeddings in EmbeddingVectorStore and enforces tenant isolation on similarity search", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { EmbedRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { runEmbed } = await import("../src/seams/embed.js");
    const { EmbeddingVectorStore } = await import("../src/seams/vectorStore.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { GatewayTracer } = await import("../src/telemetry/tracer.js");
    const { app } = await import("../src/router/index.js");
    const { ok } = await import("neverthrow");

    const vectorStore = new EmbeddingVectorStore();
    const tracer = new GatewayTracer();
    const tenantA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const tenantB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    const vectorForText = (text: string): number[] => {
      if (text.includes("jewellery")) return [0.98, 0.12, 0.05];
      return [0.05, 0.99, 0.01];
    };

    const fakeLlm = {
      getSeamSpec: () => ({
        modelId: "gemini/gemini-embedding-001",
        family: 3,
        promptVersion: "embed.v1",
        seam: "embed" as const,
      }),
      getRoutingSummary: () => ({
        mode: "direct-free" as const,
        activeProviders: ["gemini"] as const,
        crossFamilyCritiqueReady: false,
        seams: {} as Record<string, never>,
      }),
      embed: async (texts: readonly string[]) => {
        const vectors = texts.map(vectorForText);
        return ok({
          vectors,
          dimensions: 3,
          modelId: "gemini/gemini-embedding-001",
          provider: "gemini" as const,
          family: 3,
          usage: {
            promptTokens: texts.length * 12,
            totalTokens: texts.length * 12,
          },
        });
      },
    } as unknown as LiteLLMClient;

    const budget = new TokenBudgetStore(100_000, () => 100_000);

    const embedRes = await runEmbed(
      create(EmbedRequestSchema, {
        tenantId: tenantA,
        texts: ["GIVA fine silver jewellery", "Cloud security firewall"],
        idempotencyKey: "embed-real-1",
      }),
      {
        llm: fakeLlm,
        budget,
        vectorStore,
        tracer,
        traceId: "0123456789abcdef0123456789abcdef",
      }
    );

    expect(embedRes.meta?.status).toBe(SeamStatus.OK);
    expect(embedRes.meta?.grounded).toBe(true);
    expect(embedRes.vectorRefs.length).toBe(2);
    expect(embedRes.vectorRefs[0]).toMatch(/^vec:aaaaaaaa:/);
    expect(tracer.listForTenant(tenantA).length).toBe(1);
    expect(tracer.listForTenant(tenantA)[0]?.seam).toBe("embed");

    const env = {
      llm: fakeLlm,
      budget,
      predicateWhitelist: ["mentionsEntity"],
      vectorStore,
      tracer,
    };

    const simResA = await app.request(
      "/v1/embed/similarity",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tenant-id": tenantA,
        },
        body: JSON.stringify({
          queryText: "silver jewellery collection",
          compareText: "GIVA fine silver jewellery",
          topK: 2,
        }),
      },
      env
    );
    expect(simResA.status).toBe(200);
    const simJsonA = (await simResA.json()) as {
      status: string;
      dimensions: number;
      pairwiseSimilarity: number | null;
      matches: Array<{ embeddingRef: string; text: string; score: number }>;
    };
    expect(simJsonA.status).toBe("OK");
    expect(simJsonA.dimensions).toBe(3);
    expect(simJsonA.pairwiseSimilarity).toBe(1);
    expect(simJsonA.matches[0]?.text).toBe("GIVA fine silver jewellery");

    const simResB = await app.request(
      "/v1/embed/similarity",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tenant-id": tenantB,
        },
        body: JSON.stringify({
          queryText: "silver jewellery collection",
          topK: 2,
        }),
      },
      env
    );
    expect(simResB.status).toBe(200);
    const simJsonB = (await simResB.json()) as { matches: unknown[] };
    expect(simJsonB.matches).toEqual([]);
  });

  it("degrades to SeamStatus.FALLBACK on exhausted token budget without calling embed", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { EmbedRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { runEmbed } = await import("../src/seams/embed.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    let called = false;
    const res = await runEmbed(
      create(EmbedRequestSchema, {
        tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        texts: ["test embed"],
        idempotencyKey: "embed-budget-0",
      }),
      {
        llm: {
          getSeamSpec: () => ({ modelId: "bge-m3", family: 0, promptVersion: "embed.v1", seam: "embed" }),
          embed: async () => {
            called = true;
            throw new Error("should not be called");
          },
        } as unknown as LiteLLMClient,
        budget: new TokenBudgetStore(0, () => 0),
      }
    );

    expect(called).toBe(false);
    expect(res.meta?.status).toBe(SeamStatus.FALLBACK);
    expect(res.meta?.grounded).toBe(false);
    expect(res.vectorRefs).toEqual([]);
  });
});

describe("Seam 5 (Abduce) hypothesis generation & re-grounding", () => {
  it("returns SeamStatus.OK when hypotheses pass reGroundHypothesis and match request.conflictIds", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { AbduceRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { runAbduce } = await import("../src/seams/abduce.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { GatewayTracer } = await import("../src/telemetry/tracer.js");
    const { ok } = await import("neverthrow");

    const tracer = new GatewayTracer();
    const tenantId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let capturedGrammar: string | undefined;

    const fakeLlm = {
      getSeamSpec: () => ({
        modelId: "gemini/gemini-3.8-flash",
        family: 3,
        promptVersion: "abduce.v1",
        seam: "abduce" as const,
      }),
      call: async (input: { grammar?: string }) => {
        capturedGrammar = input.grammar;
        return ok({
          content: JSON.stringify({
            hypotheses: [
              {
                hypothesis: "Missing Organization JSON-LD causes surfaces to omit founding year",
                references_conflict_id: "conflict-101",
                falsification_test: "Deploy Organization schema and re-probe Gemini within 7 days",
              },
            ],
          }),
          usage: {
            promptTokens: 20,
            completionTokens: 22,
            totalTokens: 42,
          },
        });
      },
    } as unknown as LiteLLMClient;

    const res = await runAbduce(
      create(AbduceRequestSchema, {
        tenantId,
        conflictIds: ["conflict-101"],
        idempotencyKey: "abduce-ok-1",
      }),
      {
        llm: fakeLlm,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        tracer,
        traceId: "abcdef0123456789abcdef0123456789",
      }
    );

    expect(typeof capturedGrammar).toBe("string");
    expect(res.meta?.status).toBe(SeamStatus.OK);
    expect(res.meta?.grounded).toBe(true);
    expect(res.hypotheses).toHaveLength(1);
    expect(res.hypotheses[0]?.referencesConflictId).toBe("conflict-101");
    expect(tracer.listForTenant(tenantId)[0]?.status).toBe("OK");
  });

  it("rejects hallucinated conflict back-pointers with SeamStatus.REJECTED", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { AbduceRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { runAbduce } = await import("../src/seams/abduce.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { GatewayTracer } = await import("../src/telemetry/tracer.js");
    const { ok } = await import("neverthrow");

    const tracer = new GatewayTracer();
    const tenantId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    const fakeLlm = {
      getSeamSpec: () => ({
        modelId: "gemini/gemini-3.8-flash",
        family: 3,
        promptVersion: "abduce.v1",
        seam: "abduce" as const,
      }),
      call: async () =>
        ok({
          content: JSON.stringify({
            hypotheses: [
              {
                hypothesis: "Hallucinated conflict citation should fail deterministic verification",
                references_conflict_id: "conflict-not-in-request",
                falsification_test: "Deterministic verifier rejects back-pointer",
              },
            ],
          }),
          usage: {
            promptTokens: 15,
            completionTokens: 16,
            totalTokens: 31,
          },
        }),
    } as unknown as LiteLLMClient;

    const res = await runAbduce(
      create(AbduceRequestSchema, {
        tenantId,
        conflictIds: ["conflict-real-1"],
        idempotencyKey: "abduce-reject-1",
      }),
      {
        llm: fakeLlm,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        tracer,
      }
    );

    expect(res.meta?.status).toBe(SeamStatus.REJECTED);
    expect(res.meta?.grounded).toBe(false);
    expect(res.hypotheses).toEqual([]);
    expect(tracer.listForTenant(tenantId)[0]?.status).toBe("REJECTED");
  });

  it("returns SeamStatus.FALLBACK on budget exhaustion", async () => {
    const { create } = await import("@bufbuild/protobuf");
    const { AbduceRequestSchema, SeamStatus } = await import("@engenox/contracts/service/v1/gateway");
    const { runAbduce } = await import("../src/seams/abduce.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const res = await runAbduce(
      create(AbduceRequestSchema, {
        tenantId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        conflictIds: ["conflict-1"],
        idempotencyKey: "abduce-fallback-1",
      }),
      {
        budget: new TokenBudgetStore(0, () => 0),
      }
    );

    expect(res.meta?.status).toBe(SeamStatus.FALLBACK);
    expect(res.meta?.grounded).toBe(false);
    expect(res.hypotheses).toEqual([]);
  });
});

describe("GatewayTracer (OTel + Langfuse) & /v1/traces", () => {
  it("parses W3C traceparent, exports to Langfuse and OTLP JSON, and enforces tenant isolation on /v1/traces", async () => {
    const { GatewayTracer, parseTraceparent } = await import("../src/telemetry/tracer.js");
    const { app } = await import("../src/router/index.js");
    const { LiteLLMClient } = await import("../src/client/litellm.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");

    const parsed = parseTraceparent("00-0123456789abcdef0123456789abcdef-fedcba9876543210-01");
    expect(parsed).toEqual({
      traceId: "0123456789abcdef0123456789abcdef",
      parentSpanId: "fedcba9876543210",
    });
    expect(parseTraceparent("invalid-header")).toEqual({});

    type ExportedBody = {
      batch?: Array<{ type?: string }>;
      resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: Array<{ parentSpanId?: string }> }> }>;
    };
    const exportedCalls: Array<{ url: string; auth?: string; body: ExportedBody }> = [];
    const tracer = new GatewayTracer({
      langfuseHost: "https://langfuse.test",
      langfusePublicKey: "pk-test",
      langfuseSecretKey: "sk-test",
      otlpEndpoint: "http://otel.test:4318",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const authHeader = headers.Authorization ?? headers.authorization;
        exportedCalls.push({
          url: String(url),
          ...(authHeader ? { auth: authHeader } : {}),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    tracer.record({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "1111222233334444",
      parentSpanId: "fedcba9876543210",
      tenantId: "tenant-trace-a",
      seam: "critique",
      modelId: "gemini/gemini-3.8-flash",
      provider: "gemini",
      family: 3,
      promptVersion: "critique.v1",
      status: "OK",
      grounded: true,
      costTokens: 55,
      latencyMs: 120,
      constraintApplied: true,
      startedAt: new Date(1_700_000_000_000).toISOString(),
      endedAt: new Date(1_700_000_000_120).toISOString(),
    });
    tracer.record({
      traceId: "99999999999999999999999999999999",
      spanId: "5555666677778888",
      tenantId: "tenant-trace-b",
      seam: "extract",
      modelId: "groq/llama-3.1-8b-instant",
      provider: "groq",
      family: 2,
      promptVersion: "extract.v1",
      status: "OK",
      grounded: true,
      costTokens: 20,
      latencyMs: 60,
      constraintApplied: true,
      startedAt: new Date(1_700_000_001_000).toISOString(),
      endedAt: new Date(1_700_000_001_060).toISOString(),
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(exportedCalls.some((c) => c.url === "https://langfuse.test/api/public/ingestion")).toBe(true);
    expect(exportedCalls.some((c) => c.url === "http://otel.test:4318/v1/traces")).toBe(true);

    const lfCall = exportedCalls.find((c) => c.url.includes("langfuse.test"));
    expect(lfCall?.auth).toMatch(/^Basic /);
    expect(lfCall?.body?.batch?.map((e) => e.type)).toEqual(["trace-create", "generation-create"]);

    const otlpCall = exportedCalls.find((c) => c.url.includes("otel.test"));
    expect(otlpCall?.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0]?.parentSpanId).toBe("fedcba9876543210");

    const env = {
      llm: new LiteLLMClient("http://127.0.0.1:1", "offline-key"),
      budget: new TokenBudgetStore(100_000, () => 100_000),
      predicateWhitelist: ["mentionsEntity"],
      tracer,
    };

    const unauth = await app.request("/v1/traces", {}, env);
    expect(unauth.status).toBe(401);

    const tenantARes = await app.request(
      "/v1/traces",
      { headers: { "x-tenant-id": "tenant-trace-a" } },
      env
    );
    expect(tenantARes.status).toBe(200);
    const tenantAJson = (await tenantARes.json()) as {
      tenantId: string;
      tracing: { langfuseEnabled: boolean; otlpEnabled: boolean; bufferedSpans: number };
      spans: Array<{ tenantId: string; seam: string }>;
    };
    expect(tenantAJson.tenantId).toBe("tenant-trace-a");
    expect(tenantAJson.tracing).toEqual({
      langfuseEnabled: true,
      otlpEnabled: true,
      bufferedSpans: 2,
    });
    expect(tenantAJson.spans).toHaveLength(1);
    expect(tenantAJson.spans[0]?.seam).toBe("critique");
  });

  it("captures sanitized upstream LLM error on FALLBACK trace spans without leaking API keys", async () => {
    const { LiteLLMClient } = await import("../src/client/litellm.js");
    const { TokenBudgetStore } = await import("../src/middleware/tokenBudget.js");
    const { GatewayTracer } = await import("../src/telemetry/tracer.js");
    const { app } = await import("../src/router/index.js");

    const client = LiteLLMClient.fromEnv({
      GROQ_API_KEY: "gsk_supersecretkey1234567890",
      GOOGLE_API_KEY: "AIzaSySuperSecretKey123456",
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":{"message":"rate limit hit with Bearer gsk_supersecretkey1234567890"}}', {
        status: 429,
      })) as typeof fetch;

    try {
      const tracer = new GatewayTracer();
      const env = {
        llm: client,
        budget: new TokenBudgetStore(100_000, () => 100_000),
        predicateWhitelist: ["mentionsEntity"],
        tracer,
      };

      const res = await app.request(
        "/v1/adjudicate",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tenant-id": "11111111-1111-4111-8111-111111111111",
          },
          body: JSON.stringify({
            tenantId: "11111111-1111-4111-8111-111111111111",
            brandTruthNodeId: "bt-err-1",
            surfaceAssertionId: "sa-err-1",
            candidateTypes: [3],
            idempotencyKey: "trace-err-429-check",
          }),
        },
        env
      );
      expect(res.status).toBe(200);

      const spans = tracer.listForTenant("11111111-1111-4111-8111-111111111111", 5);
      expect(spans).toHaveLength(1);
      expect(spans[0]?.status).toBe("FALLBACK");
      expect(spans[0]?.error).toContain("groq 429");
      expect(spans[0]?.error).not.toContain("gsk_supersecretkey1234567890");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("discovers live active model from /models on direct provider 404 model_not_found and caches override", async () => {
    const { LiteLLMClient } = await import("../src/client/litellm.js");

    const client = LiteLLMClient.fromEnv({
      GROQ_API_KEY: "gsk_live_test_123",
    });

    const calledModels: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const targetUrl = String(url);
      if (targetUrl.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "whisper-large-v3", active: true },
              { id: "llama-3.1-8b-instant", active: true },
              { id: "meta-llama/llama-4-scout-17b-16e-instruct", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      calledModels.push(parsedBody.model ?? "");
      if (parsedBody.model === "llama-3.3-70b-versatile") {
        return new Response('{"error":{"code":"model_not_found"}}', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"conflict_type": 3, "severity": 0.9}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const first = await client.call(
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxTokens: 100,
          temperature: 0,
          traceId: "trace-404-recover-1",
        },
        client.getSeamSpec("adjudicate")
      );
      expect(first.isOk()).toBe(true);
      expect(calledModels).toEqual([
        "llama-3.3-70b-versatile",
        "meta-llama/llama-4-scout-17b-16e-instruct",
      ]);
      expect(client.getSeamSpec("extract").modelId).toBe("groq/meta-llama/llama-4-scout-17b-16e-instruct");

      // Second call must use the cached recovered model directly with zero 404s
      const second = await client.call(
        {
          systemPrompt: "sys",
          userPrompt: "usr",
          maxTokens: 100,
          temperature: 0,
          traceId: "trace-404-recover-2",
        },
        client.getSeamSpec("adjudicate")
      );
      expect(second.isOk()).toBe(true);
      expect(calledModels).toEqual([
        "llama-3.3-70b-versatile",
        "meta-llama/llama-4-scout-17b-16e-instruct",
        "meta-llama/llama-4-scout-17b-16e-instruct",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});