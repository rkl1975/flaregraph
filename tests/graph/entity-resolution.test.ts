import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEntityBatch } from "../../src/graph/entity-resolution";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector, VECTOR_DIMENSIONS } from "../helpers/vectors";
import {
  makeMockAi,
  seedEntityRow,
  seedEpisodeRow,
  WORKFLOW_TEST_NOW_ISO,
} from "../workflows/fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/graph/entity-resolution: resolveEntityBatch", () => {
  let mockIndex: MockVectorize;
  let vectorize: TenantVectorizeClient;

  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    mockIndex = new MockVectorize({ indexedMetadataKeys: ["tenant_id", "group_id", "kind"] });
    vectorize = new TenantVectorizeClient(mockIndex);

    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: "tenant-a", name: "Tenant A" });
    await seedTenant(testEnv.DB, { id: "tenant-b", name: "Tenant B" });
  });

  it("applies cosine thresholds (>=0.90 auto-merge, <0.72 create, 0.72-0.90 decision) and skips re-upsert when text_sha256 is unchanged", async () => {
    const episodeUuid = "66666666-6666-6666-6666-666666666666";
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Entity resolution threshold test episode",
    });

    const autoMergeTargetUuid = "e0000001-0000-0000-0000-000000000001";
    const bandTargetUuid = "e0000002-0000-0000-0000-000000000002";
    const lowScoreTargetUuid = "e0000003-0000-0000-0000-000000000003";

    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: autoMergeTargetUuid,
      name: "Cloudflare Workers",
      summary: "Serverless edge compute",
      labels: ["Platform"],
      vector: makeBasisVector(10),
    });

    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: bandTargetUuid,
      name: "Acme Corporation",
      summary: "Cloud software company",
      labels: ["Organization"],
      vector: makeBasisVector(20),
    });

    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: lowScoreTargetUuid,
      name: "Unrelated Topic",
      summary: "Gardening tools",
      labels: ["Topic"],
      vector: makeBasisVector(30),
    });

    // Ensure cross-tenant vector with high score is NEVER matched
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-b",
      groupId: "main",
      uuid: "eb000001-0000-0000-0000-000000000001",
      name: "Tenant B Secret Entity",
      summary: "Should be isolated",
      labels: ["Secret"],
      vector: makeBasisVector(40),
    });

    const upsertSpy = vi.spyOn(mockIndex, "upsert");

    const decisionQueue = [
      { answer: true, confidence: 0.88, yesProbability: 0.88 }, // for "Acme Corp" -> merge
      { answer: false, confidence: 0.81, yesProbability: 0.19 }, // for "Acme Hardware" -> create new
    ];

    const { ai, embedSpy, decideYesNoSpy } = makeMockAi({
      embed: async (texts) =>
        texts.map((text) => {
          if (text.startsWith("CF Workers")) {
            // Cosine ~0.95 with basis(10) (>= 0.90 -> auto-merge)
            const v = makeBasisVector(10, 11, 0.3);
            return v;
          }
          if (text.startsWith("Acme Corp\n")) {
            // Cosine 0.82 with basis(20) (in [0.72, 0.90) -> decision YES)
            const v = new Array<number>(VECTOR_DIMENSIONS).fill(0);
            v[20] = 0.82;
            v[21] = Math.sqrt(1 - 0.82 * 0.82);
            return v;
          }
          if (text.startsWith("Acme Corporation\n")) {
            // Re-embedded vector using canonical mergeTarget.name
            const v = new Array<number>(VECTOR_DIMENSIONS).fill(0);
            v[20] = 0.97;
            v[25] = Math.sqrt(1 - 0.97 * 0.97);
            return v;
          }
          if (text.startsWith("Acme Hardware\n")) {
            // Cosine 0.78 with basis(20) (in [0.72, 0.90) -> decision NO)
            const v = new Array<number>(VECTOR_DIMENSIONS).fill(0);
            v[20] = 0.78;
            v[22] = Math.sqrt(1 - 0.78 * 0.78);
            return v;
          }
          if (text.startsWith("Rust Lang\n")) {
            // Cosine 0.50 with basis(30) (< 0.72 -> create new)
            const v = new Array<number>(VECTOR_DIMENSIONS).fill(0);
            v[30] = 0.5;
            v[31] = Math.sqrt(1 - 0.5 * 0.5);
            return v;
          }
          // Same vector as tenant-b's basis(40), must NOT match tenant-b!
          return makeBasisVector(40);
        }),
      decideYesNo: async () => {
        const next = decisionQueue.shift();
        if (!next) {
          throw new Error("Unexpected extra decideYesNo call");
        }
        return next;
      },
    });

    const result = await resolveEntityBatch(
      {
        db: testEnv.DB,
        vectorize,
        embedding: ai.embedding,
        decision: ai.decision,
      },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        nowIso: WORKFLOW_TEST_NOW_ISO,
        entities: [
          // Unchanged summary on merge -> text_sha256 unchanged -> skip vector upsert
          { name: "CF Workers", labels: ["Platform"], summary: "Serverless edge compute" },
          // Updated summary on decision merge -> updates D1 + upserts vector
          { name: "Acme Corp", labels: ["Vendor"], summary: "Enterprise cloud software vendor" },
          // Decision false -> creates new
          { name: "Acme Hardware", labels: ["Retail"], summary: "Hardware store chain" },
          // Score < 0.72 -> creates new without decision
          { name: "Rust Lang", labels: ["Language"], summary: "Systems programming language" },
          // Cross-tenant isolation check -> creates new for tenant-a
          {
            name: "Isolated Entity",
            labels: ["Concept"],
            summary: "Should belong only to tenant-a",
          },
        ],
      },
    );

    expect(result.stats).toEqual({
      exactMatches: 0,
      vectorAutoMerges: 1,
      decisionCalls: 2,
      created: 3,
      embeddingsComputed: 6,
    });
    expect(embedSpy).toHaveBeenCalledTimes(2);
    expect(embedSpy).toHaveBeenNthCalledWith(2, [
      "Acme Corporation\nEnterprise cloud software vendor",
    ]);
    expect(decideYesNoSpy).toHaveBeenCalledTimes(2);
    expect(result.nameToUuid["cf workers"]).toBe(autoMergeTargetUuid);
    expect(result.nameToUuid["acme corp"]).toBe(bandTargetUuid);
    expect(result.nameToUuid["acme hardware"]).not.toBe(bandTargetUuid);
    expect(result.nameToUuid["rust lang"]).not.toBe(lowScoreTargetUuid);
    expect(result.nameToUuid["isolated entity"]).not.toBe("eb000001-0000-0000-0000-000000000001");

    // CF Workers had unchanged summary ("Serverless edge compute"), so its vector MUST NOT be re-upserted;
    // only Acme Corp (summary changed, re-embedded under canonical name) + 3 new entities = 4 vectors upserted!
    const upsertedRecords = upsertSpy.mock.calls.flatMap((call) => call[0]);
    const upsertedIds = upsertedRecords.map((v) => v.id);
    const cfWorkersVectorId = await toVectorId("tenant-a", "e", autoMergeTargetUuid);
    const acmeCorpVectorId = await toVectorId("tenant-a", "e", bandTargetUuid);
    expect(upsertedIds).not.toContain(cfWorkersVectorId);
    expect(upsertedIds).toContain(acmeCorpVectorId);
    expect(upsertedIds).toHaveLength(4);
    const acmeUpserted = upsertedRecords.find((v) => v.id === acmeCorpVectorId);
    expect(acmeUpserted?.values[20]).toBeCloseTo(0.97, 6);
    expect(acmeUpserted?.values[25]).toBeCloseTo(Math.sqrt(1 - 0.97 * 0.97), 6);

    // Check merged labels and updated summary on Acme Corporation
    const acmeRow = await testEnv.DB.prepare(
      "SELECT name, summary, labels FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", bandTargetUuid)
      .first<{ name: string; summary: string; labels: string }>();
    expect(acmeRow?.name).toBe("Acme Corporation");
    expect(acmeRow?.summary).toBe("Enterprise cloud software vendor");
    expect(JSON.parse(acmeRow?.labels ?? "[]")).toEqual(["Organization", "Vendor"]);

    // Verify episode_entities provenance has all 5 resolved entities
    const mentions = await testEnv.DB.prepare(
      "SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?",
    )
      .bind("tenant-a", episodeUuid)
      .all<{ entity_uuid: string }>();
    expect(mentions.results).toHaveLength(5);

    // Verify retry idempotency: repeating the exact batch for "Acme Corp" after summary updated
    // does NOT re-upsert Vectorize because text_sha256 now matches!
    upsertSpy.mockClear();
    const secondDecide = vi.fn(async () => ({
      answer: true,
      confidence: 0.9,
      yesProbability: 0.9,
    }));
    const retryRes = await resolveEntityBatch(
      {
        db: testEnv.DB,
        vectorize,
        embedding: ai.embedding,
        decision: { ...ai.decision, decideYesNo: secondDecide },
      },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        nowIso: WORKFLOW_TEST_NOW_ISO,
        entities: [
          { name: "CF Workers", labels: ["Platform"], summary: "Serverless edge compute" },
          { name: "Acme Corp", labels: ["Vendor"], summary: "Enterprise cloud software vendor" },
        ],
      },
    );
    expect(retryRes.nameToUuid["cf workers"]).toBe(autoMergeTargetUuid);
    expect(retryRes.nameToUuid["acme corp"]).toBe(bandTargetUuid);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("merges summary, labels, and attributes on exact-name matches and re-embeds only when text changes", async () => {
    const episodeUuid = "77777777-7777-7777-7777-777777777777";
    const entityUuid = "e7000001-0000-0000-0000-000000000001";
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Exact match merge test",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: entityUuid,
      name: "FallbackNode",
      summary: "",
      labels: ["Entity"],
      vector: makeBasisVector(5),
    });

    const upsertSpy = vi.spyOn(mockIndex, "upsert");
    const { ai } = makeMockAi({
      embed: async (texts) => texts.map(() => makeBasisVector(9)),
    });

    const first = await resolveEntityBatch(
      { db: testEnv.DB, vectorize, embedding: ai.embedding, decision: ai.decision },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        nowIso: WORKFLOW_TEST_NOW_ISO,
        entities: [
          {
            name: "FallbackNode",
            labels: ["Service"],
            summary: "Filled summary from later episode",
            attributes: { tier: 1 },
          },
        ],
      },
    );
    expect(first.stats.exactMatches).toBe(1);
    expect(first.stats.embeddingsComputed).toBe(1);
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    const row = await testEnv.DB.prepare(
      "SELECT summary, labels, attributes FROM entities WHERE tenant_id = 'tenant-a' AND uuid = ?",
    )
      .bind(entityUuid)
      .first<{ summary: string; labels: string; attributes: string | null }>();
    expect(row?.summary).toBe("Filled summary from later episode");
    expect(JSON.parse(row?.labels ?? "[]")).toEqual(["Entity", "Service"]);
    expect(JSON.parse(row?.attributes ?? "null")).toEqual({ tier: 1 });

    // Repeating exact match with identical summary skips re-embedding
    upsertSpy.mockClear();
    const second = await resolveEntityBatch(
      { db: testEnv.DB, vectorize, embedding: ai.embedding, decision: ai.decision },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        nowIso: WORKFLOW_TEST_NOW_ISO,
        entities: [
          {
            name: "FallbackNode",
            labels: ["Service"],
            summary: "Filled summary from later episode",
            attributes: { tier: 1 },
          },
        ],
      },
    );
    expect(second.stats.exactMatches).toBe(1);
    expect(second.stats.embeddingsComputed).toBe(0);
    expect(upsertSpy).not.toHaveBeenCalled();
  });
});
