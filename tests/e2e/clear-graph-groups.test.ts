import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toVectorId } from "../../src/vector/client";
import { createTestHarness, type TestHarness } from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import { makeBasisVector } from "../helpers/vectors";
import {
  baseEnv,
  bootstrapTenantAndKeys,
  createE2EMockAIProviders,
  restRequest,
} from "./_parity-helpers";

interface SeededGroupGraph {
  episodeUuid: string;
  entityUuids: [string, string];
  edgeUuid: string;
  communityUuid: string;
  sagaUuid: string;
}

async function seedGroupGraph(
  harness: TestHarness,
  tenantId: string,
  groupId: string,
  slug: string,
): Promise<SeededGroupGraph> {
  const episodeUuid = `ep-${slug}`;
  const entityUuids: [string, string] = [`ent-${slug}-1`, `ent-${slug}-2`];
  const edgeUuid = `edge-${slug}`;
  const communityUuid = `comm-${slug}`;
  const sagaUuid = `saga-${slug}`;

  await baseEnv.DB.batch([
    baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description,
        content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
      ) VALUES (?, ?, ?, ?, 'text', NULL, ?, ?, ?, NULL, NULL, ?)`,
    ).bind(
      tenantId,
      episodeUuid,
      groupId,
      `Episode ${slug}`,
      `Content ${slug}`,
      `sha-ep-${slug}`,
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256,
        attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '["Entity"]', ?, ?, NULL, ?, ?)`,
    ).bind(
      tenantId,
      entityUuids[0],
      groupId,
      `Entity ${slug} 1`,
      `entity ${slug} 1`,
      `Summary ${slug} 1`,
      `sha-ent-${slug}-1`,
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256,
        attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '["Entity"]', ?, ?, NULL, ?, ?)`,
    ).bind(
      tenantId,
      entityUuids[1],
      groupId,
      `Entity ${slug} 2`,
      `entity ${slug} 2`,
      `Summary ${slug} 2`,
      `sha-ent-${slug}-2`,
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(tenantId, groupId, episodeUuid, entityUuids[0], DEFAULT_TEST_NOW_ISO),
    baseEnv.DB.prepare(
      `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(tenantId, groupId, episodeUuid, entityUuids[1], DEFAULT_TEST_NOW_ISO),
    baseEnv.DB.prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
      ) VALUES (?, ?, ?, ?, ?, 'LINKS', ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
    ).bind(
      tenantId,
      edgeUuid,
      groupId,
      entityUuids[0],
      entityUuids[1],
      `Fact ${slug}`,
      `sha-edge-${slug}`,
      JSON.stringify([episodeUuid]),
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO communities (
        tenant_id, uuid, group_id, name, summary, member_entity_uuids,
        text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      tenantId,
      communityUuid,
      groupId,
      `Community ${slug}`,
      `Community summary ${slug}`,
      JSON.stringify(entityUuids),
      `sha-comm-${slug}`,
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      tenantId,
      sagaUuid,
      groupId,
      `Saga ${slug}`,
      `Saga summary ${slug}`,
      JSON.stringify([episodeUuid]),
      DEFAULT_TEST_NOW_ISO,
    ),
  ]);

  await harness.vectorClient.upsertRecords(tenantId, groupId, [
    { kind: "e", uuid: entityUuids[0], values: makeBasisVector(10) },
    { kind: "e", uuid: entityUuids[1], values: makeBasisVector(11) },
    { kind: "f", uuid: edgeUuid, values: makeBasisVector(12) },
    { kind: "c", uuid: communityUuid, values: makeBasisVector(13) },
  ]);

  return { episodeUuid, entityUuids, edgeUuid, communityUuid, sagaUuid };
}

async function vectorIdsFor(tenantId: string, graph: SeededGroupGraph): Promise<string[]> {
  return await Promise.all([
    toVectorId(tenantId, "e", graph.entityUuids[0]),
    toVectorId(tenantId, "e", graph.entityUuids[1]),
    toVectorId(tenantId, "f", graph.edgeUuid),
    toVectorId(tenantId, "c", graph.communityUuid),
  ]);
}

