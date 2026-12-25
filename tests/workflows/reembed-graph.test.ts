import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "../../src/auth/types";
import { createApp } from "../../src/index";
import { sha256Hex } from "../../src/lib/crypto";
import { reembedGraphService, resolveServiceDeps } from "../../src/services/graphiti";
import type { AppEnv } from "../../src/types/env";
import type { ReembedGraphParams } from "../../src/types/workflows";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { ReembedGraphWorkflow } from "../../src/workflows/reembed-graph";
import { runReembedGraphPipeline } from "../../src/workflows/reembed-graph-pipeline";
import { createMockEmbeddingProvider } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { createRecordingStep } from "../helpers/workflows";

const testEnv = env as unknown as TestAppEnv;

describe("src/workflows/reembed-graph: feature-flagged bulk re-embedding Workflow & /v1/admin/reembed", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it("returns 403 feature_disabled when FEATURE_BULK_REEMBED is false", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });
    const app = createApp();
    const res = await app.fetch(
      new Request("https://example.test/v1/admin/reembed?dry_run=true", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-bootstrap-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-reembed", group_id: "main" }),
      }),
      {
        ...testEnv,
        BOOTSTRAP_ADMIN_TOKEN: "test-bootstrap-secret",
        CONFIRM_TOKEN_SECRET: "test-confirm-secret",
        FEATURE_BULK_REEMBED: "false",
      },
      {} as ExecutionContext,
    );

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("feature_disabled");
  });

  it("enforces two-phase dry_run -> confirm_token and enqueues ReembedGraphWorkflow when enabled", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES ('t-reembed', 'e1', 'main', 'Alpha', 'alpha', '[]', 'First node', 'old-hash-1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-reembed', 'e2', 'main', 'Beta', 'beta', '[]', 'Second node', 'old-hash-2', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO edges (tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at)
         VALUES ('t-reembed', 'ed1', 'main', 'e1', 'e2', 'LINKS', 'Alpha links Beta', 'old-edge-hash', '[]', '2026-12-06T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO communities (tenant_id, uuid, group_id, name, summary, member_entity_uuids, created_at, updated_at)
         VALUES ('t-reembed', 'c1', 'main', 'Cluster 1', 'Alpha and Beta cluster', '["e1","e2"]', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    const wfCreate = vi.fn(async () => ({ id: "reembed-wf-123" }));
    const auth = makeApiKeyAuth({
      tenantId: "t-reembed",
      keyId: "k-admin",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });

    const deps = resolveServiceDeps(
      {
        ...testEnv,
        CONFIRM_TOKEN_SECRET: "test-confirm-secret",
        FEATURE_BULK_REEMBED: "true",
        REEMBED_GRAPH_WORKFLOW: { create: wfCreate } as unknown as Workflow<ReembedGraphParams>,
      },
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
      },
    );

    // Phase 1: dry_run
    const dryRun = await reembedGraphService(deps, auth, { group_id: "main", dry_run: true });
    expect("confirm_token" in dryRun).toBe(true);
    if (!("confirm_token" in dryRun)) throw new Error("Expected confirm_token");
    expect(dryRun.impact).toEqual({
      entities: 2,
      edges: 1,
      communities: 1,
      total_vectors: 4,
    });
    expect(wfCreate).not.toHaveBeenCalled();

    // Phase 2: execute with confirm_token
    const queued = await reembedGraphService(deps, auth, {
      group_id: "main",
      confirm_token: dryRun.confirm_token,
    });
    expect(queued).toEqual({
      workflow_id: "reembed-wf-123",
      tenant_id: "t-reembed",
      group_id: "main",
      status: "queued",
    });
    expect(wfCreate).toHaveBeenCalledTimes(1);

    // Phase 2 replay must be rejected
    await expect(
      reembedGraphService(deps, auth, {
        group_id: "main",
        confirm_token: dryRun.confirm_token,
      }),
    ).rejects.toThrow();
  });

  it("re-embeds entities, edges, and communities in batches and updates text_sha256", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES ('t-reembed', 'e1', 'main', 'Alpha', 'alpha', '[]', 'First node', 'stale-hash', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-reembed', 'e2', 'main', 'Beta', 'beta', '[]', 'Second node', 'stale-hash', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO edges (tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at)
         VALUES ('t-reembed', 'ed1', 'main', 'e1', 'e2', 'LINKS', 'Alpha links Beta', 'stale-edge-hash', '[]', '2026-12-06T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO communities (tenant_id, uuid, group_id, name, summary, member_entity_uuids, created_at, updated_at)
         VALUES ('t-reembed', 'c1', 'main', 'Cluster 1', 'Alpha and Beta cluster', '["e1","e2"]', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    const mockVec = new MockVectorize();
    const vectorize = new TenantVectorizeClient(mockVec);
    const embedding = createMockEmbeddingProvider();
    const { step, stepNames } = createRecordingStep();

    const result = await runReembedGraphPipeline(
      { db: testEnv.DB, vectorize, embedding, step },
      { tenantId: "t-reembed", groupId: "main" },
    );

    expect(result).toEqual({
      tenantId: "t-reembed",
      groupId: "main",
      entitiesReembedded: 2,
      edgesReembedded: 1,
      communitiesReembedded: 1,
      totalVectors: 4,
    });
    expect(stepNames).toEqual([
      "reembed-entities-batch-1",
      "reembed-edges-batch-1",
      "reembed-communities-batch-1",
    ]);

    const described = await vectorize.describe();
    expect(described.vectorCount).toBe(4);
    const entityVecId = await toVectorId("t-reembed", "e", "e1");
    await expect(mockVec.getByIds([entityVecId])).resolves.toHaveLength(1);

    const updatedEntity = await testEnv.DB.prepare(
      "SELECT text_sha256 FROM entities WHERE tenant_id = 't-reembed' AND uuid = 'e1'",
    ).first<{ text_sha256: string }>();
    expect(updatedEntity?.text_sha256).toBe(await sha256Hex("Alpha\nFirst node"));

    const updatedEdge = await testEnv.DB.prepare(
      "SELECT text_sha256 FROM edges WHERE tenant_id = 't-reembed' AND uuid = 'ed1'",
    ).first<{ text_sha256: string }>();
    expect(updatedEdge?.text_sha256).toBe(await sha256Hex("LINKS\nAlpha links Beta"));

    const updatedComm = await testEnv.DB.prepare(
      "SELECT text_sha256 FROM communities WHERE tenant_id = 't-reembed' AND uuid = 'c1'",
    ).first<{ text_sha256: string }>();
    expect(updatedComm?.text_sha256).toBe(await sha256Hex("Cluster 1\nAlpha and Beta cluster"));
  });

  it("enforces admin scope before feature flag and uses keyset pagination across >50 entities", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });

    // Non-admin caller gets insufficient_scope even when FEATURE_BULK_REEMBED is false (no oracle)
    const readAuth = makeApiKeyAuth({
      tenantId: "t-reembed",
      keyId: "k-read",
      scopes: ["read"],
      allowedGroupIds: null,
    });
    const depsOff = resolveServiceDeps(
      {
        ...testEnv,
        CONFIRM_TOKEN_SECRET: "test-confirm-secret",
        FEATURE_BULK_REEMBED: "false",
      },
      { db: testEnv.DB, vectorize: new TenantVectorizeClient(new MockVectorize()) },
    );
    await expect(
      reembedGraphService(depsOff, readAuth, { group_id: "main", dry_run: true }),
    ).rejects.toMatchObject({ code: "insufficient_scope", status: 403 });

    // Multi-batch keyset pagination (> REEMBED_BATCH_SIZE = 50)
    const inserts: D1PreparedStatement[] = [];
    for (let i = 1; i <= 55; i++) {
      const id = `e-${String(i).padStart(3, "0")}`;
      inserts.push(
        testEnv.DB.prepare(
          `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
             VALUES ('t-reembed', ?, 'main', ?, ?, '[]', 'summary', 'old', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        ).bind(id, `Node ${i}`, `node ${i}`),
      );
    }
    await testEnv.DB.batch(inserts.slice(0, 50));
    await testEnv.DB.batch(inserts.slice(50));

    const mockVec = new MockVectorize();
    const vectorize = new TenantVectorizeClient(mockVec);
    const embedding = createMockEmbeddingProvider();
    const { step, stepNames } = createRecordingStep();

    const res = await runReembedGraphPipeline(
      { db: testEnv.DB, vectorize, embedding, step },
      { tenantId: "t-reembed", groupId: "main" },
    );
    expect(res.entitiesReembedded).toBe(55);
    expect(stepNames).toContain("reembed-entities-batch-1");
    expect(stepNames).toContain("reembed-entities-batch-2");
  });

  it("fails closed with AuthError(503, server_misconfigured) before getTenantById when DB or VECTORIZE is missing even with TEST_MIGRATIONS", async () => {
    const { step } = createRecordingStep();
    const event = {
      payload: { tenantId: "nonexistent-tenant", groupId: "main" },
      timestamp: new Date("2026-12-06T00:00:00.000Z"),
      instanceId: "reembed-missing-binding",
      workflowName: "reembed-graph-workflow",
    };

    expect(testEnv.TEST_MIGRATIONS).toBeDefined();

    const missingDbWorkflow = Object.assign(
      Object.create(ReembedGraphWorkflow.prototype) as ReembedGraphWorkflow,
      {
        env: {
          ...testEnv,
          DB: undefined as unknown as D1Database,
          VECTORIZE: new MockVectorize(),
        } as unknown as AppEnv,
      },
    );
    await expect(
      missingDbWorkflow.run(event, step as unknown as import("cloudflare:workers").WorkflowStep),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 503 &&
        error.code === "server_misconfigured" &&
        error.message === "DB binding is not configured",
    );

    const prepareSpy = vi.fn(() => {
      throw new Error("DB.prepare should not be called when VECTORIZE is missing");
    });
    const missingVecWorkflow = Object.assign(
      Object.create(ReembedGraphWorkflow.prototype) as ReembedGraphWorkflow,
      {
        env: {
          ...testEnv,
          DB: { prepare: prepareSpy } as unknown as D1Database,
          VECTORIZE: undefined as unknown as VectorizeIndex,
        } as unknown as AppEnv,
      },
    );
    await expect(
      missingVecWorkflow.run(event, step as unknown as import("cloudflare:workers").WorkflowStep),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 503 &&
        error.code === "server_misconfigured" &&
        error.message === "VECTORIZE binding is not configured",
    );
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("supports camelCase aliases and delegates CONFIRM_TOKEN_SECRET enforcement to runConfirmTokenGate", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });
    const wfCreate = vi.fn(async () => ({ id: "reembed-wf-camel" }));
    const auth = makeApiKeyAuth({
      tenantId: "t-reembed",
      keyId: "k-admin",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });

    const missingSecretDeps = resolveServiceDeps(
      {
        ...testEnv,
        CONFIRM_TOKEN_SECRET: "",
        FEATURE_BULK_REEMBED: "true",
        REEMBED_GRAPH_WORKFLOW: { create: wfCreate } as unknown as Workflow<ReembedGraphParams>,
      },
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
      },
    );
    await expect(
      reembedGraphService(missingSecretDeps, auth, { groupId: "main", dryRun: true }),
    ).rejects.toMatchObject({
      status: 503,
      code: "server_misconfigured",
      message: "CONFIRM_TOKEN_SECRET is not configured",
    });

    const deps = resolveServiceDeps(
      {
        ...testEnv,
        CONFIRM_TOKEN_SECRET: "test-confirm-secret",
        FEATURE_BULK_REEMBED: "true",
        REEMBED_GRAPH_WORKFLOW: { create: wfCreate } as unknown as Workflow<ReembedGraphParams>,
      },
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
      },
    );
    const dryRun = await reembedGraphService(deps, auth, {
      tenantId: "t-reembed",
      groupId: "main",
      dryRun: true,
    });
    expect("confirm_token" in dryRun).toBe(true);
    if (!("confirm_token" in dryRun)) throw new Error("Expected confirm_token");

    const queued = await reembedGraphService(deps, auth, {
      tenantId: "t-reembed",
      groupId: "main",
      confirmToken: dryRun.confirm_token,
    });
    expect(queued).toEqual({
      workflow_id: "reembed-wf-camel",
      tenant_id: "t-reembed",
      group_id: "main",
      status: "queued",
    });
    expect(wfCreate).toHaveBeenCalledTimes(1);
  });

  it("continues via enqueueContinuation when hitting maxBatchesPerKind and fails explicitly without a handler", async () => {
    await seedTenant(testEnv.DB, { id: "t-reembed", name: "Reembed Tenant" });
    const inserts: D1PreparedStatement[] = [];
    for (let i = 1; i <= 55; i++) {
      const id = `e-${String(i).padStart(3, "0")}`;
      inserts.push(
        testEnv.DB.prepare(
          `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
             VALUES ('t-reembed', ?, 'main', ?, ?, '[]', 'summary', 'old', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        ).bind(id, `Node ${i}`, `node ${i}`),
      );
    }
    await testEnv.DB.batch(inserts.slice(0, 50));
    await testEnv.DB.batch(inserts.slice(50));

    const vectorize = new TenantVectorizeClient(new MockVectorize());
    const embedding = createMockEmbeddingProvider();

    // Without enqueueContinuation -> explicit failure instead of silent truncation
    await expect(
      runReembedGraphPipeline(
        {
          db: testEnv.DB,
          vectorize,
          embedding,
          step: createRecordingStep().step,
          maxBatchesPerKind: 1,
        },
        { tenantId: "t-reembed", groupId: "main" },
      ),
    ).rejects.toThrow(/continuation/i);

    // With enqueueContinuation -> first run schedules continuation at cursor e-050; second finishes remaining 5
    const continuationPayloads: ReembedGraphParams[] = [];
    const firstRun = await runReembedGraphPipeline(
      {
        db: testEnv.DB,
        vectorize,
        embedding,
        step: createRecordingStep().step,
        maxBatchesPerKind: 1,
        enqueueContinuation: async (next) => {
          continuationPayloads.push(next);
          return "wf-cont-1";
        },
      },
      { tenantId: "t-reembed", groupId: "main" },
    );
    expect(firstRun.continued).toBe(true);
    expect(firstRun.continuationWorkflowId).toBe("wf-cont-1");
    expect(firstRun.entitiesReembedded).toBe(50);
    expect(continuationPayloads).toEqual([
      {
        tenantId: "t-reembed",
        groupId: "main",
        startKind: "entities",
        startCursor: "e-050",
      },
    ]);

    const nextPayload = continuationPayloads[0];
    if (!nextPayload) {
      throw new Error("Expected continuation payload");
    }
    const secondRun = await runReembedGraphPipeline(
      {
        db: testEnv.DB,
        vectorize,
        embedding,
        step: createRecordingStep().step,
        maxBatchesPerKind: 1,
      },
      nextPayload,
    );
    expect(secondRun.continued).toBeUndefined();
    expect(secondRun.entitiesReembedded).toBe(5);
    expect(secondRun.totalVectors).toBe(5);
  });
});
