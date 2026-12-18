// __tests__/temporal.test.ts — minimal temporal service tests (M3-thin).
//
// Tests that the temporal workflows and activities can be imported without errors.

import { describe, it, expect, vi } from "vitest";

// Mock the perception client before importing activities
vi.mock("../src/client/perceptionClient.js", () => ({
  probeSurface: vi.fn().mockResolvedValue({ assertions: [] }),
}));

// Mock the decision client before importing activities
vi.mock("../src/client/decisionClient.js", () => ({
  proposeInterventions: vi.fn().mockResolvedValue({ interventions: [], traceId: "test-trace" }),
}));

// Mock the action client before importing activities
const proposeInterventionMock = vi.fn().mockResolvedValue({
  proposalId: "prop-1",
  prUrl: "https://github.com/engenox/demo-site/pull/1",
  dialDecision: 1,
  blocked: false,
});
vi.mock("../src/client/actionClient.js", () => ({
  proposeIntervention: proposeInterventionMock,
}));

describe("temporal service imports", () => {
  it("should import activity implementations", async () => {
    const activities = await import("../src/activities/atlasCycleActivities.js");
    expect(typeof activities.runPerceptionPhase).toBe("function");
    expect(typeof activities.runDecisionPhase).toBe("function");
    expect(typeof activities.runActionPhase).toBe("function");
    expect(typeof activities.runMeasurementPhase).toBe("function");
  });

  it("should import intervention saga activities", async () => {
    const activities = await import("../src/activities/interventionSagaActivities.js");
    expect(typeof activities.checkAllowList).toBe("function");
    expect(typeof activities.runDiffReview).toBe("function");
    expect(typeof activities.runCedarGate).toBe("function");
    expect(typeof activities.createGitHubPr).toBe("function");
  });

  it("should import action activities", async () => {
    const activities = await import("../src/activities/actionActivities.js");
    expect(typeof activities.checkAllowList).toBe("function");
    expect(typeof activities.runDiffReview).toBe("function");
    expect(typeof activities.runCedarGate).toBe("function");
    expect(typeof activities.createGitHubPr).toBe("function");
  });

  it("should import workflow implementations", async () => {
    const workflows = await import("../src/workflows/atlasCycle.js");
    expect(typeof workflows.atlasCycle).toBe("function");
  });

  it("should import intervention saga workflow", async () => {
    const workflows = await import("../src/workflows/interventionSaga.js");
    expect(typeof workflows.interventionSaga).toBe("function");
  });

  it("should have correct activity signatures", async () => {
    const { runPerceptionPhase } = await import("../src/activities/atlasCycleActivities.js");
    const result = await runPerceptionPhase({
      tenantId: "test-tenant",
      surfaceIds: ["surface-1"],
      idempotencyKey: "test-key",
    });
    expect(result.conflictIds).toHaveLength(0);
    expect(result.traceId).toBe("test-key");
  });

  it("should have correct intervention activity signatures", async () => {
    const { runDiffReview } = await import("../src/activities/interventionSagaActivities.js");
    const result = await runDiffReview({
      tenantId: "test-tenant",
      params: { content: "safe content" },
    });
    expect(result.blocked).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  it("allows schema.org URLs in JSON-LD while blocking untrusted external URLs in diff review", async () => {
    const { runDiffReview, runCedarGate } = await import("../src/activities/interventionSagaActivities.js");

    const schemaResult = await runDiffReview({
      tenantId: "test-tenant",
      params: { schemaJsonLd: '{"@context":"https://schema.org","@type":"Organization","name":"Giva"}' },
    });
    expect(schemaResult.blocked).toBe(false);

    const blockedResult = await runDiffReview({
      tenantId: "test-tenant",
      params: { content: "check this https://example.com" },
    });
    expect(blockedResult.blocked).toBe(true);
    expect(blockedResult.reasons.some((r) => r.includes("External URL"))).toBe(true);

    const proposeGate = await runCedarGate({ tenantId: "test-tenant", params: { dialAction: "propose", axisCount: 0 } });
    expect(proposeGate.authorized).toBe(true);

    const deniedEscalate = await runCedarGate({ tenantId: "test-tenant", params: { dialAction: "escalate", axisCount: 2 } });
    expect(deniedEscalate.authorized).toBe(false);

    const allowedEscalate = await runCedarGate({ tenantId: "test-tenant", params: { dialAction: "escalate", axisCount: 3 } });
    expect(allowedEscalate.authorized).toBe(true);
  });

  it("runActionPhase calls ActionService client with tenantId and idempotencyKey", async () => {
    proposeInterventionMock.mockClear();
    const { runActionPhase } = await import("../src/activities/atlasCycleActivities.js");
    const res = await runActionPhase({
      tenantId: "tenant-a",
      interventionIds: ["int-1"],
      idempotencyKey: "cycle-1",
    });

    expect(proposeInterventionMock).toHaveBeenCalledTimes(1);
    expect(proposeInterventionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        conflictId: "int-1",
        idempotencyKey: "cycle-1-action-int-1",
      })
    );
    expect(res.proposalIds).toEqual(["prop-1"]);
  });

  it("checkAllowList fails closed when tenant has no configured allow-list", async () => {
    const prev = process.env.ACTION_TENANT_ALLOW_GLOBS;
    delete process.env.ACTION_TENANT_ALLOW_GLOBS;
    try {
      const { checkAllowList } = await import("../src/activities/interventionSagaActivities.js");
      const res = await checkAllowList({
        tenantId: "tenant-unconfigured",
        params: { schemaJsonLd: "{}" },
        githubRepo: "acme/site",
      });
      expect(res.allowed).toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.ACTION_TENANT_ALLOW_GLOBS;
      } else {
        process.env.ACTION_TENANT_ALLOW_GLOBS = prev;
      }
    }
  });
});