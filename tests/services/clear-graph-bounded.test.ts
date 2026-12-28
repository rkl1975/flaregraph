import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLEAR_GRAPH_CHUNK_SIZE } from "../../src/services/clear";
import { clearGraphService, resolveServiceDeps } from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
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

const testEnv = env as unknown as TestAppEnv;
const tenantId = "t-clear-bounded";
const ROWS = CLEAR_GRAPH_CHUNK_SIZE * 2 + 1;
const GRAPH_TABLE_RE = /\b(episodes|entities|edges|communities|sagas|episode_entities)\b/;

async function seedGroup(groupId: string, count: number): Promise<void> {
  const cte = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      `${cte}
       INSERT INTO entities (
         tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
       )
       SELECT ?, printf('%s-ent-%05d', ?, i), ?, 'n' || i, 'n' || i, '[]', '', 'h', ?, ? FROM n`,
    ).bind(count, tenantId, groupId, groupId, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO),
    testEnv.DB.prepare(
      `${cte}
       INSERT INTO episodes (
         tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
       )
       SELECT ?, printf('%s-ep-%05d', ?, i), ?, 'ep', 'text', 'c', 'h' || i, ?, ? FROM n`,
    ).bind(count, tenantId, groupId, groupId, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO),
    testEnv.DB.prepare(
      `${cte}
       INSERT INTO edges (
         tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
         name, fact, text_sha256, episodes, created_at
       )
       SELECT ?, printf('%s-edge-%05d', ?, i), ?, printf('%s-ent-%05d', ?, i),
              printf('%s-ent-%05d', ?, 1), 'LINKS', 'f', 'h', '[]', ? FROM n`,
    ).bind(count, tenantId, groupId, groupId, groupId, groupId, DEFAULT_TEST_NOW_ISO),
    testEnv.DB.prepare(
      `${cte}
       INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
       SELECT ?, ?, printf('%s-ep-%05d', ?, i), printf('%s-ent-%05d', ?, i), ? FROM n`,
    ).bind(count, tenantId, groupId, groupId, groupId, DEFAULT_TEST_NOW_ISO),
    testEnv.DB.prepare(
      `INSERT INTO communities (
         tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
       ) VALUES (?, ?, ?, 'c', 's', '[]', 'h', ?, ?)`,
    ).bind(tenantId, `${groupId}-comm`, groupId, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO),
    testEnv.DB.prepare(
      `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
       VALUES (?, ?, ?, 'saga', 's', '[]', ?)`,
    ).bind(tenantId, `${groupId}-saga`, groupId, DEFAULT_TEST_NOW_ISO),
  ]);
}

