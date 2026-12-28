import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildCommunitiesService, resolveServiceDeps } from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
import {
  COMMUNITY_SUMMARIZE_BATCH_SIZE,
  runBuildCommunitiesPipeline,
} from "../../src/workflows/build-communities-pipeline";
import {
  type ClusterGraphResult,
  capCommunityClusters,
  MAX_COMMUNITIES_PER_BUILD,
  MAX_COMMUNITY_BUILD_ACTIVE_EDGES,
  MAX_COMMUNITY_BUILD_ENTITIES,
} from "../../src/workflows/build-communities-steps";
import {
  createMockEmbeddingProvider,
  createMockExtractionProvider,
  type RecordedMockExtractionProvider,
} from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { createStubWorkflowBindings } from "../helpers/pure";
import { makeBasisVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const testEnv = env as unknown as TestAppEnv;
const TENANT = "t-comm-bounds";
const GROUP = "g-bounds";
const BASE_ISO = "2026-12-06T00:00:00.000Z";

async function seedEntities(count: number): Promise<void> {
  await testEnv.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO entities (
       tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
     )
     SELECT ?, printf('ent-%05d', i), ?, 'Node ' || i, 'node ' || i, '[]', 'summary', 'h' || i, ?, ?
       FROM n`,
  )
    .bind(count, TENANT, GROUP, BASE_ISO, BASE_ISO)
    .run();
}

async function seedActiveEdges(count: number, source: string, target: string): Promise<void> {
  await testEnv.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO edges (
       tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
       name, fact, text_sha256, episodes, created_at
     )
     SELECT ?, printf('edge-%05d', i), ?, ?, ?, 'LINKS', 'fact ' || i, 'h' || i, '["ep-seed"]', ?
       FROM n`,
  )
    .bind(count, TENANT, GROUP, source, target, BASE_ISO)
    .run();
}

