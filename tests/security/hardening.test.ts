import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createJwksCache, verifyCloudflareAccessJwt } from "../../src/auth/cloudflare-access";
import { generateApiKey } from "../../src/auth/keys";
import { AuthError } from "../../src/auth/types";
import { insertApiKey } from "../../src/db/api-keys";
import { createApp } from "../../src/index";
import { redactText } from "../../src/observability/redact";
import { AddMemorySchema } from "../../src/schemas/core";
import { MAX_EPISODE_BODY_CHARS } from "../../src/schemas/primitives";
import {
  buildCommunitiesService,
  getStatusService,
  resolveServiceDeps,
  revokeKeyService,
} from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { createStubWorkflowBindings } from "../helpers/pure";

const testEnv = env as unknown as TestAppEnv;

describe("src/security + src/middleware/auth: pre-deploy security hardening", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it("fails closed with AuthError(503, server_misconfigured) when DB or VECTORIZE is missing even with TEST_MIGRATIONS", () => {
    const missingVectorizeEnv = {
      ...testEnv,
      VECTORIZE: undefined as unknown as VectorizeIndex,
    };
    expect(missingVectorizeEnv.TEST_MIGRATIONS).toBeDefined();
    expect(() => resolveServiceDeps(missingVectorizeEnv)).toThrow(AuthError);
    try {
      resolveServiceDeps(missingVectorizeEnv);
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({
        status: 503,
        code: "server_misconfigured",
        message: "VECTORIZE binding is not configured",
      });
    }

    const missingDbEnv = {
      ...testEnv,
      DB: undefined as unknown as D1Database,
    };
    expect(missingDbEnv.TEST_MIGRATIONS).toBeDefined();
    expect(() => resolveServiceDeps(missingDbEnv)).toThrow(AuthError);
    try {
      resolveServiceDeps(missingDbEnv);
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({
        status: 503,
        code: "server_misconfigured",
        message: "DB binding is not configured",
      });
    }
  });

  it("prevents group-restricted admin keys from revoking unrestricted or other-group keys", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    const pepper = "test-pepper-32-bytes-minimum-value";
    const unrestricted = await generateApiKey(pepper);
    const otherGroup = await generateApiKey(pepper);

    await insertApiKey(testEnv.DB, {
      id: unrestricted.keyId,
      tenantId: "t-sec",
      keyHash: unrestricted.keyHash,
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
      createdAt: Date.now(),
    });
    await insertApiKey(testEnv.DB, {
      id: otherGroup.keyId,
      tenantId: "t-sec",
      keyHash: otherGroup.keyHash,
      scopes: ["read"],
      allowedGroupIds: ["group-b"],
      createdAt: Date.now(),
    });

    const restrictedAdmin = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-admin-a",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: ["group-a"],
    });

    const deps = resolveServiceDeps(
      { ...testEnv, CONFIRM_TOKEN_SECRET: "test-confirm-secret" },
      { db: testEnv.DB, vectorize: new TenantVectorizeClient(new MockVectorize()) },
    );

    await expect(
      revokeKeyService(deps, restrictedAdmin, { id: unrestricted.keyId, dry_run: true }),
    ).rejects.toMatchObject({ code: "group_forbidden", status: 403 });

    await expect(
      revokeKeyService(deps, restrictedAdmin, { id: otherGroup.keyId, dry_run: true }),
    ).rejects.toMatchObject({ code: "group_forbidden", status: 403 });
  });

  it("scopes /v1/status counts to allowedGroupIds for group-restricted keys", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES ('t-sec', 'e-a', 'group-a', 'A', 'a', '[]', '', 'h1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-sec', 'e-b', 'group-b', 'B', 'b', '[]', '', 'h2', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
    });

    const restrictedRead = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-read-a",
      scopes: ["read"],
      allowedGroupIds: ["group-a"],
    });
    const status = await getStatusService(deps, restrictedRead);
    expect(status.counts.entities).toBe(1);
  });

  it("evaluates vector_capacity_warning against configurable VECTOR_CAPACITY_LIMIT", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    const vecClient = new TenantVectorizeClient(new MockVectorize());
    const describeSpy = vi.spyOn(vecClient, "describe");
    const mockDescribe = (vectorCount: number) => ({
      id: "mock-vectorize-id",
      name: "mock-vectorize",
      config: { dimensions: 768, metric: "cosine" as const },
      vectorsCount: vectorCount,
      vectorCount,
      dimensions: 768,
    });
    const readAuth = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-read-cap",
      scopes: ["read"],
    });

    const paidDeps = resolveServiceDeps(testEnv, { db: testEnv.DB, vectorize: vecClient });
    for (const [count, expected] of [
      [23_896, false],
      [15_999_999, false],
      [16_000_000, true],
    ] as const) {
      describeSpy.mockResolvedValueOnce(mockDescribe(count));
      const res = await getStatusService(paidDeps, readAuth);
      expect(res.vector_capacity_warning).toBe(expected);
    }

    const freeOverrideDeps = resolveServiceDeps(
      { ...testEnv, VECTOR_CAPACITY_LIMIT: "6510" },
      { db: testEnv.DB, vectorize: vecClient },
    );
    for (const [count, expected] of [
      [5_207, false],
      [5_208, true],
    ] as const) {
      describeSpy.mockResolvedValueOnce(mockDescribe(count));
      const res = await getStatusService(freeOverrideDeps, readAuth);
      expect(res.vector_capacity_warning).toBe(expected);
    }
  });

  it("throttles Cloudflare Access JWKS forceRefresh within 60s cooldown on unknown kid", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ keys: [] }), { status: 200 }),
    );
    const fakeHeader = btoa(JSON.stringify({ alg: "RS256", kid: "unknown-kid-1" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakePayload = btoa(
      JSON.stringify({ iss: "https://team.cloudflareaccess.com", aud: "aud1", exp: 9999999999 }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakeJwt = `${fakeHeader}.${fakePayload}.AAAA`;

    const accessEnv = {
      ...testEnv,
      CF_ACCESS_ENABLED: "true",
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud1",
    };

    const jwksCache = createJwksCache();
    await expect(
      verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
        fetchImpl: fetchMock,
        nowSec: 1_700_000_000,
        jwksCache,
      }),
    ).rejects.toMatchObject({ code: "cf_access_unauthorized" });
    await expect(
      verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
        fetchImpl: fetchMock,
        nowSec: 1_700_000_010,
        jwksCache,
      }),
    ).rejects.toMatchObject({ code: "cf_access_unauthorized" });

    // Only 1 JWKS fetch should have occurred within the 60s cooldown
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("redacts Google AIza and OpenAI sk- API keys in redactText()", () => {
    const syntheticGoogle = `AIza${"A".repeat(35)}`;
    const syntheticOpenAi = `sk-proj-${"B".repeat(28)}`;
    const redacted = redactText(`Upstream failed with ${syntheticGoogle} and ${syntheticOpenAi}`);
    expect(redacted).not.toContain(syntheticGoogle);
    expect(redacted).not.toContain(syntheticOpenAi);
    expect(redacted).toContain("AIza[REDACTED]");
    expect(redacted).toContain("sk-[REDACTED]");
  });

  it("enforces episode_body 32KB cap and bounded entity_types hints", () => {
    expect(
      AddMemorySchema.safeParse({
        name: "Huge episode",
        episode_body: "x".repeat(MAX_EPISODE_BODY_CHARS + 1),
      }).success,
    ).toBe(false);

    const tooManyTypes: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      tooManyTypes[`Type${i}`] = "desc";
    }
    expect(
      AddMemorySchema.safeParse({
        name: "Too many types",
        episode_body: "hello",
        entity_types: tooManyTypes,
      }).success,
    ).toBe(false);
  });

  it("enforces admin scope, group restrictions, and group-bound confirm_token on build_communities", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES ('t-sec', 'e-a1', 'group-a', 'Alice', 'alice', '[]', '', 'h1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-sec', 'e-b1', 'group-b', 'Bob', 'bob', '[]', '', 'h2', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    const workflows = createStubWorkflowBindings();
    const deps = resolveServiceDeps(
      {
        ...testEnv,
        ...workflows.envBindings,
        CONFIRM_TOKEN_SECRET: "test-confirm-secret",
      },
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
        nowMs: () => 1_765_000_000_000,
      },
    );

    const writeOnlyAuth = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-write-only",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });
    await expect(
      buildCommunitiesService(deps, writeOnlyAuth, { group_id: "group-a", dry_run: true }),
    ).rejects.toMatchObject({ code: "insufficient_scope", status: 403 });

    const restrictedAdmin = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-admin-a",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: ["group-a"],
    });
    await expect(
      buildCommunitiesService(deps, restrictedAdmin, { group_id: "group-b", dry_run: true }),
    ).rejects.toMatchObject({ code: "group_forbidden", status: 403 });

    const restrictedDry = await buildCommunitiesService(deps, restrictedAdmin, {
      group_id: "group-a",
      dry_run: true,
    });
    expect("confirm_token" in restrictedDry && restrictedDry.dry_run).toBe(true);
    if (!("confirm_token" in restrictedDry)) {
      throw new Error("Expected dry_run confirm_token result");
    }
    expect(restrictedDry.impact).toEqual({
      existing_communities: 0,
      entities: 1,
      active_edges: 0,
    });

    const restrictedExec = await buildCommunitiesService(deps, restrictedAdmin, {
      group_id: "group-a",
      confirm_token: restrictedDry.confirm_token,
    });
    expect(restrictedExec).toMatchObject({
      tenant_id: "t-sec",
      group_id: "group-a",
      status: "queued",
    });
    expect(workflows.buildCommunities.calls).toHaveLength(1);

    const unrestrictedAdmin = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-admin-all",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    const groupADry = await buildCommunitiesService(deps, unrestrictedAdmin, {
      group_id: "group-a",
      dry_run: true,
    });
    if (!("confirm_token" in groupADry)) {
      throw new Error("Expected dry_run confirm_token result");
    }
    await expect(
      buildCommunitiesService(deps, unrestrictedAdmin, {
        group_id: "group-b",
        confirm_token: groupADry.confirm_token,
      }),
    ).rejects.toMatchObject({ code: "confirm_token_invalid", status: 403 });
    expect(workflows.buildCommunities.calls).toHaveLength(1);
  });

  it("sets global security headers including HSTS and X-Frame-Options on /health", async () => {
    const app = createApp();
    const res = await app.fetch(
      new Request("https://brain.example.com/health"),
      testEnv,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
