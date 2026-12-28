import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureTestMigrations } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const testEnv = env as unknown as TestAppEnv;

const EXPECTED_TABLES = [
  "tenants",
  "api_keys",
  "groups",
  "episodes",
  "entities",
  "episode_entities",
  "edges",
  "communities",
  "sagas",
  "confirm_tokens",
  "ingestion_dlq",
  "tenant_usage_counters",
  "entities_fts",
  "edges_fts",
] as const;

const EXPECTED_INDEXES = [
  "idx_api_keys_tenant",
  "idx_api_keys_tenant_creator",
  "idx_episodes_tenant_group_created",
  "idx_episodes_tenant_group_reftime",
  "idx_episodes_tenant_group_saga",
  "idx_episodes_dedup",
  "idx_episodes_tenant_agent",
  "idx_entities_tenant_group_norm",
  "idx_episode_entities_entity",
  "idx_episode_entities_tenant_group",
  "idx_edges_source_active",
  "idx_edges_target_active",
  "idx_edges_tenant_group_active",
  "idx_communities_tenant_group_updated",
  "idx_sagas_tenant_group_name",
  "idx_confirm_tokens_expires",
  "idx_dlq_tenant_created",
  "idx_dlq_pending",
] as const;

const DROPPED_REDUNDANT_INDEXES = [
  "idx_groups_tenant",
  "idx_entities_tenant_group",
  "idx_communities_tenant_group",
] as const;

const EXPECTED_TRIGGERS = [
  "entities_ai",
  "entities_ad",
  "entities_au",
  "edges_ai",
  "edges_ad",
  "edges_au",
] as const;

