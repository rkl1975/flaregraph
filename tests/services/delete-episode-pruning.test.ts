import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_DELETE_EPISODE_EDGES } from "../../src/services/episode-delete";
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

function insertRawEdge(
  uuid: string,
  sourceUuid: string,
  targetUuid: string,
  episodesJson: string,
): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO edges (
      tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
      name, fact, text_sha256, episodes, created_at
    ) VALUES (?, ?, 'main', ?, ?, 'LINKS', 'fact', ?, ?, ?)`,
  ).bind(
    tenantId,
    uuid,
    sourceUuid,
    targetUuid,
    `hash-${uuid}`,
    episodesJson,
    DEFAULT_TEST_NOW_ISO,
  );
}

interface RecordedQuery {
  sql: string;
  rows: unknown[];
}

/** Wraps a D1Database so every `.bind(...).all()` result is recorded with its SQL. */
function recordingDb(db: D1Database, log: RecordedQuery[]): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string): D1PreparedStatement => {
          const stmt = target.prepare(sql);
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values: unknown[]): D1PreparedStatement => {
            const bound = bind(...values);
            const all = bound.all.bind(bound);
            bound.all = async <T = Record<string, unknown>>(): Promise<D1Result<T>> => {
              const res = await all<T>();
              log.push({ sql, rows: [...res.results] });
              return res;
            };
            return bound;
          };
          return stmt;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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

  it("loads only edges and sagas that reference the episode and keeps entities anchored by unrelated edges (SEC-004)", async () => {
    await seedTenant(testEnv.DB, { id: tenantId, name: "Delete Pruning Tenant" });
    await testEnv.DB.batch([
      insertEpisode("ep-delete", "Episode to delete"),
      insertEpisode("ep-other", "Other episode"),
      insertEntity("ent-a", "Alpha"),
      insertEntity("ent-b", "Beta"),
      insertEntity("ent-c", "Gamma"),
      insertEntity("ent-d", "Delta"),
      insertEntity("ent-anchored", "Anchored"),
      insertEdge("edge-ref", "ent-a", "ent-b", ["ep-delete"]),
      insertEdge("edge-unrelated", "ent-c", "ent-d", ["ep-other"]),
      insertEdge("edge-anchor", "ent-anchored", "ent-c", ["ep-other"]),
      insertRawEdge("edge-malformed", "ent-c", "ent-d", "not-json ep-delete"),
      insertEpisodeEntity("ep-delete", "ent-a"),
      insertEpisodeEntity("ep-delete", "ent-b"),
      insertEpisodeEntity("ep-delete", "ent-anchored"),
      insertEpisodeEntity("ep-other", "ent-c"),
      insertEpisodeEntity("ep-other", "ent-d"),
      testEnv.DB.prepare(
        `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
         VALUES (?, 'saga-ref', 'main', 'ref', 's', '["ep-delete","ep-other"]', ?),
                (?, 'saga-unrelated', 'main', 'unrelated', 's', '["ep-other"]', ?),
                (?, 'saga-malformed', 'main', 'malformed', 's', 'oops', ?)`,
      ).bind(
        tenantId,
        DEFAULT_TEST_NOW_ISO,
        tenantId,
        DEFAULT_TEST_NOW_ISO,
        tenantId,
        DEFAULT_TEST_NOW_ISO,
      ),
    ]);

    const log: RecordedQuery[] = [];
    const auth = makeApiKeyAuth({
      tenantId,
      keyId: "key-delete-scan",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });
    const serviceDeps = (db: D1Database) =>
      resolveServiceDeps(testEnv, {
        db,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
        ai: createTestAIProviders(),
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });

    const dryRun = await deleteEpisodeService(serviceDeps(recordingDb(testEnv.DB, log)), auth, {
      uuid: "ep-delete",
      dry_run: true,
    });
    if (!("confirm_token" in dryRun)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    expect(dryRun.impact).toEqual({
      episodes: 1,
      pruned_edges: 0,
      deleted_edges: 1,
      deleted_entities: 2,
    });

    // No query result row in the dry run ever materializes an unrelated edge or saga.
    const loadedUuids = log.flatMap((entry) =>
      entry.rows.flatMap((row) =>
        typeof row === "object" && row !== null && "uuid" in row ? [String(row.uuid)] : [],
      ),
    );
    expect(loadedUuids.sort()).toEqual(["edge-ref", "saga-ref"]);

    await deleteEpisodeService(serviceDeps(testEnv.DB), auth, {
      uuid: "ep-delete",
      confirm_token: dryRun.confirm_token,
    });

    const edges = await testEnv.DB.prepare(
      "SELECT uuid, episodes FROM edges WHERE tenant_id = ? ORDER BY uuid ASC",
    )
      .bind(tenantId)
      .all<{ uuid: string; episodes: string }>();
    expect(edges.results).toEqual([
      { uuid: "edge-anchor", episodes: JSON.stringify(["ep-other"]) },
      { uuid: "edge-malformed", episodes: "not-json ep-delete" },
      { uuid: "edge-unrelated", episodes: JSON.stringify(["ep-other"]) },
    ]);
    const entities = await testEnv.DB.prepare(
      "SELECT uuid FROM entities WHERE tenant_id = ? ORDER BY uuid ASC",
    )
      .bind(tenantId)
      .all<{ uuid: string }>();
    expect(entities.results.map((row) => row.uuid)).toEqual(["ent-anchored", "ent-c", "ent-d"]);
    const sagas = await testEnv.DB.prepare(
      "SELECT uuid, episode_uuids FROM sagas WHERE tenant_id = ? ORDER BY uuid ASC",
    )
      .bind(tenantId)
      .all<{ uuid: string; episode_uuids: string }>();
    expect(sagas.results).toEqual([
      { uuid: "saga-malformed", episode_uuids: "oops" },
      { uuid: "saga-ref", episode_uuids: JSON.stringify(["ep-other"]) },
      { uuid: "saga-unrelated", episode_uuids: JSON.stringify(["ep-other"]) },
    ]);
  });

  it("rejects dry runs whose referencing edge count exceeds the cap without mutating data (SEC-004)", async () => {
    await seedTenant(testEnv.DB, { id: tenantId, name: "Delete Pruning Tenant" });
    await testEnv.DB.batch([
      insertEpisode("ep-huge", "Huge episode"),
      insertEntity("ent-x", "X"),
      insertEntity("ent-y", "Y"),
      testEnv.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO edges (
           tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
           name, fact, text_sha256, episodes, created_at
         )
         SELECT ?, printf('edge-%05d', i), 'main', 'ent-x', 'ent-y', 'LINKS', 'fact', 'h', '["ep-huge"]', ?
           FROM n`,
      ).bind(MAX_DELETE_EPISODE_EDGES + 1, tenantId, DEFAULT_TEST_NOW_ISO),
    ]);

    const deps = resolveServiceDeps(testEnv, {
      db: testEnv.DB,
      vectorize: new TenantVectorizeClient(new MockVectorize()),
      ai: createTestAIProviders(),
      nowMs: () => DEFAULT_TEST_NOW_MS,
    });
    const auth = makeApiKeyAuth({
      tenantId,
      keyId: "key-delete-cap",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });

    await expect(
      deleteEpisodeService(deps, auth, { uuid: "ep-huge", dry_run: true }),
    ).rejects.toMatchObject({ status: 413, code: "delete_impact_too_large" });

    const counts = await testEnv.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM edges WHERE tenant_id = ?) AS edges,
        (SELECT COUNT(*) FROM episodes WHERE tenant_id = ?) AS episodes,
        (SELECT COUNT(*) FROM confirm_tokens WHERE tenant_id = ?) AS tokens`,
    )
      .bind(tenantId, tenantId, tenantId)
      .first<{ edges: number; episodes: number; tokens: number }>();
    expect(counts).toEqual({ edges: MAX_DELETE_EPISODE_EDGES + 1, episodes: 1, tokens: 0 });
  });
});
