import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deleteEpisodeService, resolveServiceDeps } from "../../src/services/graphiti";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { createTestAIProviders } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";

const testEnv = env as unknown as TestAppEnv;
const tenantId = "t-delete-pruning";

function insertEpisode(uuid: string, name: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO episodes (
      tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
    ) VALUES (?, ?, 'main', ?, 'text', ?, ?, ?, ?)`,
  ).bind(
    tenantId,
    uuid,
    name,
    `${name} content`,
    `hash-${uuid}`,
    DEFAULT_TEST_NOW_ISO,
    DEFAULT_TEST_NOW_ISO,
  );
}

function insertEntity(uuid: string, name: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO entities (
      tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
    ) VALUES (?, ?, 'main', ?, ?, '["Entity"]', ?, ?, ?, ?)`,
  ).bind(
    tenantId,
    uuid,
    name,
    name.toLowerCase(),
    `${name} summary`,
    `hash-${uuid}`,
    DEFAULT_TEST_NOW_ISO,
    DEFAULT_TEST_NOW_ISO,
  );
}

function insertEdge(
  uuid: string,
  sourceUuid: string,
  targetUuid: string,
  episodes: string[],
): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO edges (
      tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
      name, fact, text_sha256, episodes, created_at
    ) VALUES (?, ?, 'main', ?, ?, 'LINKS', ?, ?, ?, ?)`,
  ).bind(
    tenantId,
    uuid,
    sourceUuid,
    targetUuid,
    `${sourceUuid} links ${targetUuid}`,
    `hash-${uuid}`,
    JSON.stringify(episodes),
    DEFAULT_TEST_NOW_ISO,
  );
}

function insertEpisodeEntity(episodeUuid: string, entityUuid: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
     VALUES (?, 'main', ?, ?, ?)`,
  ).bind(tenantId, episodeUuid, entityUuid, DEFAULT_TEST_NOW_ISO);
}