describe("migrations/0001..0005: D1 schema & FTS5 invariants", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    expect(testEnv.TEST_MIGRATIONS?.length).toBeGreaterThan(0);
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it("loads D1 migrations cleanly without datetime('now'), INSERT OR REPLACE, or WITHOUT ROWID", () => {
    const migrations = testEnv.TEST_MIGRATIONS ?? [];
    expect(migrations.length).toBeGreaterThanOrEqual(5);

    for (const migration of migrations) {
      const sql = migration.queries.join("\n");
      expect(sql).not.toMatch(/\bdatetime\s*\(\s*['"]now['"]\s*\)/i);
      expect(sql).not.toMatch(/\bINSERT\s+OR\s+REPLACE\b/i);
      expect(sql).not.toMatch(/\bWITHOUT\s+ROWID\b/i);
    }
  });

  it("creates all 12 relational tables, 2 FTS5 virtual tables, all indexes, and triggers", async () => {
    const tablesResult = await testEnv.DB.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string; sql: string | null }>();
    const tableMap = new Map(tablesResult.results.map((row) => [row.name, row.sql ?? ""]));

    for (const tableName of EXPECTED_TABLES) {
      expect(tableMap.has(tableName)).toBe(true);
      expect(tableMap.get(tableName)?.toUpperCase()).not.toContain("WITHOUT ROWID");
    }

    const indexesResult = await testEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index'",
    ).all<{ name: string }>();
    const indexNames = new Set(indexesResult.results.map((row) => row.name));

    for (const indexName of EXPECTED_INDEXES) {
      expect(indexNames.has(indexName)).toBe(true);
    }

    for (const droppedIndex of DROPPED_REDUNDANT_INDEXES) {
      expect(indexNames.has(droppedIndex)).toBe(false);
    }

    const triggersResult = await testEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'",
    ).all<{ name: string }>();
    const triggerNames = new Set(triggersResult.results.map((row) => row.name));

    for (const triggerName of EXPECTED_TRIGGERS) {
      expect(triggerNames.has(triggerName)).toBe(true);
    }
  });

  it("enforces PRAGMA foreign_keys = ON and blocks cross-tenant composite FK linkage", async () => {
    const fkPragma = await testEnv.DB.prepare("PRAGMA foreign_keys").first<{
      foreign_keys: number;
    }>();
    expect(fkPragma?.foreign_keys).toBe(1);

    const nowIso = "2026-12-06T00:00:00.000Z";
    const nowMs = 1_796_515_200_000;

    await testEnv.DB.batch([
      testEnv.DB.prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)").bind(
        "tenant-a",
        "Tenant A",
        nowIso,
      ),
      testEnv.DB.prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)").bind(
        "tenant-b",
        "Tenant B",
        nowIso,
      ),
      testEnv.DB.prepare(
        `INSERT INTO episodes (
          tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-a",
        "ep-a1",
        "main",
        "Episode A1",
        "text",
        "Hello A",
        "sha-a1",
        nowIso,
        nowIso,
      ),
      testEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-a",
        "ent-a1",
        "main",
        "Alice",
        "alice",
        '["Person"]',
        "Engineer",
        "sha-ea1",
        nowIso,
        nowIso,
      ),
      testEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-b",
        "ent-b1",
        "main",
        "Bob",
        "bob",
        '["Person"]',
        "Designer",
        "sha-eb1",
        nowIso,
        nowIso,
      ),
    ]);

    // Missing tenant must be rejected on entities
    await expect(
      testEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "missing-tenant",
          "ent-x",
          "main",
          "Ghost",
          "ghost",
          "[]",
          "None",
          "sha-x",
          nowIso,
          nowIso,
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

    // Cross-tenant edge referencing tenant-a source and tenant-b target must fail
    await expect(
      testEnv.DB.prepare(
        `INSERT INTO edges (
          tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
          name, fact, text_sha256, episodes, created_at, valid_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "tenant-a",
          "edge-cross",
          "main",
          "ent-a1",
          "ent-b1",
          "KNOWS",
          "Alice knows Bob",
          "sha-edge-cross",
          '["ep-a1"]',
          nowIso,
          nowIso,
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

    // Cross-tenant episode_entities linkage must fail
    await expect(
      testEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
        .bind("tenant-a", "main", "ep-a1", "ent-b1", nowIso)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

    // confirm_tokens allows key_id = "bootstrap" without an api_keys row, while still enforcing tenant_id FK
    await testEnv.DB.prepare(
      `INSERT INTO confirm_tokens (token_hash, tenant_id, key_id, action, params_hash, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    )
      .bind("hash-bootstrap-1", "tenant-a", "bootstrap", "clear_graph", "params-1", nowMs + 600_000)
      .run();

    await expect(
      testEnv.DB.prepare(
        `INSERT INTO confirm_tokens (token_hash, tenant_id, key_id, action, params_hash, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
        .bind(
          "hash-missing-tenant",
          "missing-tenant",
          "bootstrap",
          "clear_graph",
          "params-1",
          nowMs + 600_000,
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

    // Same-tenant episode_entities succeeds and cascades on tenant delete
    await testEnv.DB.prepare(
      `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind("tenant-a", "main", "ep-a1", "ent-a1", nowIso)
      .run();

    await testEnv.DB.prepare("DELETE FROM tenants WHERE id = ?").bind("tenant-a").run();
    const remainingTokens = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM confirm_tokens WHERE tenant_id = ?",
    )
      .bind("tenant-a")
      .first<{ cnt: number }>();
    const remainingLinks = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM episode_entities WHERE tenant_id = ?",
    )
      .bind("tenant-a")
      .first<{ cnt: number }>();

    expect(remainingTokens?.cnt).toBe(0);
    expect(remainingLinks?.cnt).toBe(0);

    await testEnv.DB.prepare("DELETE FROM tenants WHERE id = ?").bind("tenant-b").run();
  });

  it("keeps entities_fts and edges_fts synchronized across INSERT, ON CONFLICT DO UPDATE, and DELETE", async () => {
    const nowIso = "2026-12-06T01:00:00.000Z";
    const updatedIso = "2026-12-06T02:00:00.000Z";

    await testEnv.DB.prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)")
      .bind("tenant-fts", "Tenant FTS", nowIso)
      .run();

    // 1. INSERT entities and edge
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-fts",
        "ent-1",
        "main",
        "Cloudflare Workers",
        "cloudflare workers",
        '["Platform"]',
        "Serverless edge runtime",
        "sha-1",
        nowIso,
        nowIso,
      ),
      testEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-fts",
        "ent-2",
        "main",
        "D1 Database",
        "d1 database",
        '["Storage"]',
        "SQLite serverless database",
        "sha-2",
        nowIso,
        nowIso,
      ),
      testEnv.DB.prepare(
        `INSERT INTO edges (
          tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
          name, fact, text_sha256, episodes, created_at, valid_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-fts",
        "edge-1",
        "main",
        "ent-1",
        "ent-2",
        "USES_STORAGE",
        "Cloudflare Workers queries D1 Database via SQL",
        "sha-edge-1",
        '["ep-1"]',
        nowIso,
        nowIso,
      ),
    ]);

    const entInsertHits = await testEnv.DB.prepare(
      `SELECT e.uuid
       FROM entities_fts f
       JOIN entities e ON e.rowid = f.rowid
       WHERE entities_fts MATCH 'serverless' AND e.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(entInsertHits.results.map((r) => r.uuid).sort()).toEqual(["ent-1", "ent-2"]);

    const edgeInsertHits = await testEnv.DB.prepare(
      `SELECT ed.uuid
       FROM edges_fts f
       JOIN edges ed ON ed.rowid = f.rowid
       WHERE edges_fts MATCH 'queries' AND ed.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(edgeInsertHits.results.map((r) => r.uuid)).toEqual(["edge-1"]);

    await testEnv.DB.prepare(
      "INSERT INTO entities_fts(entities_fts) VALUES('integrity-check')",
    ).run();
    await testEnv.DB.prepare("INSERT INTO edges_fts(edges_fts) VALUES('integrity-check')").run();

    // 2. ON CONFLICT(tenant_id, uuid) DO UPDATE on entities and edges
    await testEnv.DB.prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        name = excluded.name,
        normalized_name = excluded.normalized_name,
        summary = excluded.summary,
        text_sha256 = excluded.text_sha256,
        updated_at = excluded.updated_at`,
    )
      .bind(
        "tenant-fts",
        "ent-1",
        "main",
        "Cloudflare Workers",
        "cloudflare workers",
        '["Platform"]',
        "V8 isolate compute platform",
        "sha-1-v2",
        nowIso,
        updatedIso,
      )
      .run();

    await testEnv.DB.prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        name = excluded.name,
        fact = excluded.fact,
        text_sha256 = excluded.text_sha256,
        invalid_at = excluded.invalid_at`,
    )
      .bind(
        "tenant-fts",
        "edge-1",
        "main",
        "ent-1",
        "ent-2",
        "CONNECTS_TO",
        "Workers connects to D1 over binding",
        "sha-edge-1-v2",
        '["ep-1"]',
        nowIso,
        nowIso,
      )
      .run();

    const oldEntToken = await testEnv.DB.prepare(
      `SELECT e.uuid
       FROM entities_fts f
       JOIN entities e ON e.rowid = f.rowid
       WHERE entities_fts MATCH 'runtime' AND e.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(oldEntToken.results).toEqual([]);

    const newEntToken = await testEnv.DB.prepare(
      `SELECT e.uuid
       FROM entities_fts f
       JOIN entities e ON e.rowid = f.rowid
       WHERE entities_fts MATCH 'isolate' AND e.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(newEntToken.results.map((r) => r.uuid)).toEqual(["ent-1"]);

    const oldEdgeToken = await testEnv.DB.prepare(
      `SELECT ed.uuid
       FROM edges_fts f
       JOIN edges ed ON ed.rowid = f.rowid
       WHERE edges_fts MATCH 'queries' AND ed.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(oldEdgeToken.results).toEqual([]);

    const newEdgeToken = await testEnv.DB.prepare(
      `SELECT ed.uuid
       FROM edges_fts f
       JOIN edges ed ON ed.rowid = f.rowid
       WHERE edges_fts MATCH 'binding' AND ed.tenant_id = ?`,
    )
      .bind("tenant-fts")
      .all<{ uuid: string }>();
    expect(newEdgeToken.results.map((r) => r.uuid)).toEqual(["edge-1"]);

    await testEnv.DB.prepare(
      "INSERT INTO entities_fts(entities_fts) VALUES('integrity-check')",
    ).run();
    await testEnv.DB.prepare("INSERT INTO edges_fts(edges_fts) VALUES('integrity-check')").run();

    // 3. DELETE edge and entity (including cascade delete of remaining rows)
    await testEnv.DB.prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
      .bind("tenant-fts", "edge-1")
      .run();

    const edgeAfterDelete = await testEnv.DB.prepare(
      "SELECT rowid FROM edges_fts WHERE edges_fts MATCH 'binding'",
    ).all<{ rowid: number }>();
    expect(edgeAfterDelete.results).toEqual([]);

    await testEnv.DB.prepare("DELETE FROM entities WHERE tenant_id = ? AND uuid = ?")
      .bind("tenant-fts", "ent-1")
      .run();

    const entAfterDelete = await testEnv.DB.prepare(
      "SELECT rowid FROM entities_fts WHERE entities_fts MATCH 'isolate'",
    ).all<{ rowid: number }>();
    expect(entAfterDelete.results).toEqual([]);

    await testEnv.DB.prepare(
      "INSERT INTO entities_fts(entities_fts) VALUES('integrity-check')",
    ).run();
    await testEnv.DB.prepare("INSERT INTO edges_fts(edges_fts) VALUES('integrity-check')").run();

    await testEnv.DB.prepare("DELETE FROM tenants WHERE id = ?").bind("tenant-fts").run();

    const ent2AfterCascade = await testEnv.DB.prepare(
      "SELECT rowid FROM entities_fts WHERE entities_fts MATCH 'd1'",
    ).all<{ rowid: number }>();
    expect(ent2AfterCascade.results).toEqual([]);

    await testEnv.DB.prepare(
      "INSERT INTO entities_fts(entities_fts) VALUES('integrity-check')",
    ).run();
    await testEnv.DB.prepare("INSERT INTO edges_fts(edges_fts) VALUES('integrity-check')").run();
  });

  it("enforces tenant-scoped unique saga names and allows cross-tenant same saga names", async () => {
    const nowIso = "2026-12-06T03:00:00.000Z";
    await testEnv.DB.batch([
      testEnv.DB.prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)").bind(
        "tenant-s1",
        "Tenant S1",
        nowIso,
      ),
      testEnv.DB.prepare("INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)").bind(
        "tenant-s2",
        "Tenant S2",
        nowIso,
      ),
      testEnv.DB.prepare(
        "INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind("tenant-s1", "saga-1", "main", "onboarding", null, '["ep-1"]', nowIso),
      testEnv.DB.prepare(
        "INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind("tenant-s2", "saga-2", "main", "onboarding", null, '["ep-2"]', nowIso),
    ]);

    await expect(
      testEnv.DB.prepare(
        "INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
        .bind("tenant-s1", "saga-dup", "main", "onboarding", null, '["ep-3"]', nowIso)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    await testEnv.DB.batch([
      testEnv.DB.prepare("DELETE FROM tenants WHERE id = ?").bind("tenant-s1"),
      testEnv.DB.prepare("DELETE FROM tenants WHERE id = ?").bind("tenant-s2"),
    ]);
  });
});