async function seedExistingCommunity(uuid: string): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO communities (
       tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
     ) VALUES (?, ?, ?, 'Old', 'Old summary', '[]', 'h', ?, ?)`,
  )
    .bind(TENANT, uuid, GROUP, BASE_ISO, BASE_ISO)
    .run();
}

function makeExtraction(): RecordedMockExtractionProvider {
  return createMockExtractionProvider({
    extractStructured: (params) => params.schema.parse({ name: "Community", summary: "Summary" }),
  });
}

function makePipelineDeps() {
  const recording = createRecordingStep();
  const extraction = makeExtraction();
  return {
    recording,
    extraction,
    deps: {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
      extraction,
      embedding: createMockEmbeddingProvider({
        embed: (texts) => texts.map((_, idx) => makeBasisVector(idx)),
      }),
      step: recording.step,
      now: () => new Date(BASE_ISO),
    },
  };
}

async function communityUuids(): Promise<string[]> {
  const res = await testEnv.DB.prepare(
    "SELECT uuid FROM communities WHERE tenant_id = ? AND group_id = ? ORDER BY uuid ASC",
  )
    .bind(TENANT, GROUP)
    .all<{ uuid: string }>();
  return res.results.map((row) => row.uuid);
}

describe("src/workflows/build-communities: SEC-002 build size caps", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: TENANT, createdAt: BASE_ISO });
  });

  it("capCommunityClusters keeps the largest clusters in lexicographic order", () => {
    const singletons = Array.from({ length: MAX_COMMUNITIES_PER_BUILD + 5 }, (_, i) => [
      `a-${String(i).padStart(4, "0")}`,
    ]);
    const capped = capCommunityClusters([...singletons, ["z-1", "z-2"]]);
    expect(capped).toHaveLength(MAX_COMMUNITIES_PER_BUILD);
    expect(capped.at(-1)).toEqual(["z-1", "z-2"]);
    expect(capped[0]).toEqual(["a-0000"]);
    const firstMembers = capped.map((cluster) => cluster[0] ?? "");
    expect(firstMembers).toEqual([...firstMembers].sort());
  });

  it("caps summarized communities and workflow steps at MAX_COMMUNITIES_PER_BUILD", async () => {
    // MAX + 2 entities with one linked pair => MAX + 1 clusters; the pair must survive the cap.
    const entityCount = MAX_COMMUNITIES_PER_BUILD + 2;
    await seedEntities(entityCount);
    const last = `ent-${String(entityCount).padStart(5, "0")}`;
    const secondLast = `ent-${String(entityCount - 1).padStart(5, "0")}`;
    await seedActiveEdges(1, secondLast, last);

    const { deps, recording, extraction } = makePipelineDeps();
    const result = await runBuildCommunitiesPipeline(deps, { tenantId: TENANT, groupId: GROUP });

    expect(result.totalCommunities).toBe(MAX_COMMUNITIES_PER_BUILD);
    expect(result.summarizedCount).toBe(MAX_COMMUNITIES_PER_BUILD);
    expect(extraction.structuredCalls).toHaveLength(MAX_COMMUNITIES_PER_BUILD);
    expect(recording.stepNames).toHaveLength(
      1 + Math.ceil(MAX_COMMUNITIES_PER_BUILD / COMMUNITY_SUMMARIZE_BATCH_SIZE),
    );

    const clusterResult = recording.steps[0]?.result as ClusterGraphResult;
    expect(clusterResult.clusters.some((c) => c.memberUuids.includes(last))).toBe(true);
    expect(await communityUuids()).toHaveLength(MAX_COMMUNITIES_PER_BUILD);
  });

  it("fails once without LLM calls or community mutation when entities exceed the cap", async () => {
    await seedEntities(MAX_COMMUNITY_BUILD_ENTITIES + 1);
    await seedExistingCommunity("comm-old");

    const { deps, recording, extraction } = makePipelineDeps();
    await expect(
      runBuildCommunitiesPipeline(deps, { tenantId: TENANT, groupId: GROUP }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });

    expect(recording.stepNames).toEqual(["cluster-graph"]);
    expect(recording.steps[0]?.result).toMatchObject({
      limitExceeded: "entities",
      clusters: [],
    });
    expect(extraction.structuredCalls).toHaveLength(0);
    expect(await communityUuids()).toEqual(["comm-old"]);
  });

  it("fails once without LLM calls or community mutation when active edges exceed the cap", async () => {
    await seedEntities(2);
    await seedActiveEdges(MAX_COMMUNITY_BUILD_ACTIVE_EDGES + 1, "ent-00001", "ent-00002");
    await seedExistingCommunity("comm-old");

    const { deps, recording, extraction } = makePipelineDeps();
    await expect(
      runBuildCommunitiesPipeline(deps, { tenantId: TENANT, groupId: GROUP }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });

    expect(recording.stepNames).toEqual(["cluster-graph"]);
    expect(recording.steps[0]?.result).toMatchObject({ limitExceeded: "active_edges" });
    expect(extraction.structuredCalls).toHaveLength(0);
    expect(await communityUuids()).toEqual(["comm-old"]);
  });

  it("fails once without LLM calls when existing communities exceed the cap", async () => {
    await testEnv.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO communities (
         tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
       )
       SELECT ?, printf('comm-%05d', i), ?, 'Old', 'Old summary', '[]', 'h', ?, ?
         FROM n`,
    )
      .bind(MAX_COMMUNITIES_PER_BUILD + 1, TENANT, GROUP, BASE_ISO, BASE_ISO)
      .run();

    const { deps, recording, extraction } = makePipelineDeps();
    await expect(
      runBuildCommunitiesPipeline(deps, { tenantId: TENANT, groupId: GROUP }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });
    expect(recording.stepNames).toEqual(["cluster-graph"]);
    expect(recording.steps[0]?.result).toMatchObject({ limitExceeded: "communities" });
    expect(extraction.structuredCalls).toHaveLength(0);
    expect(await communityUuids()).toHaveLength(MAX_COMMUNITIES_PER_BUILD + 1);
  });

  it("buildCommunitiesService rejects oversized groups before issuing or consuming a token", async () => {
    const workflows = createStubWorkflowBindings();
    const deps = resolveServiceDeps(
      { ...testEnv, ...workflows.envBindings },
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
        nowMs: () => Date.parse(BASE_ISO),
      },
    );
    const admin = makeApiKeyAuth({
      tenantId: TENANT,
      keyId: "k-comm-bounds",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });

    // At the cap the dry run still issues a token.
    await seedEntities(MAX_COMMUNITY_BUILD_ENTITIES);
    const atCap = await buildCommunitiesService(deps, admin, { group_id: GROUP, dry_run: true });
    if (!("confirm_token" in atCap)) {
      throw new Error("Expected dry_run confirm_token result");
    }
    expect(atCap.impact).toMatchObject({ entities: MAX_COMMUNITY_BUILD_ENTITIES });

    // One entity over the cap: dry run and confirm both fail closed with 413.
    await testEnv.DB.prepare(
      `INSERT INTO entities (
         tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
       ) VALUES (?, 'ent-extra', ?, 'Extra', 'extra', '[]', '', 'h', ?, ?)`,
    )
      .bind(TENANT, GROUP, BASE_ISO, BASE_ISO)
      .run();
    const unusedTokenCount = async (): Promise<number> =>
      Number(
        (
          await testEnv.DB.prepare(
            "SELECT COUNT(*) AS count FROM confirm_tokens WHERE tenant_id = ? AND used_at IS NULL",
          )
            .bind(TENANT)
            .first<{ count: number }>()
        )?.count ?? 0,
      );
    const tokensBefore = await unusedTokenCount();

    await expect(
      buildCommunitiesService(deps, admin, { group_id: GROUP, dry_run: true }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });
    await expect(
      buildCommunitiesService(deps, admin, { group_id: GROUP, confirm_token: atCap.confirm_token }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });
    expect(await unusedTokenCount()).toBe(tokensBefore);
    expect(workflows.buildCommunities.calls).toHaveLength(0);

    // Active edge overflow is rejected the same way.
    await testEnv.DB.prepare("DELETE FROM entities WHERE tenant_id = ? AND uuid = 'ent-extra'")
      .bind(TENANT)
      .run();
    await seedActiveEdges(MAX_COMMUNITY_BUILD_ACTIVE_EDGES + 1, "ent-00001", "ent-00002");
    await expect(
      buildCommunitiesService(deps, admin, { group_id: GROUP, dry_run: true }),
    ).rejects.toMatchObject({ status: 413, code: "community_build_too_large" });
  });
});
