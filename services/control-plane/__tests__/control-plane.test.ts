// __tests__/control-plane.test.ts — minimal control-plane service tests (M3-thin).
//
// Tests that the control-plane service imports without errors and
// the ConnectRPC handlers are correctly wired.

import { describe, it, expect } from "vitest";
import { create } from "@bufbuild/protobuf";

describe("control-plane service imports", () => {
  it("should import the main entry point", async () => {
    // The main entry point should be importable without Temporal running
    // (we're just testing type safety and exports)
    // We need to set PORT env var to avoid NaN
    process.env.PORT = "8081";
    const mod = await import("../src/index.js");
    // If import succeeds, the service structure is correct
    expect(mod).toBeDefined();
  }, { timeout: 10000 });

  it("should have ControlPlaneService schema available", async () => {
    const { ControlPlaneService } = await import(
      "@engenox/contracts/service/v1/controlplane"
    );
    expect(ControlPlaneService).toBeDefined();
    expect(ControlPlaneService.typeName).toBe("engenox.service.v1.ControlPlaneService");
  });

  it("should have StartAtlasCycleRequest schema", async () => {
    const { StartAtlasCycleRequestSchema } = await import(
      "@engenox/contracts/service/v1/controlplane"
    );

    const request = create(StartAtlasCycleRequestSchema, {
      tenantId: "test-tenant",
      idempotencyKey: "test-key",
      surfaceIds: ["surface-1"],
      brandCardOverride: {},
    });

    expect(request.tenantId).toBe("test-tenant");
    expect(request.idempotencyKey).toBe("test-key");
    expect(request.surfaceIds).toEqual(["surface-1"]);
  });

  it("should have GetAtlasCycleStatusResponse phase enum", async () => {
    const { GetAtlasCycleStatusResponse_Phase } = await import(
      "@engenox/contracts/service/v1/controlplane"
    );

    expect(GetAtlasCycleStatusResponse_Phase.PERCEPTION_RUNNING).toBe(1);
    expect(GetAtlasCycleStatusResponse_Phase.COMPLETED).toBe(5);
    expect(GetAtlasCycleStatusResponse_Phase.CANCELLED).toBe(7);
  });

  it("serves /health and mounts ConnectRPC at /engenox.service.v1.ControlPlaneService/*", async () => {
    const { createControlPlaneServer } = await import("../src/index.js");
    const server = createControlPlaneServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(healthRes.status).toBe(200);

      // Sending malformed JSON to the canonical ConnectRPC path must hit connectNodeAdapter (400 invalid_argument, NOT 404)
      const rpcRes = await fetch(
        `http://127.0.0.1:${port}/engenox.service.v1.ControlPlaneService/CancelAtlasCycle`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{invalid-json",
        }
      );
      expect(rpcRes.status).toBe(400);
      const rpcBody = await rpcRes.json() as { code?: string };
      expect(rpcBody.code).toBe("invalid_argument");

      // Unauthenticated StartAtlasCycle -> HTTP 401 (unauthenticated)
      const prevSecret = process.env.JWT_SECRET;
      process.env.JWT_SECRET = "test-control-plane-secret";
      try {
        const { signHs256Jwt } = await import("../src/index.js");

        const unauthRes = await fetch(
          `http://127.0.0.1:${port}/engenox.service.v1.ControlPlaneService/StartAtlasCycle`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tenantId: "tenant-a",
              idempotencyKey: "idem-1",
              surfaceIds: ["CHATGPT"],
            }),
          }
        );
        expect(unauthRes.status).toBe(401);
        const unauthBody = await unauthRes.json() as { code?: string };
        expect(unauthBody.code).toBe("unauthenticated");

        // JWT for tenant-a with mismatched body tenantId ("tenant-b") -> HTTP 403 (permission_denied)
        const tokenA = signHs256Jwt({ sub: "user-1", tenant_id: "tenant-a" }, "test-control-plane-secret");
        const mismatchRes = await fetch(
          `http://127.0.0.1:${port}/engenox.service.v1.ControlPlaneService/StartAtlasCycle`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${tokenA}`,
            },
            body: JSON.stringify({
              tenantId: "tenant-b",
              idempotencyKey: "idem-1",
              surfaceIds: ["CHATGPT"],
            }),
          }
        );
        expect(mismatchRes.status).toBe(403);
        const mismatchBody = await mismatchRes.json() as { code?: string };
        expect(mismatchBody.code).toBe("permission_denied");

        // JWT for tenant-a calling CancelAtlasCycle on tenant-b workflow -> HTTP 403 (permission_denied)
        const crossCancelRes = await fetch(
          `http://127.0.0.1:${port}/engenox.service.v1.ControlPlaneService/CancelAtlasCycle`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${tokenA}`,
            },
            body: JSON.stringify({
              workflowId: "tenant-b-idem-1",
              reason: "cross-tenant attempt",
            }),
          }
        );
        expect(crossCancelRes.status).toBe(403);
        const crossCancelBody = await crossCancelRes.json() as { code?: string };
        expect(crossCancelBody.code).toBe("permission_denied");
      } finally {
        if (prevSecret === undefined) {
          delete process.env.JWT_SECRET;
        } else {
          process.env.JWT_SECRET = prevSecret;
        }
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("verifies WorkOS RS256 JWTs via JWKS and rejects tampered signatures or alg=none", async () => {
    const { generateKeyPairSync, sign: cryptoSign } = await import("node:crypto");
    const { verifyRequestTenant } = await import("../src/index.js");

    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" }) as { kty?: string; n?: string; e?: string };
    const kid = "workos-test-key-1";

    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: "user-workos-1",
        org_id: "org_tenant_alpha",
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    ).toString("base64url");
    const signingInput = `${header}.${payload}`;
    const sig = cryptoSign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
    const validRs256Token = `${signingInput}.${sig}`;

    const jwksProvider = async () => [{ ...jwk, kid, alg: "RS256", use: "sig" }];
    const verified = await verifyRequestTenant(
      new Headers({ authorization: `Bearer ${validRs256Token}` }),
      "org_tenant_alpha",
      { jwksProvider }
    );
    expect(verified.tenantId).toBe("org_tenant_alpha");
    expect(verified.subject).toBe("user-workos-1");

    // Tampered signature must fail
    const tampered = `${signingInput}.${sig.slice(0, -2)}xx`;
    await expect(
      verifyRequestTenant(new Headers({ authorization: `Bearer ${tampered}` }), undefined, { jwksProvider })
    ).rejects.toMatchObject({ code: 16 });

    // alg: none must fail
    const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    await expect(
      verifyRequestTenant(new Headers({ authorization: `Bearer ${noneHeader}.${payload}.` }), undefined, { jwksProvider })
    ).rejects.toMatchObject({ code: 16 });
  });
});