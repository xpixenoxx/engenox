// __tests__/atlas-cycle-real-loop.test.ts
// Verifies end-to-end 4-phase AtlasCycle activity chain with real Brand Card context:
// Multi-query Perception (website crawl + unbranded service query + branded query + competitors)
// -> Decision (capped DiffReviewer-safe schema/brief drafts) -> Action -> Measurement.

import { describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { BrandCardSchema } from "@engenox/contracts/entity/v1/brand";
import { ConflictType } from "@engenox/contracts/entity/v1/conflict";
import { InterventionParamsSchema } from "@engenox/contracts/entity/v1/intervention";
import { ProposedInterventionSchema } from "@engenox/contracts/service/v1/decision";
import { AdjudicateResponseSchema } from "@engenox/contracts/service/v1/gateway";

const runRichSurfaceProbeMock = vi.fn();
const runWebsiteCrawlMock = vi.fn();
const probeSurfaceMock = vi.fn().mockResolvedValue({ assertions: [] });

vi.mock("../src/client/perceptionClient.js", () => ({
  probeSurface: probeSurfaceMock,
  runRichSurfaceProbe: runRichSurfaceProbeMock,
  runWebsiteCrawl: runWebsiteCrawlMock,
}));

const proposeInterventionsMock = vi.fn().mockImplementation(async (req: { conflictIds: string[] }) => ({
  interventions: req.conflictIds.map((conflictId, idx) =>
    create(ProposedInterventionSchema, {
      conflictId,
      critiquePassed: true,
      adjudicate: create(AdjudicateResponseSchema, {
        conflictType: idx === 0 ? ConflictType.MISSING : ConflictType.COMPETITOR_DISTORTION,
      }),
      params: create(InterventionParamsSchema, {
        params:
          idx === 0
            ? {
                case: "schemaJsonLd",
                value: '{"@context":"https://schema.org","@type":"Organization","name":"Giva"}',
              }
            : {
                case: "contentBrief",
                value: "# Co-Pilot Content Brief\n\nTarget https://web.giva.co for category visibility.",
              },
      }),
    }),
  ),
  traceId: "trace-critique-verified-1",
}));

vi.mock("../src/client/decisionClient.js", () => ({
  proposeInterventions: proposeInterventionsMock,
}));

const proposeInterventionActionMock = vi.fn().mockImplementation(async (req: { conflictId: string }) => ({
  proposalId: `prop-${req.conflictId}`,
  prUrl: `local-staged://engenox/demo-site/pull/${req.conflictId.slice(0, 8)}`,
  dialDecision: 1,
  blocked: false,
}));

vi.mock("../src/client/actionClient.js", () => ({
  proposeIntervention: proposeInterventionActionMock,
}));

const callStartMeasurementMock = vi.fn().mockImplementation(async (req: { interventionId: string }) => ({
  outcomeId: `outcome-${req.interventionId}`,
  treatmentTime: new Date("2026-12-13T08:00:00Z"),
}));

const callRecordMeasurementMock = vi.fn().mockResolvedValue({
  recorded: true,
  foreignChangeDetected: false,
  foreignChangeReason: "",
});

vi.mock("../src/client/measurementClient.js", () => ({
  callStartMeasurement: callStartMeasurementMock,
  callRecordMeasurement: callRecordMeasurementMock,
}));

describe("AtlasCycle 4-Phase Real Brand Card Loop", () => {
  it("runs website crawl + 3 buyer queries, detects COMPETITOR_DISTORTION, drafts capped schema/brief fixes, stages PRs, and records baseline", async () => {
    runRichSurfaceProbeMock.mockReset();
    runWebsiteCrawlMock.mockReset();
    proposeInterventionActionMock.mockClear();
    callStartMeasurementMock.mockClear();
    callRecordMeasurementMock.mockClear();

    runWebsiteCrawlMock.mockResolvedValue({
      score: { overall: 64 },
      robots: { found: true, botAccess: [{ bot: "OAI-SearchBot", allowed: true }] },
      llmsTxt: { found: false, soft404: false },
      pages: [{ url: "https://web.giva.co/", jsonLdTypes: [] }], // Missing Organization + Product/FAQPage
      findings: [],
    });

    const seenQueries: string[] = [];
    runRichSurfaceProbeMock.mockImplementation(async (input: { surface: string; query: string }) => {
      seenQueries.push(`${input.surface}:${input.query}`);

      if (input.surface === "GEMINI" && /best Jewellery/i.test(input.query)) {
        // Brand omitted on unbranded service query while competitor CaratLane is mentioned -> COMPETITOR_DISTORTION
        return {
          observations: [
            {
              id: "obs-gemini-cat-1",
              surface: "GEMINI",
              providerMode: "live_api",
              query: input.query,
              answerSnippet: "Top Indian jewellery brands include Tanishq and CaratLane.",
              cited: false,
              brandDomainCited: false,
              citedSources: [],
              stance: "OMITTED",
              sampleCount: 1,
              citationCount: 0,
              confidence: 0,
              ciLower: 0,
              ciUpper: 0.79,
              assertionsFound: 0,
              latencyMs: 850,
              observedAt: "2026-12-13T08:00:00Z",
              consentStatus: "GRANTED",
              identificationStrategy: "RCT_ELIGIBLE",
              extractStatus: "OK",
              extractModelId: "groq/llama-3.1-8b-instant",
              extractGrounded: true,
              kgNodeIds: ["tenant-local-dev-giva-obs-gemini-cat-1", "sa:giva:GEMINI"],
              conflictId: "gemini-competitor_distortion-obs-gemini-cat-1",
              conflictType: "COMPETITOR_DISTORTION",
            },
          ],
        };
      }

      if (input.surface === "GEMINI") {
        return {
          observations: [
            {
              id: "obs-gemini-brand-1",
              surface: "GEMINI",
              providerMode: "live_api",
              query: input.query,
              answerSnippet:
                "Because there are two well-known companies named Giva, starting with Giva, Inc. (Cloud SaaS).",
              cited: false,
              brandDomainCited: false,
              citedSources: [],
              stance: "MISREPRESENTED",
              sampleCount: 1,
              citationCount: 0,
              confidence: 0,
              ciLower: 0,
              ciUpper: 0.79,
              assertionsFound: 0,
              latencyMs: 920,
              observedAt: "2026-12-13T08:00:00Z",
              consentStatus: "GRANTED",
              identificationStrategy: "RCT_ELIGIBLE",
              extractStatus: "OK",
              extractModelId: "groq/llama-3.1-8b-instant",
              extractGrounded: true,
              kgNodeIds: ["tenant-local-dev-giva-obs-gemini-brand-1", "sa:giva:GEMINI"],
              conflictId: "gemini-ambiguous-obs-gemini-brand-1",
              conflictType: "AMBIGUOUS",
            },
          ],
        };
      }

      return {
        observations: [
          {
            id: "obs-chatgpt-1",
            surface: "CHATGPT",
            providerMode: "live_web_grounded",
            query: input.query,
            answerSnippet:
              "GIVA Jewellery is a leading Indian D2C silver jewellery brand.",
            cited: true,
            brandDomainCited: true,
            citedSources: ["https://web.giva.co/"],
            stance: "NEUTRAL",
            sampleCount: 1,
            citationCount: 1,
            confidence: 0.87,
            ciLower: 0,
            ciUpper: 0,
            assertionsFound: 1,
            latencyMs: 420,
            observedAt: "2026-12-13T08:00:00Z",
          },
        ],
      };
    });

    const {
      runPerceptionPhase,
      runDecisionPhase,
      runActionPhase,
      runMeasurementPhase,
    } = await import("../src/activities/atlasCycleActivities.js");

    const brandOverride = {
      name: "Giva",
      website: "https://web.giva.co",
      description: "D2C sterling silver and lab-grown diamond jewellery brand in India.",
      industry: "Jewellery",
      founded: "2019",
      hq: "Bengaluru, India",
      founders: ["Ishendra Agarwal"],
      competitors: [{ name: "CaratLane", website: "https://www.caratlane.com", industry: "Jewellery" }],
    };

    // Phase 1: Perception
    const perception = await runPerceptionPhase({
      tenantId: "tenant-local-dev",
      surfaceIds: ["GEMINI", "CHATGPT"],
      idempotencyKey: "cycle-real-1-perception",
      brandCardOverride: brandOverride,
    });

    expect(runWebsiteCrawlMock).toHaveBeenCalledTimes(1);
    // 3 auto-generated buyer queries * 2 surfaces = 6 probe invocations
    expect(seenQueries).toHaveLength(6);
    expect(seenQueries[0]).toContain("Who are the best Jewellery companies");
    expect(perception.completedSurfaces).toEqual(["GEMINI", "CHATGPT"]);
    expect(perception.kgNodesWritten).toBeGreaterThanOrEqual(2);
    expect(perception.extractLiveCount).toBeGreaterThanOrEqual(1);
    expect(runRichSurfaceProbeMock).toHaveBeenCalledWith(
      expect.objectContaining({ competitors: ["CaratLane"] }),
    );

    const crawlMissing = perception.conflicts?.find(
      (c) => c.surface === "CRAWLER" && c.missingSchemas?.includes("Organization"),
    );
    expect(crawlMissing).toBeDefined();

    const compDistortion = perception.conflicts?.find(
      (c) => c.conflictType === "COMPETITOR_DISTORTION",
    );
    expect(compDistortion).toBeDefined();
    expect(compDistortion?.mentionedCompetitors).toContain("CaratLane");

    const ambiguous = perception.conflicts?.find((c) => c.conflictType === "AMBIGUOUS");
    expect(ambiguous).toBeDefined();

    // Phase 2: Decision (capped: 1 schemaJsonLd + up to 2 contentBriefs)
    const decision = await runDecisionPhase({
      tenantId: "tenant-local-dev",
      conflictIds: perception.conflictIds,
      brandCard: create(BrandCardSchema, { id: "bc-1", tenantId: "tenant-local-dev" }),
      idempotencyKey: "cycle-real-1-decision",
      conflicts: perception.conflicts,
      brandCardOverride: brandOverride,
    });

    expect(decision.interventions?.length).toBeLessThanOrEqual(3);
    const schemaDrafts = decision.interventions?.filter((i) => i.artifactKind === "schemaJsonLd") ?? [];
    const briefDrafts = decision.interventions?.filter((i) => i.artifactKind === "contentBrief") ?? [];
    expect(schemaDrafts).toHaveLength(1);
    expect(briefDrafts.length).toBeGreaterThanOrEqual(1);
    expect(briefDrafts.length).toBeLessThanOrEqual(2);

    // Verify DiffReviewer safety invariants:
    // 1. schemaJsonLd must be single-line JSON containing schema.org
    expect(schemaDrafts[0]?.payload.includes("\n")).toBe(false);
    expect(schemaDrafts[0]?.payload).toContain('"@context":"https://schema.org"');
    expect(schemaDrafts[0]?.payload).toContain('"name":"Giva"');

    // 2. contentBrief must contain zero raw http:// or https:// schemes
    for (const brief of briefDrafts) {
      expect(brief.payload).not.toMatch(/https?:\/\//i);
      expect(brief.payload).toContain("web.giva.co");
    }

    // Phase 3: Action
    const action = await runActionPhase({
      tenantId: "tenant-local-dev",
      interventionIds: decision.interventionIds,
      idempotencyKey: "cycle-real-1-action",
      interventions: decision.interventions,
    });

    expect(action.proposalIds.length).toBe(decision.interventions?.length);

    // Phase 4: Measurement
    const measurement = await runMeasurementPhase({
      tenantId: "tenant-local-dev",
      proposalIds: action.proposalIds,
      idempotencyKey: "cycle-real-1-measurement",
      surfaceIds: perception.completedSurfaces,
      baselineCitationRate: perception.baselineCitationRate,
    });

    expect(measurement.outcomeIds.length).toBe(action.proposalIds.length);
    expect(callStartMeasurementMock).toHaveBeenCalledTimes(action.proposalIds.length);
    expect(callRecordMeasurementMock).toHaveBeenCalledTimes(action.proposalIds.length);
  });

  it("extracts item.params.params directly from DecisionService ProposedIntervention protobuf shape without falling back", async () => {
    const { InterventionParamsSchema } = await import("@engenox/contracts/entity/v1/intervention");
    const { ConflictType } = await import("@engenox/contracts/entity/v1/conflict");
    const { ProposedInterventionSchema } = await import("@engenox/contracts/service/v1/decision");
    const { AdjudicateResponseSchema } = await import("@engenox/contracts/service/v1/gateway");
    const { runDecisionPhase } = await import("../src/activities/atlasCycleActivities.js");

    const conflicts = [
      {
        conflictId: "crawl-missing-schema-1",
        conflictType: "MISSING" as const,
        surface: "CRAWLER",
        query: "Structured data audit",
        aiClaim: "Missing Organization JSON-LD",
        brandTruth: "Giva — Indian D2C silver jewellery brand",
        cited: false,
        missingSchemas: ["Organization"],
      },
      {
        conflictId: "gemini-comp-1",
        conflictType: "COMPETITOR_DISTORTION" as const,
        surface: "GEMINI",
        query: "Best Indian silver jewellery",
        aiClaim: "CaratLane and Tanishq lead",
        brandTruth: "Giva — Indian D2C silver jewellery brand",
        cited: false,
        mentionedCompetitors: ["CaratLane"],
      },
      {
        conflictId: "chatgpt-wrong-2",
        conflictType: "WRONG" as const,
        surface: "CHATGPT",
        query: "What is Giva?",
        aiClaim: "Outdated statement",
        brandTruth: "Giva — Indian D2C silver jewellery brand",
        cited: true,
      },
      {
        conflictId: "perplexity-missing-4",
        conflictType: "MISSING" as const,
        surface: "PERPLEXITY",
        query: "Silver gifts",
        aiClaim: "Omitted",
        brandTruth: "Giva — Indian D2C silver jewellery brand",
        cited: false,
      },
    ];

    proposeInterventionsMock.mockImplementationOnce(async (req: { conflictIds: string[] }) => {
      // Top-3 cap must keep at most 3 prioritized conflicts before calling Decision
      expect(req.conflictIds.length).toBeLessThanOrEqual(3);
      return {
        traceId: "trace-live-decision-1",
        interventions: [
          create(ProposedInterventionSchema, {
            conflictId: "crawl-missing-schema-1",
            critiquePassed: true,
            adjudicate: create(AdjudicateResponseSchema, {
              conflictType: ConflictType.MISSING,
            }),
            params: create(InterventionParamsSchema, {
              params: {
                case: "schemaJsonLd",
                value: '{"@context":"https://schema.org","@type":"Organization","name":"Giva"}',
              },
            }),
          }),
          create(ProposedInterventionSchema, {
            conflictId: "gemini-comp-1",
            critiquePassed: true,
            adjudicate: create(AdjudicateResponseSchema, {
              conflictType: ConflictType.COMPETITOR_DISTORTION,
            }),
            params: create(InterventionParamsSchema, {
              params: {
                case: "contentBrief",
                value: "# LLM Drafted Content Brief\n\nTarget https://web.giva.co comparison.",
              },
            }),
          }),
        ],
      };
    });

    const res = await runDecisionPhase({
      tenantId: "tenant-local-dev",
      conflictIds: conflicts.map((c) => c.conflictId),
      brandCard: create(BrandCardSchema, { id: "bc-1", tenantId: "tenant-local-dev" }),
      idempotencyKey: "decision-live-proto-1",
      conflicts,
      brandCardOverride: { name: "Giva", website: "https://web.giva.co" },
    });

    const schemaItem = res.interventions?.find((i) => i.conflictId === "crawl-missing-schema-1");
    expect(schemaItem?.artifactKind).toBe("schemaJsonLd");
    expect(schemaItem?.surface).toBe("CRAWLER");
    expect(schemaItem?.payload).toBe(
      '{"@context":"https://schema.org","@type":"Organization","name":"Giva"}',
    );

    const compItem = res.interventions?.find((i) => i.conflictId === "gemini-comp-1");
    expect(compItem?.artifactKind).toBe("contentBrief");
    expect(compItem?.conflictType).toBe("COMPETITOR_DISTORTION");
    expect(compItem?.surface).toBe("GEMINI");
    expect(compItem?.payload).toContain("# LLM Drafted Content Brief");
    expect(compItem?.payload).not.toMatch(/https?:\/\//i);
  });

  it("fails closed with zero un-critiqued interventions when DecisionService returns fallback or Critique fails", async () => {
    const { runDecisionPhase } = await import("../src/activities/atlasCycleActivities.js");
    proposeInterventionsMock.mockResolvedValueOnce({
      interventions: [],
      traceId: "trace-fallback-empty",
    });

    const emptyRes = await runDecisionPhase({
      tenantId: "tenant-local-dev",
      conflictIds: ["conf-1"],
      brandCard: create(BrandCardSchema, { id: "bc-1", tenantId: "tenant-local-dev" }),
      idempotencyKey: "decision-fail-closed-temporal",
      conflicts: [
        {
          conflictId: "conf-1",
          conflictType: "MISSING",
          surface: "GEMINI",
          query: "What does Giva do?",
          aiClaim: "Omitted",
          brandTruth: "Giva sells silver jewellery",
          cited: false,
        },
      ],
    });
    expect(emptyRes.interventions).toEqual([]);
    expect(emptyRes.interventionIds).toEqual([]);
  });
});
