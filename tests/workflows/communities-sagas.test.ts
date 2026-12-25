import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AIProviderError } from "../../src/ai/provider";
import { AuthError } from "../../src/auth/types";
import { clusterEntitiesWithLabelPropagation } from "../../src/graph/communities";
import { summarizeSaga } from "../../src/graph/sagas";
import { sha256Hex } from "../../src/lib/crypto";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { BuildCommunitiesWorkflow } from "../../src/workflows/build-communities";
import {
  COMMUNITY_SUMMARIZE_BATCH_SIZE,
  runBuildCommunitiesPipeline,
} from "../../src/workflows/build-communities-pipeline";
import {
  createMockAIProviders,
  createMockEmbeddingProvider,
  createMockExtractionProvider,
  type RecordedMockEmbeddingProvider,
  type RecordedMockExtractionProvider,
} from "../helpers/ai";
import { makeApiKeyAuth, makeBootstrapAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const testEnv = env as unknown as TestAppEnv;
const BASE_ISO = "2026-12-06T00:00:00.000Z";

function makeMockEmbedding(): RecordedMockEmbeddingProvider {
  return createMockEmbeddingProvider({
    embed: (texts: string[]) =>
      texts.map((text, idx) =>
        makeBasisVector(text.length + idx * 13, text.length + idx * 13 + 7, 0.5),
      ),
  });
}

function makeMockExtraction(): RecordedMockExtractionProvider {
  let structuredCount = 0;
  let textCount = 0;

  return createMockExtractionProvider({
    model: "mock-model",
    extractStructured<T>(params: {
      system: string;
      prompt: string;
      schema: import("zod").ZodType<T>;
      schemaName: string;
    }): T {
      structuredCount += 1;
      const idx = structuredCount;
      const entityLine = params.prompt
        .split("\n")
        .find((line) => line.startsWith("- ") && !line.startsWith("- (none)"));
      const labelHint = entityLine ? entityLine.slice(2, 42).trim() : `Cluster ${idx}`;
      const candidate = {
        name: `Community ${idx}: ${labelHint}`,
        summary: `Synthesized community summary #${idx} based on ${labelHint}`,
      };
      const parsed = params.schema.safeParse(candidate);
      if (!parsed.success) {
        throw new AIProviderError(
          "malformed_structured_output",
          "mock-extract",
          `Invalid schema for ${params.schemaName}`,
        );
      }
      return parsed.data;
    },
    generateText(params: { system: string; prompt: string }): string {
      textCount += 1;
      return `Saga narrative (${textCount}): ${params.prompt.replace(/\s+/g, " ").slice(0, 140)}`;
    },
  });
}

async function seedEntity(input: {
  tenantId: string;
  uuid: string;
  groupId: string;
  name: string;
  summary: string;
}): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO entities (
      tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      input.name.trim().toLowerCase(),
      '["Concept"]',
      input.summary,
      `sha-${input.uuid}`,
      BASE_ISO,
      BASE_ISO,
    )
    .run();
}

async function seedEdge(input: {
  tenantId: string;
  uuid: string;
  groupId: string;
  source: string;
  target: string;
  name: string;
  fact: string;
  invalidAt?: string | null;
}): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO edges (
      tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
      name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.source,
      input.target,
      input.name,
      input.fact,
      `sha-${input.uuid}`,
      '["ep-seed"]',
      BASE_ISO,
      BASE_ISO,
      input.invalidAt ?? null,
    )
    .run();
}

