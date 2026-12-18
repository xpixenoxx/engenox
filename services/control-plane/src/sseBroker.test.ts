// sseBroker.test.ts — Tests for the bounded ring-buffer SSE broker and /v1/events/stream endpoint.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signHs256Jwt } from "./auth.js";
import { app, sseBroker } from "./index.js";
import { createSseBroker } from "./sseBroker.js";

describe("createSseBroker", () => {
  it("enforces bounded ring buffer per tenant and isolates tenants strictly", () => {
    const broker = createSseBroker({ maxBufferPerTenant: 3 });

    broker.publish("tenant-a", "cycle_phase", { step: 1 });
    broker.publish("tenant-a", "cycle_phase", { step: 2 });
    broker.publish("tenant-b", "degradation_alert", { active: true });
    broker.publish("tenant-a", "cycle_phase", { step: 3 });
    broker.publish("tenant-a", "cycle_phase", { step: 4 });

    const bufferedA = broker.getBufferedEvents("tenant-a");
    expect(bufferedA).toHaveLength(3);
    expect(bufferedA.map((e) => e.data.step)).toEqual([2, 3, 4]);

    const bufferedB = broker.getBufferedEvents("tenant-b");
    expect(bufferedB).toHaveLength(1);
    expect(bufferedB[0]?.tenantId).toBe("tenant-b");

    const replayedA = broker.getBufferedEvents("tenant-a", 2);
    expect(replayedA.map((e) => e.seq)).toEqual([3, 4]);
  });

  it("replays buffered events after Last-Event-ID on subscribe and cleans up unsubscribe", () => {
    const broker = createSseBroker({ maxBufferPerTenant: 10 });
    broker.publish("tenant-x", "probe_partial", { seqTag: "first" });
    broker.publish("tenant-x", "probe_partial", { seqTag: "second" });
    broker.publish("tenant-x", "probe_partial", { seqTag: "third" });

    const received: string[] = [];
    const unsubscribe = broker.subscribe(
      "tenant-x",
      (env) => {
        received.push(String(env.data.seqTag));
      },
      1,
    );

    expect(received).toEqual(["second", "third"]);
    expect(broker.subscriberCount("tenant-x")).toBe(1);

    broker.publish("tenant-x", "cycle_phase", { seqTag: "fourth" });
    expect(received).toEqual(["second", "third", "fourth"]);

    unsubscribe();
    unsubscribe();
    expect(broker.subscriberCount("tenant-x")).toBe(0);
  });
});

describe("Control Plane GET /v1/events/stream", () => {
  const prevSecret = process.env.JWT_SECRET;
  const prevDisablePoll = process.env.SSE_DISABLE_BACKGROUND_POLL;

  beforeEach(() => {
    process.env.JWT_SECRET = "test-control-plane-sse-secret";
    process.env.SSE_DISABLE_BACKGROUND_POLL = "true";
  });

  afterEach(() => {
    if (prevSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = prevSecret;
    }
    if (prevDisablePoll === undefined) {
      delete process.env.SSE_DISABLE_BACKGROUND_POLL;
    } else {
      process.env.SSE_DISABLE_BACKGROUND_POLL = prevDisablePoll;
    }
  });

  it("rejects unauthenticated requests with 401 and cross-tenant workflowId with 403", async () => {
    const unauth = await app.request("/v1/events/stream");
    expect(unauth.status).toBe(401);

    const jwt = signHs256Jwt(
      { sub: "user-1", tenant_id: "tenant-sse-1", exp: Math.floor(Date.now() / 1000) + 300 },
      process.env.JWT_SECRET!,
    );
    const forbidden = await app.request("/v1/events/stream?workflowId=other-tenant-wf-1", {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(forbidden.status).toBe(403);
  });

  it("streams connected frame and published tenant events over text/event-stream", async () => {
    const jwt = signHs256Jwt(
      { sub: "user-1", tenant_id: "tenant-sse-2", exp: Math.floor(Date.now() / 1000) + 300 },
      process.env.JWT_SECRET!,
    );

    const res = await app.request("/v1/events/stream?workflowId=tenant-sse-2-wf-99", {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    const firstChunk = decoder.decode(first.value);
    expect(firstChunk).toContain("event: connected");
    expect(firstChunk).toContain("tenant-sse-2");

    sseBroker.publish("tenant-sse-2", "cycle_phase", {
      workflowId: "tenant-sse-2-wf-99",
      phase: "DECISION_RUNNING",
    });

    const second = await reader.read();
    const secondChunk = decoder.decode(second.value);
    expect(secondChunk).toContain("event: cycle_phase");
    expect(secondChunk).toContain("DECISION_RUNNING");

    await reader.cancel();
  });
});
