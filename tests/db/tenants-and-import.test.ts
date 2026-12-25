import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthContext } from "../../src/auth/types";
import { buildImportUpsertStatements } from "../../src/db/import-statements";
import { getEdgeWithGroupCheck, getEpisodeWithGroupCheck } from "../../src/db/scoped-records";
import { createTenant } from "../../src/db/tenants";
import {
  DEFAULT_TEST_NOW_ISO,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const testEnv = env as unknown as TestAppEnv;

describe("src/db: tenants sentinel, scoped-records fallback, and import upsert guards", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it('rejects reserved sentinel tenant_id "__platform__" in createTenant', async () => {
    await expect(
      createTenant(testEnv.DB, {
        id: "__platform__",
        name: "Reserved Sentinel",
        createdAt: DEFAULT_TEST_NOW_ISO,
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_input",
    });

    const row = await testEnv.DB.prepare("SELECT id FROM tenants WHERE id = ? LIMIT 1")
      .bind("__platform__")
      .first<{ id: string }>();
    expect(row).toBeNull();
  });

  it("delegates pre-scoped bootstrap tenant fallback to resolveTargetTenantId in scoped-records", async () => {
    await seedTenant(testEnv.DB, { id: "tenant-boot", name: "Bootstrap Tenant" });

    const statements = buildImportUpsertStatements(
      testEnv.DB,
      "tenant-boot",
      DEFAULT_TEST_NOW_ISO,
      {
        episodes: [
          {
            uuid: "ep-1",
            group_id: "g1",
            name: "Ep 1",
            source: "text",
            content: "Body",
            content_sha256: "sha-ep-1",
            reference_time: DEFAULT_TEST_NOW_ISO,
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: "ent-1",
            group_id: "g1",
            name: "Alice",
            normalized_name: "alice",
            labels_json: '["Person"]',
            summary: "Person summary",
            text_sha256: "sha-ent-1",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: DEFAULT_TEST_NOW_ISO,
          },
          {
            uuid: "ent-2",
            group_id: "g1",
            name: "Bob",
            normalized_name: "bob",
            labels_json: '["Person"]',
            summary: "Person summary",
            text_sha256: "sha-ent-2",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        episode_entities: [
          {
            group_id: "g1",
            episode_uuid: "ep-1",
            entity_uuid: "ent-1",
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        edges: [
          {
            uuid: "edge-1",
            group_id: "g1",
            source_node_uuid: "ent-1",
            target_node_uuid: "ent-2",
            name: "KNOWS",
            fact: "Alice knows Bob",
            text_sha256: "sha-edge-1",
            episodes_json: '["ep-1"]',
            created_at: DEFAULT_TEST_NOW_ISO,
            valid_at: DEFAULT_TEST_NOW_ISO,
            attributes_json: null,
          },
        ],
      },
    );
    await testEnv.DB.batch(statements);

    const preScopedBootstrap: AuthContext = {
      kind: "bootstrap",
      tenantId: "tenant-boot",
      keyId: "bootstrap",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    };
    const episode = await getEpisodeWithGroupCheck(testEnv.DB, preScopedBootstrap, "ep-1");
    const edge = await getEdgeWithGroupCheck(testEnv.DB, preScopedBootstrap, "edge-1");
    expect(episode?.tenant_id).toBe("tenant-boot");
    expect(edge?.tenant_id).toBe("tenant-boot");

    const platformBootstrap: AuthContext = {
      kind: "bootstrap",
      tenantId: "__platform__",
      keyId: "bootstrap",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    };
    await expect(
      getEpisodeWithGroupCheck(testEnv.DB, platformBootstrap, "ep-1"),
    ).rejects.toMatchObject({ status: 400, code: "tenant_id_required" });
  });

  it("does not overwrite group_id on cross-group import conflicts and uses DO NOTHING for episode_entities", async () => {
    await seedTenant(testEnv.DB, { id: "tenant-imp", name: "Import Tenant" });

    const initialStatements = buildImportUpsertStatements(
      testEnv.DB,
      "tenant-imp",
      DEFAULT_TEST_NOW_ISO,
      {
        episodes: [
          {
            uuid: "ep-imp-1",
            group_id: "g1",
            name: "Original Episode",
            source: "text",
            content: "Original content",
            content_sha256: "sha-orig",
            reference_time: DEFAULT_TEST_NOW_ISO,
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: "ent-imp-1",
            group_id: "g1",
            name: "Original Entity",
            normalized_name: "original entity",
            labels_json: '["Entity"]',
            summary: "Original summary",
            text_sha256: "sha-ent-orig",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: DEFAULT_TEST_NOW_ISO,
          },
          {
            uuid: "ent-imp-2",
            group_id: "g1",
            name: "Target Entity",
            normalized_name: "target entity",
            labels_json: '["Entity"]',
            summary: "Target summary",
            text_sha256: "sha-ent-2-orig",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        episode_entities: [
          {
            group_id: "g1",
            episode_uuid: "ep-imp-1",
            entity_uuid: "ent-imp-1",
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        edges: [
          {
            uuid: "edge-imp-1",
            group_id: "g1",
            source_node_uuid: "ent-imp-1",
            target_node_uuid: "ent-imp-2",
            name: "LINKS_TO",
            fact: "Original fact",
            text_sha256: "sha-edge-orig",
            episodes_json: '["ep-imp-1"]',
            created_at: DEFAULT_TEST_NOW_ISO,
            valid_at: DEFAULT_TEST_NOW_ISO,
            attributes_json: null,
          },
        ],
      },
    );
    await testEnv.DB.batch(initialStatements);

    // Cross-group upsert attempts must abort the entire D1 batch atomically (NOT NULL on group_id)
    const crossGroupStatements = buildImportUpsertStatements(
      testEnv.DB,
      "tenant-imp",
      "2026-12-07T00:00:00.000Z",
      {
        episodes: [
          {
            uuid: "ep-imp-1",
            group_id: "g2",
            name: "Hijacked Episode",
            source: "text",
            content: "Hijacked content",
            content_sha256: "sha-hijack",
            reference_time: DEFAULT_TEST_NOW_ISO,
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: "ent-imp-1",
            group_id: "g2",
            name: "Hijacked Entity",
            normalized_name: "hijacked entity",
            labels_json: '["Entity"]',
            summary: "Hijacked summary",
            text_sha256: "sha-ent-hijack",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: "2026-12-07T00:00:00.000Z",
          },
        ],
        episode_entities: [
          {
            group_id: "g2",
            episode_uuid: "ep-imp-1",
            entity_uuid: "ent-imp-1",
            created_at: "2026-12-07T00:00:00.000Z",
          },
        ],
        edges: [
          {
            uuid: "edge-imp-1",
            group_id: "g2",
            source_node_uuid: "ent-imp-1",
            target_node_uuid: "ent-imp-2",
            name: "HIJACKED",
            fact: "Hijacked fact",
            text_sha256: "sha-edge-hijack",
            episodes_json: '["ep-imp-1"]',
            created_at: DEFAULT_TEST_NOW_ISO,
            valid_at: DEFAULT_TEST_NOW_ISO,
            attributes_json: null,
          },
        ],
      },
    );
    await expect(testEnv.DB.batch(crossGroupStatements)).rejects.toThrow(
      /NOT NULL constraint failed:\s*(?:episodes|entities|edges)\.group_id/i,
    );

    const epAfterCross = await testEnv.DB.prepare(
      "SELECT group_id, name, content FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "ep-imp-1")
      .first<{ group_id: string; name: string; content: string }>();
    expect(epAfterCross).toEqual({
      group_id: "g1",
      name: "Original Episode",
      content: "Original content",
    });

    const entAfterCross = await testEnv.DB.prepare(
      "SELECT group_id, name, summary FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "ent-imp-1")
      .first<{ group_id: string; name: string; summary: string }>();
    expect(entAfterCross).toEqual({
      group_id: "g1",
      name: "Original Entity",
      summary: "Original summary",
    });

    const eeAfterCross = await testEnv.DB.prepare(
      "SELECT group_id FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ? AND entity_uuid = ?",
    )
      .bind("tenant-imp", "ep-imp-1", "ent-imp-1")
      .first<{ group_id: string }>();
    expect(eeAfterCross).toEqual({ group_id: "g1" });

    const edgeAfterCross = await testEnv.DB.prepare(
      "SELECT group_id, name, fact FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "edge-imp-1")
      .first<{ group_id: string; name: string; fact: string }>();
    expect(edgeAfterCross).toEqual({
      group_id: "g1",
      name: "LINKS_TO",
      fact: "Original fact",
    });

    // Same-group upsert still updates episodes, entities, and edges
    const sameGroupStatements = buildImportUpsertStatements(
      testEnv.DB,
      "tenant-imp",
      "2026-12-08T00:00:00.000Z",
      {
        episodes: [
          {
            uuid: "ep-imp-1",
            group_id: "g1",
            name: "Updated Episode",
            source: "text",
            content: "Updated content",
            content_sha256: "sha-updated",
            reference_time: DEFAULT_TEST_NOW_ISO,
            created_at: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: "ent-imp-1",
            group_id: "g1",
            name: "Updated Entity",
            normalized_name: "updated entity",
            labels_json: '["Entity"]',
            summary: "Updated summary",
            text_sha256: "sha-ent-updated",
            attributes_json: null,
            created_at: DEFAULT_TEST_NOW_ISO,
            updated_at: "2026-12-08T00:00:00.000Z",
          },
        ],
        episode_entities: [
          {
            group_id: "g1",
            episode_uuid: "ep-imp-1",
            entity_uuid: "ent-imp-1",
            created_at: "2026-12-08T00:00:00.000Z",
          },
        ],
        edges: [
          {
            uuid: "edge-imp-1",
            group_id: "g1",
            source_node_uuid: "ent-imp-1",
            target_node_uuid: "ent-imp-2",
            name: "UPDATED_LINK",
            fact: "Updated fact",
            text_sha256: "sha-edge-updated",
            episodes_json: '["ep-imp-1"]',
            created_at: DEFAULT_TEST_NOW_ISO,
            valid_at: DEFAULT_TEST_NOW_ISO,
            attributes_json: null,
          },
        ],
      },
    );
    await testEnv.DB.batch(sameGroupStatements);

    const epAfterSame = await testEnv.DB.prepare(
      "SELECT group_id, name FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "ep-imp-1")
      .first<{ group_id: string; name: string }>();
    expect(epAfterSame).toEqual({ group_id: "g1", name: "Updated Episode" });

    const entAfterSame = await testEnv.DB.prepare(
      "SELECT group_id, name FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "ent-imp-1")
      .first<{ group_id: string; name: string }>();
    expect(entAfterSame).toEqual({ group_id: "g1", name: "Updated Entity" });

    const edgeAfterSame = await testEnv.DB.prepare(
      "SELECT group_id, name, fact FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-imp", "edge-imp-1")
      .first<{ group_id: string; name: string; fact: string }>();
    expect(edgeAfterSame).toEqual({
      group_id: "g1",
      name: "UPDATED_LINK",
      fact: "Updated fact",
    });
  });
});