describe("src/workflows/build-communities + src/graph/sagas: BuildCommunitiesWorkflow & summarizeSaga", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: "tenant-m4-comm", createdAt: BASE_ISO });
    await seedTenant(testEnv.DB, { id: "tenant-m4-other", createdAt: BASE_ISO });
  });

  describe("clusterEntitiesWithLabelPropagation", () => {
    it("clusters connected components deterministically regardless of input order", () => {
      const entitiesA = ["e-c", "e-a", "e-b", "e-f", "e-d", "e-e"];
      const edgesA = [
        { source_node_uuid: "e-a", target_node_uuid: "e-b" },
        { source_node_uuid: "e-b", target_node_uuid: "e-c" },
        { source_node_uuid: "e-a", target_node_uuid: "e-c" },
        { source_node_uuid: "e-d", target_node_uuid: "e-e" },
        { source_node_uuid: "e-e", target_node_uuid: "e-f" },
        { source_node_uuid: "e-d", target_node_uuid: "e-f" },
      ];

      const clusters1 = clusterEntitiesWithLabelPropagation(entitiesA, edgesA);
      const clusters2 = clusterEntitiesWithLabelPropagation(
        [...entitiesA].reverse(),
        [...edgesA].reverse(),
      );

      expect(clusters1).toEqual([
        ["e-a", "e-b", "e-c"],
        ["e-d", "e-e", "e-f"],
      ]);
      expect(clusters2).toEqual(clusters1);
    });

    it("breaks frequency ties deterministically by lowest label string and caps at 20 iterations", () => {
      // Star center `m` connects equally to `z-leaf` (whose neighbor is `m`) and `a-leaf` (whose neighbor is `m`)
      // In async sorted order: a-leaf -> m -> z-leaf:
      // Let's construct a deterministic tie where `x` has equal-count neighbors with distinct labels:
      // Triangle (a-1, a-2, a-3) and Triangle (b-1, b-2, b-3), plus bridge node `z-bridge` connected to `a-1` and `b-1`.
      // Because `a-2 < b-2`, `z-bridge` ties 1 vs 1 and must choose the lower label string (`a-*`).
      const entities = ["a-1", "a-2", "a-3", "b-1", "b-2", "b-3", "z-bridge"];
      const edges = [
        { source_node_uuid: "a-1", target_node_uuid: "a-2" },
        { source_node_uuid: "a-2", target_node_uuid: "a-3" },
        { source_node_uuid: "a-1", target_node_uuid: "a-3" },
        { source_node_uuid: "b-1", target_node_uuid: "b-2" },
        { source_node_uuid: "b-2", target_node_uuid: "b-3" },
        { source_node_uuid: "b-1", target_node_uuid: "b-3" },
        { source_node_uuid: "z-bridge", target_node_uuid: "a-1" },
        { source_node_uuid: "z-bridge", target_node_uuid: "b-1" },
      ];

      const clusters = clusterEntitiesWithLabelPropagation(entities, edges, 20);
      expect(clusters).toEqual([
        ["a-1", "a-2", "a-3", "z-bridge"],
        ["b-1", "b-2", "b-3"],
      ]);
    });
  });

  describe("runBuildCommunitiesPipeline", () => {
    it("clusters active edges only, returns only communityUuids from cluster-graph, and chunks <= 5 per summarize step", async () => {
      // Create 7 isolated/clustered communities so summarize runs in 2 batches: 5 + 2
      // Cluster 1: ent-01 -- ent-02 (active edge)
      // Cluster 2..7: ent-03..ent-08 (plus an INVALIDATED edge between ent-03 and ent-04 that must be ignored!)
      await seedEntity({
        tenantId: "tenant-m4-comm",
        uuid: "ent-01",
        groupId: "g1",
        name: "Alice",
        summary: "Distributed systems engineer",
      });
      await seedEntity({
        tenantId: "tenant-m4-comm",
        uuid: "ent-02",
        groupId: "g1",
        name: "Cloudflare Workers",
        summary: "Edge compute platform",
      });
      await seedEdge({
        tenantId: "tenant-m4-comm",
        uuid: "edge-active-1",
        groupId: "g1",
        source: "ent-01",
        target: "ent-02",
        name: "BUILDS_ON",
        fact: "Alice builds services on Cloudflare Workers",
      });

      for (let i = 3; i <= 8; i++) {
        await seedEntity({
          tenantId: "tenant-m4-comm",
          uuid: `ent-0${i}`,
          groupId: "g1",
          name: `Node ${i}`,
          summary: `Independent node ${i}`,
        });
      }

      // Invalidated edge between ent-03 and ent-04 MUST NOT merge them
      await seedEdge({
        tenantId: "tenant-m4-comm",
        uuid: "edge-invalid-1",
        groupId: "g1",
        source: "ent-03",
        target: "ent-04",
        name: "WORKED_WITH",
        fact: "Historical relationship no longer active",
        invalidAt: "2026-12-01T00:00:00.000Z",
      });

      const mockVec = new MockVectorize();
      const vectorize = new TenantVectorizeClient(mockVec);
      const extraction = makeMockExtraction();
      const embedding = makeMockEmbedding();
      const { step, steps } = createRecordingStep();

      const result = await runBuildCommunitiesPipeline(
        {
          db: testEnv.DB,
          vectorize,
          extraction,
          embedding,
          step,
          now: () => new Date("2026-12-06T10:00:00.000Z"),
        },
        { tenantId: "tenant-m4-comm", groupId: "g1" },
      );

      expect(COMMUNITY_SUMMARIZE_BATCH_SIZE).toBe(5);
      expect(result.totalCommunities).toBe(7);
      expect(result.summarizedCount).toBe(7);
      expect(result.communityUuids).toHaveLength(7);

      // Step names and boundary shape
      expect(steps.map((s) => s.name)).toEqual([
        "cluster-graph",
        "summarize-community-batch-0",
        "summarize-community-batch-1",
      ]);

      const clusterStepOutput = steps[0]?.result as Record<string, unknown>;
      expect(Object.keys(clusterStepOutput).sort()).toEqual(["communityUuids", "totalCommunities"]);
      expect(clusterStepOutput.totalCommunities).toBe(7);

      // Batch sizes: <= 5 per step (5 in batch 0, 2 in batch 1)
      expect(embedding.calls.map((c) => c.length)).toEqual([5, 2]);
      const structuredPrompts = extraction.structuredCalls.map((c) => c.prompt);
      expect(structuredPrompts).toHaveLength(7);
      // Prompt for cluster 1 includes the active fact
      expect(structuredPrompts[0]).toContain("Alice builds services on Cloudflare Workers");
      // Invalidated edge must not appear in prompts
      for (const prompt of structuredPrompts) {
        expect(prompt).not.toContain("Historical relationship no longer active");
      }

      // Verify D1 communities rows
      const dbCommunities = await testEnv.DB.prepare(
        "SELECT uuid, name, summary, member_entity_uuids, text_sha256, updated_at FROM communities WHERE tenant_id = ? AND group_id = ? ORDER BY member_entity_uuids ASC",
      )
        .bind("tenant-m4-comm", "g1")
        .all<{
          uuid: string;
          name: string;
          summary: string;
          member_entity_uuids: string;
          text_sha256: string;
          updated_at: string;
        }>();

      expect(dbCommunities.results).toHaveLength(7);
      const mergedCluster = dbCommunities.results.find((r) =>
        r.member_entity_uuids.includes("ent-01"),
      );
      expect(JSON.parse(mergedCluster?.member_entity_uuids ?? "[]")).toEqual(["ent-01", "ent-02"]);
      expect(mergedCluster?.name).toContain("Community 1");
      expect(mergedCluster?.summary).toContain("Synthesized community summary");
      expect(mergedCluster?.text_sha256).toBe(
        await sha256Hex(`${mergedCluster?.name}\n${mergedCluster?.summary}`),
      );
      expect(mergedCluster?.updated_at).toBe("2026-12-06T10:00:00.000Z");

      // Verify Vectorize has 7 community vectors with kind "community"
      expect((await vectorize.describe()).vectorCount).toBe(7);
      const queryMatches = await vectorize.queryScoped(
        makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: ["g1"] }),
        {
          vector: makeBasisVector(10, 17, 0.5),
          kind: "community",
          topK: 10,
        },
      );
      expect(queryMatches).toHaveLength(7);
      expect(queryMatches.every((m) => m.kind === "community" && m.groupId === "g1")).toBe(true);
    });

    it("deletes old Vectorize 'c' vectors BEFORE deleting/replacing D1 communities and isolates other tenants/groups", async () => {
      await seedEntity({
        tenantId: "tenant-m4-comm",
        uuid: "ent-new-1",
        groupId: "g1",
        name: "Graphiti",
        summary: "Temporal knowledge graph",
      });

      const oldCommUuid = "11111111-1111-1111-1111-111111111111";
      const otherGroupCommUuid = "22222222-2222-2222-2222-222222222222";
      const otherTenantCommUuid = "33333333-3333-3333-3333-333333333333";

      await testEnv.DB.batch([
        testEnv.DB.prepare(
          `INSERT INTO communities (
            tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          oldCommUuid,
          "g1",
          "Old Community",
          "Stale summary",
          '["ent-old"]',
          "old-sha",
          BASE_ISO,
          BASE_ISO,
        ),
        testEnv.DB.prepare(
          `INSERT INTO communities (
            tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          otherGroupCommUuid,
          "g2",
          "Group 2 Community",
          "Must stay",
          '["ent-g2"]',
          "g2-sha",
          BASE_ISO,
          BASE_ISO,
        ),
        testEnv.DB.prepare(
          `INSERT INTO communities (
            tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-other",
          otherTenantCommUuid,
          "g1",
          "Other Tenant Community",
          "Must stay",
          '["ent-other"]',
          "other-sha",
          BASE_ISO,
          BASE_ISO,
        ),
      ]);

      const mockVec = new MockVectorize();
      const vectorize = new TenantVectorizeClient(mockVec);
      await vectorize.upsertRecords("tenant-m4-comm", "g1", [
        { kind: "c", uuid: oldCommUuid, values: makeBasisVector(1, 8, 0.5) },
      ]);
      await vectorize.upsertRecords("tenant-m4-comm", "g2", [
        { kind: "c", uuid: otherGroupCommUuid, values: makeBasisVector(2, 9, 0.5) },
      ]);
      await vectorize.upsertRecords("tenant-m4-other", "g1", [
        { kind: "c", uuid: otherTenantCommUuid, values: makeBasisVector(3, 10, 0.5) },
      ]);

      const events: string[] = [];
      const origDeleteByRecords = vectorize.deleteByRecords.bind(vectorize);
      vi.spyOn(vectorize, "deleteByRecords").mockImplementation(async (tenantId, records) => {
        events.push(
          `vectorize.deleteByRecords:${tenantId}:${records.map((r) => r.uuid).join(",")}`,
        );
        // Assert D1 still contains the old row at the moment Vectorize delete is called!
        const stillInD1 = await testEnv.DB.prepare(
          "SELECT uuid FROM communities WHERE tenant_id = ? AND uuid = ?",
        )
          .bind(tenantId, oldCommUuid)
          .first<{ uuid: string }>();
        expect(stillInD1?.uuid).toBe(oldCommUuid);
        return origDeleteByRecords(tenantId, records);
      });

      const origPrepare = testEnv.DB.prepare.bind(testEnv.DB);
      const dbProxy = new Proxy(testEnv.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (query: string) => {
              const stmt = origPrepare(query);
              if (/DELETE\s+FROM\s+communities/i.test(query)) {
                const origBind = stmt.bind.bind(stmt);
                return {
                  ...stmt,
                  bind(...values: unknown[]) {
                    const bound = origBind(...values);
                    const origRun = bound.run.bind(bound);
                    return {
                      ...bound,
                      async run() {
                        events.push("d1.delete_communities");
                        return origRun();
                      },
                    };
                  },
                };
              }
              return stmt;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const { step } = createRecordingStep();
      const result = await runBuildCommunitiesPipeline(
        {
          db: dbProxy,
          vectorize,
          extraction: makeMockExtraction(),
          embedding: makeMockEmbedding(),
          step,
        },
        { tenantId: "tenant-m4-comm", groupId: "g1" },
      );

      expect(result.totalCommunities).toBe(1);
      expect(events).toEqual([
        `vectorize.deleteByRecords:tenant-m4-comm:${oldCommUuid}`,
        "d1.delete_communities",
      ]);

      // Old vector is gone from Vectorize
      const oldVecId = await toVectorId("tenant-m4-comm", "c", oldCommUuid);
      expect(await mockVec.getByIds([oldVecId])).toEqual([]);

      // Other group & other tenant communities + vectors remain intact
      const g2VecId = await toVectorId("tenant-m4-comm", "c", otherGroupCommUuid);
      const otherVecId = await toVectorId("tenant-m4-other", "c", otherTenantCommUuid);
      expect((await mockVec.getByIds([g2VecId, otherVecId])).map((v) => v.id).sort()).toEqual(
        [g2VecId, otherVecId].sort(),
      );

      const g2Row = await testEnv.DB.prepare(
        "SELECT name FROM communities WHERE tenant_id = ? AND uuid = ?",
      )
        .bind("tenant-m4-comm", otherGroupCommUuid)
        .first<{ name: string }>();
      expect(g2Row?.name).toBe("Group 2 Community");
    });

    it("cleans up old communities and returns empty when group has zero entities", async () => {
      const oldCommUuid = "44444444-4444-4444-4444-444444444444";
      await testEnv.DB.prepare(
        `INSERT INTO communities (
          tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "tenant-m4-comm",
          oldCommUuid,
          "empty-group",
          "Stale",
          "Stale",
          "[]",
          "sha",
          BASE_ISO,
          BASE_ISO,
        )
        .run();

      const mockVec = new MockVectorize();
      const vectorize = new TenantVectorizeClient(mockVec);
      await vectorize.upsertRecords("tenant-m4-comm", "empty-group", [
        { kind: "c", uuid: oldCommUuid, values: makeBasisVector(9, 16, 0.5) },
      ]);

      const { step, steps } = createRecordingStep();
      const result = await runBuildCommunitiesPipeline(
        {
          db: testEnv.DB,
          vectorize,
          extraction: makeMockExtraction(),
          embedding: makeMockEmbedding(),
          step,
        },
        { tenantId: "tenant-m4-comm", groupId: "empty-group" },
      );

      expect(result).toEqual({
        tenantId: "tenant-m4-comm",
        groupId: "empty-group",
        communityUuids: [],
        totalCommunities: 0,
        summarizedCount: 0,
      });
      expect(steps.map((s) => s.name)).toEqual(["cluster-graph"]);
      expect((await vectorize.describe()).vectorCount).toBe(0);
    });

    it("executes BuildCommunitiesWorkflow.run using protected resolveProviders seam and VECTORIZE binding", async () => {
      await seedEntity({
        tenantId: "tenant-m4-comm",
        uuid: "ent-wf-1",
        groupId: "wf-group",
        name: "Workflow Entity",
        summary: "Managed by BuildCommunitiesWorkflow",
      });

      const extraction = makeMockExtraction();
      const embedding = makeMockEmbedding();
      const mockVec = new MockVectorize();

      const workflow = Object.assign(
        Object.create(BuildCommunitiesWorkflow.prototype) as BuildCommunitiesWorkflow,
        {
          env: { ...testEnv, VECTORIZE: mockVec } as unknown as AppEnv,
          resolveProviders: () => createMockAIProviders({ extraction, embedding }),
        },
      );
      const { step } = createRecordingStep();
      const res = await workflow.run(
        {
          payload: { tenantId: "tenant-m4-comm", groupId: "wf-group" },
          timestamp: new Date(BASE_ISO),
          instanceId: "wf-inst-1",
          workflowName: "build-communities-workflow",
        },
        step as unknown as import("cloudflare:workers").WorkflowStep,
      );

      expect(res.totalCommunities).toBe(1);
      expect(res.summarizedCount).toBe(1);
      expect((await mockVec.describe()).vectorCount).toBe(1);
    });

    it("fails closed with AuthError(503, server_misconfigured) before tenant lookup or resolveProviders when DB or VECTORIZE is missing even with TEST_MIGRATIONS", async () => {
      const resolveProviders = vi.fn(() => {
        throw new Error("resolveProviders should not be called when bindings are missing");
      });
      const { step } = createRecordingStep();
      const event = {
        payload: { tenantId: "tenant-m4-comm", groupId: "wf-group" },
        timestamp: new Date(BASE_ISO),
        instanceId: "wf-inst-missing",
        workflowName: "build-communities-workflow",
      };

      expect(testEnv.TEST_MIGRATIONS).toBeDefined();

      const missingDbWorkflow = Object.assign(
        Object.create(BuildCommunitiesWorkflow.prototype) as BuildCommunitiesWorkflow,
        {
          env: {
            ...testEnv,
            DB: undefined as unknown as D1Database,
            VECTORIZE: new MockVectorize(),
          } as unknown as AppEnv,
          resolveProviders,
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
        Object.create(BuildCommunitiesWorkflow.prototype) as BuildCommunitiesWorkflow,
        {
          env: {
            ...testEnv,
            DB: { prepare: prepareSpy } as unknown as D1Database,
            VECTORIZE: undefined as unknown as VectorizeIndex,
          } as unknown as AppEnv,
          resolveProviders,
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
      expect(resolveProviders).not.toHaveBeenCalled();
    });

    it("propagates AIProviderError from mock provider without a fallback catch branch", async () => {
      await seedEntity({
        tenantId: "tenant-m4-comm",
        uuid: "ent-wf-err-1",
        groupId: "wf-err-group",
        name: "Error Entity",
        summary: "Should propagate malformed_structured_output",
      });

      const failingExtraction = createMockExtractionProvider({
        providerName: "mock",
        extractStructured: () => {
          throw new AIProviderError(
            "malformed_structured_output",
            "mock",
            "Simulated malformed community summary output",
          );
        },
      });
      const mockVec = new MockVectorize();
      const vectorize = new TenantVectorizeClient(mockVec);
      const { step } = createRecordingStep();

      await expect(
        runBuildCommunitiesPipeline(
          {
            db: testEnv.DB,
            vectorize,
            extraction: failingExtraction,
            embedding: makeMockEmbedding(),
            step,
          },
          { tenantId: "tenant-m4-comm", groupId: "wf-err-group" },
        ),
      ).rejects.toMatchObject({
        code: "malformed_structured_output",
        provider: "mock",
      });
    });
  });

  describe("summarizeSaga", () => {
    it("loads linked episodes chronologically (reference_time ASC, created_at ASC), synthesizes summary, and updates D1", async () => {
      // Insert episodes out of chronological order, including same reference_time tie-broken by created_at
      await testEnv.DB.batch([
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-3",
          "g1",
          "Launch",
          "text",
          "Step three: production launch.",
          "sha-ep-3",
          "2026-12-03T10:00:00.000Z",
          "release-saga",
          "2026-12-03T10:01:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-2b",
          "g1",
          "Staging Verify",
          "text",
          "Step two B: verified staging health.",
          "sha-ep-2b",
          "2026-12-02T10:00:00.000Z",
          "release-saga",
          "2026-12-02T10:05:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-1",
          "g1",
          "Kickoff",
          "message",
          "Step one: architecture kickoff.",
          "sha-ep-1",
          "2026-12-01T10:00:00.000Z",
          "release-saga",
          "2026-12-01T10:00:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-2a",
          "g1",
          "Staging Deploy",
          "text",
          "Step two A: deployed to staging.",
          "sha-ep-2a",
          "2026-12-02T10:00:00.000Z",
          "release-saga",
          "2026-12-02T10:01:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO sagas (
            tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "saga-uuid-1",
          "g1",
          "release-saga",
          null,
          JSON.stringify(["ep-3", "ep-2b", "ep-1", "ep-2a"]),
          BASE_ISO,
        ),
      ]);

      const extraction = makeMockExtraction();
      const updatedIso = "2026-12-06T12:34:56.000Z";
      const result = await summarizeSaga(
        {
          db: testEnv.DB,
          extraction,
          now: () => new Date(updatedIso),
        },
        makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: ["g1"] }),
        { groupId: "g1", sagaName: "release-saga" },
      );

      expect(result.uuid).toBe("saga-uuid-1");
      expect(result.name).toBe("release-saga");
      expect(result.episodeCount).toBe(4);
      expect(result.updatedAt).toBe(updatedIso);
      expect(result.summary).toContain("Saga narrative (1):");

      // Verify chronological order in the prompt sent to generateText
      const prompt = extraction.textCalls[0]?.prompt ?? "";
      const pos1 = prompt.indexOf("Step one: architecture kickoff.");
      const pos2a = prompt.indexOf("Step two A: deployed to staging.");
      const pos2b = prompt.indexOf("Step two B: verified staging health.");
      const pos3 = prompt.indexOf("Step three: production launch.");
      expect(pos1).toBeGreaterThan(-1);
      expect(pos1).toBeLessThan(pos2a);
      expect(pos2a).toBeLessThan(pos2b);
      expect(pos2b).toBeLessThan(pos3);

      // Verify D1 persistence
      const persisted = await testEnv.DB.prepare(
        "SELECT summary, updated_at FROM sagas WHERE tenant_id = ? AND uuid = ?",
      )
        .bind("tenant-m4-comm", "saga-uuid-1")
        .first<{ summary: string | null; updated_at: string }>();
      expect(persisted?.summary).toBe(result.summary);
      expect(persisted?.updated_at).toBe(updatedIso);
    });

    it("orders linked episodes by instant when reference_time uses timezone offsets", async () => {
      await testEnv.DB.batch([
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-offset-first",
          "g1",
          "Offset First",
          "text",
          "Offset event happened first in UTC.",
          "sha-ep-offset-first",
          "2026-12-02T09:00:00+02:00",
          "offset-saga",
          "2026-12-02T07:00:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, saga, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "ep-z-second",
          "g1",
          "UTC Second",
          "text",
          "UTC event happened second.",
          "sha-ep-z-second",
          "2026-12-02T08:30:00.000Z",
          "offset-saga",
          "2026-12-02T08:30:00.000Z",
        ),
        testEnv.DB.prepare(
          `INSERT INTO sagas (
            tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          "tenant-m4-comm",
          "saga-offset-uuid",
          "g1",
          "offset-saga",
          null,
          JSON.stringify(["ep-offset-first", "ep-z-second"]),
          BASE_ISO,
        ),
      ]);

      const extraction = makeMockExtraction();
      const result = await summarizeSaga(
        { db: testEnv.DB, extraction },
        makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: ["g1"] }),
        { groupId: "g1", sagaName: "offset-saga" },
      );

      expect(result.episodeCount).toBe(2);
      const prompt = extraction.textCalls[0]?.prompt ?? "";
      const offsetFirstPos = prompt.indexOf("Offset event happened first in UTC.");
      const zSecondPos = prompt.indexOf("UTC event happened second.");
      expect(offsetFirstPos).toBeGreaterThan(-1);
      expect(zSecondPos).toBeGreaterThan(-1);
      expect(offsetFirstPos).toBeLessThan(zSecondPos);

      await testEnv.DB.prepare(
        "UPDATE sagas SET episode_uuids = ? WHERE tenant_id = ? AND uuid = ?",
      )
        .bind("[]", "tenant-m4-comm", "saga-offset-uuid")
        .run();
      const fallbackResult = await summarizeSaga(
        { db: testEnv.DB, extraction },
        makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: ["g1"] }),
        { groupId: "g1", sagaName: "offset-saga" },
      );

      expect(fallbackResult.episodeCount).toBe(2);
      const fallbackPrompt = extraction.textCalls[1]?.prompt ?? "";
      const fallbackOffsetFirstPos = fallbackPrompt.indexOf("Offset event happened first in UTC.");
      const fallbackZSecondPos = fallbackPrompt.indexOf("UTC event happened second.");
      expect(fallbackOffsetFirstPos).toBeGreaterThan(-1);
      expect(fallbackZSecondPos).toBeGreaterThan(-1);
      expect(fallbackOffsetFirstPos).toBeLessThan(fallbackZSecondPos);
    });

    it("returns 404 when saga is missing or belongs to another tenant/group, and enforces group/tenant isolation", async () => {
      await testEnv.DB.prepare(
        `INSERT INTO sagas (
          tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("tenant-m4-other", "saga-other", "g1", "secret-saga", null, "[]", BASE_ISO)
        .run();

      const extraction = makeMockExtraction();

      // Missing saga in tenant-m4-comm (even though it exists in tenant-m4-other) -> 404
      await expect(
        summarizeSaga(
          { db: testEnv.DB, extraction },
          makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: null }),
          { groupId: "g1", sagaName: "secret-saga" },
        ),
      ).rejects.toMatchObject({
        name: "AuthError",
        status: 404,
        code: "saga_not_found",
      });

      // Group denied -> 403
      await expect(
        summarizeSaga(
          { db: testEnv.DB, extraction },
          makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: ["g2"] }),
          { groupId: "g1", sagaName: "secret-saga" },
        ),
      ).rejects.toMatchObject({
        name: "AuthError",
        status: 403,
        code: "group_forbidden",
      });

      // Empty allowedGroupIds [] denies all groups -> 403
      await expect(
        summarizeSaga(
          { db: testEnv.DB, extraction },
          makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: [] }),
          { groupId: "g1", sagaName: "secret-saga" },
        ),
      ).rejects.toMatchObject({
        name: "AuthError",
        status: 403,
        code: "group_forbidden",
      });

      // Cross-tenant API key attempt -> 403
      await expect(
        summarizeSaga(
          { db: testEnv.DB, extraction },
          makeApiKeyAuth({ tenantId: "tenant-m4-comm", allowedGroupIds: null }),
          { tenantId: "tenant-m4-other", groupId: "g1", sagaName: "secret-saga" },
        ),
      ).rejects.toMatchObject({
        name: "AuthError",
        status: 403,
        code: "tenant_forbidden",
      });

      // Bootstrap admin can target tenant-m4-other explicitly
      const bootstrapAuth = makeBootstrapAuth();
      const bootRes = await summarizeSaga({ db: testEnv.DB, extraction }, bootstrapAuth, {
        tenantId: "tenant-m4-other",
        groupId: "g1",
        sagaName: "secret-saga",
      });
      expect(bootRes.uuid).toBe("saga-other");
      expect(bootRes.episodeCount).toBe(0);

      // Invalid non-existent AuthError check
      expect(new AuthError(404, "saga_not_found", "x").status).toBe(404);
    });
  });
});
