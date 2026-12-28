import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateApiKey } from "../../src/auth/keys";
import { insertApiKey } from "../../src/db/api-keys";
import { ClearGraphSchema } from "../../src/schemas/synthesis";
import {
  buildCommunitiesService,
  clearGraphService,
  createKeyService,
  getStatusService,
  importRecordsService,
  resolveServiceDeps,
  revokeKeyService,
} from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
import { makeApiKeyAuth, makeBootstrapAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { createStubWorkflowBindings } from "../helpers/pure";

const testEnv = env as unknown as TestAppEnv;

describe("src/services: admin, status, and build_communities hardening", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it("prevents group-restricted admin keys from revoking unrestricted or other-group keys", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    const unrestricted = await generateApiKey(testEnv.API_KEY_PEPPER);
    const otherGroup = await generateApiKey(testEnv.API_KEY_PEPPER);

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

    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
    });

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

  it("evaluates bootstrap-only vector_capacity_warning against configurable VECTOR_CAPACITY_LIMIT", async () => {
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
    const bootstrapAuth = makeBootstrapAuth();

    const paidDeps = resolveServiceDeps(testEnv, { db: testEnv.DB, vectorize: vecClient });
    for (const [count, expected] of [
      [23_896, false],
      [15_999_999, false],
      [16_000_000, true],
    ] as const) {
      describeSpy.mockResolvedValueOnce(mockDescribe(count));
      const res = await getStatusService(paidDeps, bootstrapAuth, { tenant_id: "t-sec" });
      expect(res.vector_capacity_warning).toBe(expected);
      expect(res.vector_count).toBe(count);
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
      const res = await getStatusService(freeOverrideDeps, bootstrapAuth, { tenant_id: "t-sec" });
      expect(res.vector_capacity_warning).toBe(expected);
    }
  });

  it("redacts global vector_capacity_warning and vector_count from non-bootstrap tenant keys", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    const vecClient = new TenantVectorizeClient(new MockVectorize());
    const describeSpy = vi.spyOn(vecClient, "describe");
    const deps = resolveServiceDeps(
      { ...testEnv, VECTOR_CAPACITY_LIMIT: "1" },
      { db: testEnv.DB, vectorize: vecClient },
    );

    for (const scopes of [["read"], ["read", "write", "admin"]] as const) {
      const res = await getStatusService(
        deps,
        makeApiKeyAuth({ tenantId: "t-sec", keyId: "k-status", scopes: [...scopes] }),
      );
      expect(res).not.toHaveProperty("vector_capacity_warning");
      expect(res).not.toHaveProperty("vector_count");
    }
    expect(describeSpy).not.toHaveBeenCalled();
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

  it("rejects empty group_ids: [] on ClearGraphSchema and clearGraphService without escalating to tenant wipe", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    await testEnv.DB.prepare(
      `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
       VALUES ('t-sec', 'e-keep', 'group-a', 'Keep', 'keep', '[]', '', 'h1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
    ).run();

    const adminAuth = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-admin",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
    });

    expect(ClearGraphSchema.safeParse({ group_ids: [] }).success).toBe(false);
    await expect(
      clearGraphService(deps, adminAuth, { group_ids: [], dry_run: true }),
    ).rejects.toMatchObject({ status: 400, code: "validation_error" });
    await expect(
      clearGraphService(deps, adminAuth, { group_id: "group-a", group_ids: [], dry_run: true }),
    ).rejects.toMatchObject({ status: 400, code: "validation_error" });

    // Defense-in-depth check in clearGraphService if schema validation were bypassed
    const safeParseSpy = vi.spyOn(ClearGraphSchema, "safeParse").mockReturnValueOnce({
      success: true,
      data: { group_ids: [], dry_run: true },
    } as ReturnType<typeof ClearGraphSchema.safeParse>);
    try {
      await expect(
        clearGraphService(deps, adminAuth, { group_ids: [], dry_run: true }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_input" });
    } finally {
      safeParseSpy.mockRestore();
    }

    const row = await testEnv.DB.prepare(
      "SELECT uuid FROM entities WHERE tenant_id = 't-sec' AND uuid = 'e-keep'",
    ).first<{ uuid: string }>();
    expect(row?.uuid).toBe("e-keep");
  });

  it("rejects intra-batch conflicting group_id values for duplicate edge UUIDs in importRecordsService", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec", name: "Sec Tenant" });
    const adminAuth = makeApiKeyAuth({
      tenantId: "t-sec",
      keyId: "k-admin",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
    });

    await expect(
      importRecordsService(deps, adminAuth, {
        entities: [
          { uuid: "ent-a1", group_id: "group-a", name: "A1", labels: [], summary: "" },
          { uuid: "ent-a2", group_id: "group-a", name: "A2", labels: [], summary: "" },
          { uuid: "ent-b1", group_id: "group-b", name: "B1", labels: [], summary: "" },
          { uuid: "ent-b2", group_id: "group-b", name: "B2", labels: [], summary: "" },
        ],
        edges: [
          {
            uuid: "edge-dup",
            group_id: "group-a",
            source_node_uuid: "ent-a1",
            target_node_uuid: "ent-a2",
            name: "REL",
            fact: "First group",
            episodes: [],
          },
          {
            uuid: "edge-dup",
            group_id: "group-b",
            source_node_uuid: "ent-b1",
            target_node_uuid: "ent-b2",
            name: "REL",
            fact: "Conflicting group",
            episodes: [],
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 409, code: "group_conflict" });

    const edgeCount = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM edges WHERE tenant_id = 't-sec'",
    ).first<{ count: number }>();
    expect(Number(edgeCount?.count ?? 0)).toBe(0);
  });

  it("blocks secrets in importRecordsService (SEC-005), enforces strict schemas (SEC-011), and enforces key lineage + minter active recheck (SEC-015)", async () => {
    await seedTenant(testEnv.DB, { id: "t-sec-ops", name: "Sec Ops Tenant" });
    const bootstrapAuth = {
      kind: "bootstrap" as const,
      tenantId: "__platform__",
      keyId: "bootstrap",
      scopes: ["read", "write", "admin"] as ("read" | "write" | "admin")[],
      allowedGroupIds: null,
    };
    const loggedEvents: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const deps = resolveServiceDeps(testEnv, {
      vectorize: new TenantVectorizeClient(new MockVectorize()),
      logger: {
        info(msg: string, fields: Record<string, unknown>) {
          loggedEvents.push({ msg, fields });
        },
        warn() {},
        error() {},
        debug() {},
      } as unknown as import("../../src/observability/logger").StructuredLogger,
    });

    // SEC-005: secret in import attributes rejected before D1 writes
    const fgSecret = ["fg", "0123456789abcdef", "A".repeat(24)].join("_");
    await expect(
      importRecordsService(deps, bootstrapAuth, {
        tenant_id: "t-sec-ops",
        entities: [
          {
            uuid: "imp-sec-1",
            group_id: "g1",
            name: "Clean",
            attributes: { leaked: fgSecret },
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400, code: "secret_detected" });

    // SEC-011: camelCase/unknown restriction fields on createKeyService rejected with 400 & 0 rows
    await expect(
      createKeyService(deps, bootstrapAuth, {
        tenant_id: "t-sec-ops",
        scopes: ["read"],
        allowedGroupIds: ["g1"],
      }),
    ).rejects.toMatchObject({ status: 400, code: "validation_error" });
    await expect(
      clearGraphService(deps, bootstrapAuth, {
        tenant_id: "t-sec-ops",
        group_typo: "g1",
        dry_run: true,
      }),
    ).rejects.toMatchObject({ status: 400, code: "validation_error" });

    // SEC-015: mint parent key via bootstrap, mint child key via parent, check lineage + log + revoke dry-run impact + revoked minter failure
    const parent = await createKeyService(deps, bootstrapAuth, {
      tenant_id: "t-sec-ops",
      scopes: ["read", "write", "admin"],
    });
    expect(parent.key.created_by_key_id).toBe("bootstrap");

    const parentAuth = makeApiKeyAuth({
      tenantId: "t-sec-ops",
      keyId: parent.key.id,
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    const child = await createKeyService(deps, parentAuth, {
      scopes: ["read"],
      allowed_group_ids: ["g1"],
    });
    expect(child.key.created_by_key_id).toBe(parent.key.id);

    const mintLog = loggedEvents.find(
      (e) => e.msg === "key_minted" && e.fields.key_id === child.key.id,
    );
    expect(mintLog).toBeDefined();
    expect(JSON.stringify(mintLog)).not.toContain(child.api_key);

    const dryRevoke = (await revokeKeyService(deps, bootstrapAuth, {
      tenant_id: "t-sec-ops",
      id: parent.key.id,
      dry_run: true,
    })) as unknown as { impact: { child_key_count: number; child_key_ids: string[] } };
    expect(dryRevoke.impact.child_key_count).toBe(1);
    expect(dryRevoke.impact.child_key_ids).toEqual([child.key.id]);

    // Revoking parent blocks subsequent child minting with 401 and 0 new rows
    await testEnv.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE tenant_id = ? AND id = ?")
      .bind(Date.now(), "t-sec-ops", parent.key.id)
      .run();
    await expect(createKeyService(deps, parentAuth, { scopes: ["read"] })).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });
});
