import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveAndInvalidateEdgeBatch } from "../../src/graph/edge-invalidation";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createMockDecisionProvider, createMockEmbeddingProvider } from "../helpers/ai";
import { ensureTestMigrations, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeWeightedVector } from "../helpers/vectors";
import { SEARCH_TEST_NOW_ISO as NOW_ISO } from "../search/fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/graph/edge-invalidation: active-edge lookup chunking", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it("handles >= 50 unique entity UUIDs without D1 100-param overflow", async () => {
    // Edge invalidation active-edge lookup with >= 50 unique entity UUIDs (previously 102 bound params)
    const tenantBulk = "bulk-invalidation-tenant";
    await seedTenant(testEnv.DB, { id: tenantBulk, createdAt: NOW_ISO });
    const entityStmts: D1PreparedStatement[] = [];
    const nameToUuid: Record<string, string> = {};
    for (let i = 0; i < 54; i++) {
      const name = `bulk-ent-${String(i).padStart(2, "0")}`;
      const uuid = `bulk-uuid-${String(i).padStart(2, "0")}`;
      nameToUuid[name] = uuid;
      entityStmts.push(
        testEnv.DB.prepare(
          `INSERT INTO entities (
            tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          tenantBulk,
          uuid,
          "group-1",
          name,
          name,
          '["Entity"]',
          name,
          `sha-${uuid}`,
          NOW_ISO,
          NOW_ISO,
        ),
      );
    }
    await testEnv.DB.batch(entityStmts);
    await testEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description, content, content_sha256,
        reference_time, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        tenantBulk,
        "ep-bulk-54",
        "group-1",
        "bulk-54",
        "text",
        "test",
        "bulk test",
        "sha-ep-bulk-54",
        NOW_ISO,
        NOW_ISO,
      )
      .run();

    const facts = Array.from({ length: 27 }, (_, idx) => ({
      name: "CONNECTS",
      fact: `Connects bulk entity ${idx * 2} to ${idx * 2 + 1}`,
      source_entity_name: `bulk-ent-${String(idx * 2).padStart(2, "0")}`,
      target_entity_name: `bulk-ent-${String(idx * 2 + 1).padStart(2, "0")}`,
    }));

    const invResult = await resolveAndInvalidateEdgeBatch(
      {
        db: testEnv.DB,
        vectorize: new TenantVectorizeClient(new MockVectorize()),
        embedding: createMockEmbeddingProvider({
          fallbackVector: makeWeightedVector({ 7: 1 }),
        }),
        decision: createMockDecisionProvider({
          defaultYesNo: { answer: false, confidence: 1, yesProbability: 0 },
        }),
      },
      {
        tenantId: tenantBulk,
        groupId: "group-1",
        episodeUuid: "ep-bulk-54",
        referenceTime: NOW_ISO,
        facts,
        nameToUuid,
        nowIso: NOW_ISO,
      },
    );
    expect(invResult.edgeUuids).toHaveLength(27);
  });
});