type ClearableTable =
  "episodes" | "entities" | "episode_entities" | "edges" | "communities" | "sagas";

async function countRowsByGroup(
  table: ClearableTable,
  tenantId: string,
): Promise<Map<string, number>> {
  const rows = await baseEnv.DB.prepare(
    `SELECT group_id, COUNT(*) AS count FROM ${table} WHERE tenant_id = ? GROUP BY group_id`,
  )
    .bind(tenantId)
    .all<{ group_id: string; count: number }>();
  return new Map((rows.results ?? []).map((row) => [row.group_id, Number(row.count)]));
}

describe("POST /v1/graph/clear multi-group selection", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({
      baseEnv,
      nowMs: DEFAULT_TEST_NOW_MS,
      ai: createE2EMockAIProviders(),
    });
  });

  it("clears exactly the deduplicated union of group_id and group_ids while preserving unselected groups", async () => {
    const { tenantId, adminKey } = await bootstrapTenantAndKeys(harness, "tenant-clear-groups");
    const clearA = await seedGroupGraph(harness, tenantId, "clear-a", "a");
    const clearB = await seedGroupGraph(harness, tenantId, "clear-b", "b");
    const keep = await seedGroupGraph(harness, tenantId, "keep", "keep");

    const clearAVectorIds = await vectorIdsFor(tenantId, clearA);
    const clearBVectorIds = await vectorIdsFor(tenantId, clearB);
    const keepVectorIds = await vectorIdsFor(tenantId, keep);
    const allVectorIds = [...clearAVectorIds, ...clearBVectorIds, ...keepVectorIds];
    expect(await harness.vectorize.getByIds(allVectorIds)).toHaveLength(12);

    const selection = {
      group_id: "clear-a",
      group_ids: ["clear-b", "clear-a"],
    };
    const expectedImpact = {
      episodes: 2,
      entities: 4,
      edges: 2,
      communities: 2,
      sagas: 2,
      episode_entities: 4,
    };

    const dryRun = await restRequest<{
      dry_run: true;
      confirm_token: string;
      impact: typeof expectedImpact;
    }>(harness, "/v1/graph/clear", {
      method: "POST",
      token: adminKey,
      body: { ...selection, dry_run: true },
    });
    expect(dryRun.res.status).toBe(200);
    expect(dryRun.data.impact).toEqual({
      ...expectedImpact,
      group_ids: ["clear-a", "clear-b"],
    });

    // Dry run must not delete either D1 rows or vectors.
    expect(await harness.vectorize.getByIds(allVectorIds)).toHaveLength(12);
    expect((await countRowsByGroup("episodes", tenantId)).get("clear-a")).toBe(1);

    const execute = await restRequest<{
      cleared: true;
      group_ids: string[];
      impact: typeof expectedImpact;
    }>(harness, "/v1/graph/clear", {
      method: "POST",
      token: adminKey,
      body: { ...selection, confirm_token: dryRun.data.confirm_token },
    });
    expect(execute.res.status).toBe(200);
    expect(execute.data.group_ids).toEqual(["clear-a", "clear-b"]);
    expect(execute.data.impact).toEqual(expectedImpact);

    expect(await harness.vectorize.getByIds([...clearAVectorIds, ...clearBVectorIds])).toHaveLength(
      0,
    );
    expect(await harness.vectorize.getByIds(keepVectorIds)).toHaveLength(4);

    const expectedKeepCounts: Record<ClearableTable, number> = {
      episodes: 1,
      entities: 2,
      episode_entities: 2,
      edges: 1,
      communities: 1,
      sagas: 1,
    };
    for (const [table, expectedKeepCount] of Object.entries(expectedKeepCounts) as Array<
      [ClearableTable, number]
    >) {
      const counts = await countRowsByGroup(table, tenantId);
      expect(counts.get("clear-a") ?? 0, `${table} rows remain for clear-a`).toBe(0);
      expect(counts.get("clear-b") ?? 0, `${table} rows remain for clear-b`).toBe(0);
      expect(counts.get("keep") ?? 0, `${table} rows missing for keep`).toBe(expectedKeepCount);
    }
  });
});