describe("src/services/episodes: delete_episode edge pruning and orphan cleanup", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it("prunes shared edges and preserves entities anchored by surviving edges or episodes", async () => {
    await seedTenant(testEnv.DB, { id: tenantId, name: "Delete Pruning Tenant" });

    await testEnv.DB.batch([
      insertEpisode("ep-delete", "Episode to delete"),
      insertEpisode("ep-keep", "Episode to keep"),
      insertEntity("ent-shared-a", "Shared Alpha"),
      insertEntity("ent-shared-b", "Shared Beta"),
      insertEntity("ent-exclusive-a", "Exclusive Alpha"),
      insertEntity("ent-exclusive-b", "Exclusive Beta"),
      insertEntity("ent-multi", "Multi Episode Entity"),
      insertEdge("edge-shared", "ent-shared-a", "ent-shared-b", ["ep-delete", "ep-keep"]),
      insertEdge("edge-exclusive", "ent-exclusive-a", "ent-exclusive-b", ["ep-delete"]),
      insertEpisodeEntity("ep-delete", "ent-shared-a"),
      insertEpisodeEntity("ep-delete", "ent-shared-b"),
      insertEpisodeEntity("ep-delete", "ent-exclusive-a"),
      insertEpisodeEntity("ep-delete", "ent-exclusive-b"),
      insertEpisodeEntity("ep-delete", "ent-multi"),
      insertEpisodeEntity("ep-keep", "ent-multi"),
    ]);

    const mockVectorize = new MockVectorize({
      indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
    });
    const vectorize = new TenantVectorizeClient(mockVectorize);
    const entityUuids = [
      "ent-shared-a",
      "ent-shared-b",
      "ent-exclusive-a",
      "ent-exclusive-b",
      "ent-multi",
    ];
    const edgeUuids = ["edge-shared", "edge-exclusive"];
    await vectorize.upsertRecords(tenantId, "main", [
      ...entityUuids.map((uuid, index) => ({
        kind: "e" as const,
        uuid,
        values: makeBasisVector(index + 1),
      })),
      ...edgeUuids.map((uuid, index) => ({
        kind: "f" as const,
        uuid,
        values: makeBasisVector(index + 20),
      })),
    ]);

    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize,
      ai: createTestAIProviders(),
      nowMs: () => DEFAULT_TEST_NOW_MS,
    });
    const auth = makeApiKeyAuth({
      tenantId,
      keyId: "key-delete-pruning",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });

    const dryRun = await deleteEpisodeService(deps, auth, {
      uuid: "ep-delete",
      dry_run: true,
    });
    if (!("confirm_token" in dryRun)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    expect(dryRun.impact).toEqual({
      episodes: 1,
      pruned_edges: 1,
      deleted_edges: 1,
      deleted_entities: 2,
    });
    expect((await mockVectorize.describe()).vectorCount).toBe(7);
    const edgeCountAfterDryRun = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ?",
    )
      .bind(tenantId)
      .first<{ count: number }>();
    expect(edgeCountAfterDryRun?.count).toBe(2);

    const deleted = await deleteEpisodeService(deps, auth, {
      uuid: "ep-delete",
      confirm_token: dryRun.confirm_token,
    });
    if (!("deleted" in deleted)) {
      throw new Error("Expected delete_episode execution response");
    }
    expect(deleted.impact).toEqual({
      episodes: 1,
      pruned_edges: 1,
      deleted_edges: 1,
      deleted_entities: 2,
    });

    const remainingEdges = await testEnv.DB.prepare(
      "SELECT uuid, episodes FROM edges WHERE tenant_id = ? ORDER BY uuid ASC",
    )
      .bind(tenantId)
      .all<{ uuid: string; episodes: string }>();
    expect(remainingEdges.results ?? []).toEqual([
      { uuid: "edge-shared", episodes: JSON.stringify(["ep-keep"]) },
    ]);

    const remainingEntities = await testEnv.DB.prepare(
      "SELECT uuid FROM entities WHERE tenant_id = ? ORDER BY uuid ASC",
    )
      .bind(tenantId)
      .all<{ uuid: string }>();
    expect((remainingEntities.results ?? []).map((row) => row.uuid)).toEqual([
      "ent-multi",
      "ent-shared-a",
      "ent-shared-b",
    ]);

    const deletedEpisodeRows = await testEnv.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM episodes WHERE tenant_id = ? AND uuid = 'ep-delete') AS episode_count,
        (SELECT COUNT(*) FROM episode_entities WHERE tenant_id = ? AND episode_uuid = 'ep-delete') AS link_count`,
    )
      .bind(tenantId, tenantId)
      .first<{ episode_count: number; link_count: number }>();
    expect(deletedEpisodeRows).toEqual({ episode_count: 0, link_count: 0 });

    const keptLinks = await testEnv.DB.prepare(
      "SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = 'ep-keep' ORDER BY entity_uuid ASC",
    )
      .bind(tenantId)
      .all<{ entity_uuid: string }>();
    expect((keptLinks.results ?? []).map((row) => row.entity_uuid)).toEqual(["ent-multi"]);

    const deletedVectorIds = await Promise.all([
      toVectorId(tenantId, "f", "edge-exclusive"),
      toVectorId(tenantId, "e", "ent-exclusive-a"),
      toVectorId(tenantId, "e", "ent-exclusive-b"),
    ]);
    expect(await mockVectorize.getByIds(deletedVectorIds)).toEqual([]);

    const survivingVectorIds = await Promise.all([
      toVectorId(tenantId, "f", "edge-shared"),
      toVectorId(tenantId, "e", "ent-shared-a"),
      toVectorId(tenantId, "e", "ent-shared-b"),
      toVectorId(tenantId, "e", "ent-multi"),
    ]);
    const survivingVectors = await mockVectorize.getByIds(survivingVectorIds);
    expect(survivingVectors.map((row) => row.id).sort()).toEqual([...survivingVectorIds].sort());
  });

  it("removes deleted episode UUID from sagas.episode_uuids while keeping sibling episodes", async () => {
    await seedTenant(testEnv.DB, { id: tenantId, name: "Delete Pruning Tenant" });
    await testEnv.DB.batch([
      insertEpisode("ep-saga-del", "Saga Delete"),
      insertEpisode("ep-saga-keep", "Saga Keep"),
      testEnv.DB.prepare(
        `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
         VALUES (?, 'saga-1', 'main', 'launch', 'summary', '["ep-saga-del","ep-saga-keep"]', ?)`,
      ).bind(tenantId, DEFAULT_TEST_NOW_ISO),
    ]);

    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
      ai: createTestAIProviders(),
      nowMs: () => DEFAULT_TEST_NOW_MS,
    });
    const auth = makeApiKeyAuth({
      tenantId,
      keyId: "key-saga-prune",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });

    const dryRun = await deleteEpisodeService(deps, auth, { uuid: "ep-saga-del", dry_run: true });
    if (!("confirm_token" in dryRun)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    await deleteEpisodeService(deps, auth, {
      uuid: "ep-saga-del",
      confirm_token: dryRun.confirm_token,
    });

    const sagaRow = await testEnv.DB.prepare(
      "SELECT episode_uuids FROM sagas WHERE tenant_id = ? AND uuid = 'saga-1'",
    )
      .bind(tenantId)
      .first<{ episode_uuids: string }>();
    expect(JSON.parse(sagaRow?.episode_uuids ?? "[]")).toEqual(["ep-saga-keep"]);
  });
});