async function groupCounts(groupId: string): Promise<Record<string, number>> {
  const row = await testEnv.DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM episodes WHERE tenant_id = ?1 AND group_id = ?2) AS episodes,
      (SELECT COUNT(*) FROM entities WHERE tenant_id = ?1 AND group_id = ?2) AS entities,
      (SELECT COUNT(*) FROM edges WHERE tenant_id = ?1 AND group_id = ?2) AS edges,
      (SELECT COUNT(*) FROM communities WHERE tenant_id = ?1 AND group_id = ?2) AS communities,
      (SELECT COUNT(*) FROM sagas WHERE tenant_id = ?1 AND group_id = ?2) AS sagas,
      (SELECT COUNT(*) FROM episode_entities WHERE tenant_id = ?1 AND group_id = ?2) AS episode_entities`,
  )
    .bind(tenantId, groupId)
    .first<Record<string, number>>();
  return row ?? {};
}

/** Wraps a D1Database and records every SQL string passed to `prepare`. */
function sqlRecordingDb(db: D1Database, log: string[]): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string): D1PreparedStatement => {
          log.push(sql);
          return target.prepare(sql);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const adminAuth = makeApiKeyAuth({
  tenantId,
  keyId: "key-clear-bounded",
  scopes: ["read", "write", "admin"],
  allowedGroupIds: null,
});

function makeDeps(mockVectorize: MockVectorize, db: D1Database = testEnv.DB) {
  return resolveServiceDeps(testEnv, {
    db,
    vectorize: new TenantVectorizeClient(mockVectorize),
    nowMs: () => DEFAULT_TEST_NOW_MS,
  });
}

async function confirmToken(mockVectorize: MockVectorize): Promise<string> {
  const dry = await clearGraphService(makeDeps(mockVectorize), adminAuth, {
    group_id: "group-a",
    dry_run: true,
  });
  if (!("confirm_token" in dry)) {
    throw new Error("Expected dry_run confirm_token response");
  }
  return dry.confirm_token;
}

describe("src/services/clear: bounded and resumable clear_graph (SEC-003)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: tenantId, name: "Clear Bounded Tenant" });
    await seedGroup("group-a", ROWS);
    await seedGroup("group-b", 3);
  });

  it("computes dry-run impact with COUNT-only queries and no vector or row deletes", async () => {
    const mockVectorize = new MockVectorize();
    const deleteSpy = vi.spyOn(mockVectorize, "deleteByIds");
    const log: string[] = [];

    const dry = await clearGraphService(
      makeDeps(mockVectorize, sqlRecordingDb(testEnv.DB, log)),
      adminAuth,
      { group_id: "group-a", dry_run: true },
    );
    if (!("confirm_token" in dry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    expect(dry.impact).toEqual({
      episodes: ROWS,
      entities: ROWS,
      edges: ROWS,
      communities: 1,
      sagas: 1,
      episode_entities: ROWS,
      group_ids: ["group-a"],
    });

    const graphQueries = log.filter((sql) => GRAPH_TABLE_RE.test(sql));
    expect(graphQueries).toHaveLength(6);
    for (const sql of graphQueries) {
      expect(sql.trim()).toMatch(/^SELECT COUNT\(\*\) AS count FROM \w+ WHERE /);
    }
    expect(deleteSpy).not.toHaveBeenCalled();
    expect((await groupCounts("group-a")).entities).toBe(ROWS);
  });

  it("deletes vectors and rows in bounded chunks and leaves other groups intact", async () => {
    const mockVectorize = new MockVectorize();
    const deleteSpy = vi.spyOn(mockVectorize, "deleteByIds");
    const token = await confirmToken(mockVectorize);

    const result = await clearGraphService(makeDeps(mockVectorize), adminAuth, {
      group_id: "group-a",
      confirm_token: token,
    });
    expect(result).toMatchObject({
      cleared: true,
      group_ids: ["group-a"],
      impact: {
        episodes: ROWS,
        entities: ROWS,
        edges: ROWS,
        communities: 1,
        sagas: 1,
        episode_entities: ROWS,
      },
    });

    // Edges and entities each take 3 chunks (500 + 500 + 1); communities take 1.
    const batchSizes = deleteSpy.mock.calls.map(([ids]) => ids.length);
    expect(batchSizes).toEqual([
      CLEAR_GRAPH_CHUNK_SIZE,
      CLEAR_GRAPH_CHUNK_SIZE,
      1,
      CLEAR_GRAPH_CHUNK_SIZE,
      CLEAR_GRAPH_CHUNK_SIZE,
      1,
      1,
    ]);

    expect(await groupCounts("group-a")).toEqual({
      episodes: 0,
      entities: 0,
      edges: 0,
      communities: 0,
      sagas: 0,
      episode_entities: 0,
    });
    expect(await groupCounts("group-b")).toEqual({
      episodes: 3,
      entities: 3,
      edges: 3,
      communities: 1,
      sagas: 1,
      episode_entities: 3,
    });
  });

  it("leaves remaining rows discoverable after a mid-clear failure and resumes idempotently", async () => {
    const failingVectorize = new MockVectorize();
    let calls = 0;
    const realDelete = failingVectorize.deleteByIds.bind(failingVectorize);
    vi.spyOn(failingVectorize, "deleteByIds").mockImplementation(async (ids) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("simulated Vectorize outage");
      }
      return realDelete(ids);
    });

    const token = await confirmToken(failingVectorize);
    await expect(
      clearGraphService(makeDeps(failingVectorize), adminAuth, {
        group_id: "group-a",
        confirm_token: token,
      }),
    ).rejects.toThrow("simulated Vectorize outage");

    // Only the first edge chunk was removed; everything else is still discoverable.
    const partial = await groupCounts("group-a");
    expect(partial).toMatchObject({ edges: ROWS - CLEAR_GRAPH_CHUNK_SIZE, entities: ROWS });

    const healthyVectorize = new MockVectorize();
    const retryDry = await clearGraphService(makeDeps(healthyVectorize), adminAuth, {
      group_id: "group-a",
      dry_run: true,
    });
    if (!("confirm_token" in retryDry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    expect(retryDry.impact).toMatchObject({ edges: ROWS - CLEAR_GRAPH_CHUNK_SIZE });

    await clearGraphService(makeDeps(healthyVectorize), adminAuth, {
      group_id: "group-a",
      confirm_token: retryDry.confirm_token,
    });
    expect(await groupCounts("group-a")).toEqual({
      episodes: 0,
      entities: 0,
      edges: 0,
      communities: 0,
      sagas: 0,
      episode_entities: 0,
    });
    expect((await groupCounts("group-b")).entities).toBe(3);
  });
});
