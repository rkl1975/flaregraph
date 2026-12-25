import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EdgeRecord } from "../../src/db/types";
import { resolveAndInvalidateEdgeBatch } from "../../src/graph/edge-invalidation";
import { computeEdgeTextSha256 } from "../../src/graph/text";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { VECTOR_DIMENSIONS } from "../../src/vector/constants";
import { createMockDecisionProvider, createMockEmbeddingProvider } from "../helpers/ai";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector, makeWeightedVector } from "../helpers/vectors";
import { makeMockAi, seedEntityRow, seedEpisodeRow } from "../workflows/fixtures";

const testEnv = env as unknown as TestAppEnv;
const NOW_ISO = "2026-12-06T12:00:00.000Z";

async function seedEdgeRow(
  db: D1Database,
  vectorize: TenantVectorizeClient,
  input: {
    tenantId: string;
    groupId: string;
    uuid: string;
    sourceUuid: string;
    targetUuid: string;
    name: string;
    fact: string;
    episodeUuid: string;
    validAt: string | null;
    invalidAt?: string | null;
    expiredAt?: string | null;
    createdAt?: string;
    vector?: number[];
  },
): Promise<void> {
  const textSha256 = await computeEdgeTextSha256(input.name, input.fact);
  await db
    .prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        fact = excluded.fact,
        text_sha256 = excluded.text_sha256,
        valid_at = excluded.valid_at,
        invalid_at = excluded.invalid_at,
        expired_at = excluded.expired_at`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.sourceUuid,
      input.targetUuid,
      input.name,
      input.fact,
      textSha256,
      JSON.stringify([input.episodeUuid]),
      input.createdAt ?? NOW_ISO,
      input.validAt,
      input.invalidAt ?? null,
      input.expiredAt ?? null,
    )
    .run();

  if (input.vector) {
    await vectorize.upsertRecords(input.tenantId, input.groupId, [
      { kind: "f", uuid: input.uuid, values: input.vector },
    ]);
  }
}

describe("src/graph/edge-invalidation: resolveAndInvalidateEdgeBatch", () => {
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

  it("inserts edges with 0 decision calls when zero candidates exist and upserts fact vector", async () => {
    const episodeUuid = "10000000-0000-0000-0000-000000000001";
    const aliceUuid = "e1000000-0000-0000-0000-000000000001";
    const acmeUuid = "e1000000-0000-0000-0000-000000000002";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Alice founded Acme.",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: acmeUuid,
      name: "Acme",
    });

    // Cross-tenant fact with identical vector must never count as a candidate
    const tenantBAlice = "eb000000-0000-0000-0000-000000000001";
    const tenantBAcme = "eb000000-0000-0000-0000-000000000002";
    const tenantBEp = "10000000-0000-0000-0000-000000000099";
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-b",
      groupId: "main",
      episodeUuid: tenantBEp,
      content: "Tenant B fact",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-b",
      groupId: "main",
      uuid: tenantBAlice,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-b",
      groupId: "main",
      uuid: tenantBAcme,
      name: "Acme",
    });
    await seedEdgeRow(testEnv.DB, vectorize, {
      tenantId: "tenant-b",
      groupId: "main",
      uuid: "fb000000-0000-0000-0000-000000000001",
      sourceUuid: tenantBAlice,
      targetUuid: tenantBAcme,
      name: "FOUNDED",
      fact: "Alice founded Acme",
      episodeUuid: tenantBEp,
      validAt: "2025-01-01T00:00:00.000Z",
      vector: makeBasisVector(5),
    });

    const upsertSpy = vi.spyOn(mockIndex, "upsert");
    const { ai, decideYesNoSpy, embedSpy } = makeMockAi({
      embed: async (texts) => texts.map(() => makeBasisVector(5)),
    });

    const result = await resolveAndInvalidateEdgeBatch(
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
        referenceTime: NOW_ISO,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          acme: acmeUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "FOUNDED",
            fact: "Alice founded Acme",
          },
        ],
      },
    );

    expect(decideYesNoSpy).not.toHaveBeenCalled();
    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(result.edgeUuids).toHaveLength(1);
    expect(result.invalidatedUuids).toEqual([]);
    expect(result.stats).toEqual({
      inserted: 1,
      invalidated: 0,
      preClosed: 0,
      decisionCalls: 0,
      embeddingsComputed: 1,
      fallbackEntitiesCreated: 0,
    });

    const newEdgeUuid = result.edgeUuids[0];
    expect(newEdgeUuid).toBeDefined();

    const storedEdge = await testEnv.DB.prepare(
      "SELECT * FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", newEdgeUuid)
      .first<EdgeRecord>();
    expect(storedEdge?.name).toBe("FOUNDED");
    expect(storedEdge?.fact).toBe("Alice founded Acme");
    expect(storedEdge?.valid_at).toBe(NOW_ISO);
    expect(storedEdge?.invalid_at).toBeNull();
    expect(storedEdge?.expired_at).toBeNull();

    const expectedVectorId = await toVectorId("tenant-a", "f", newEdgeUuid ?? "");
    const storedVectors = await mockIndex.getByIds([expectedVectorId]);
    expect(storedVectors).toHaveLength(1);
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    // Retry with identical text_sha256 skips Vectorize re-upsert and makes 0 decision calls
    upsertSpy.mockClear();
    const retryResult = await resolveAndInvalidateEdgeBatch(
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
        referenceTime: NOW_ISO,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          acme: acmeUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "FOUNDED",
            fact: "Alice founded Acme",
          },
        ],
      },
    );
    expect(retryResult.edgeUuids).toEqual(result.edgeUuids);
    expect(decideYesNoSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("invalidates active contradicted edge when new.valid_at >= existing.valid_at (including Vectorize >= 0.80 candidates)", async () => {
    const oldEpisodeUuid = "20000000-0000-0000-0000-000000000001";
    const newEpisodeUuid = "20000000-0000-0000-0000-000000000002";
    const aliceUuid = "e2000000-0000-0000-0000-000000000001";
    const acmeUuid = "e2000000-0000-0000-0000-000000000002";
    const globexUuid = "e2000000-0000-0000-0000-000000000003";
    const oldEdgeUuid = "f2000000-0000-0000-0000-000000000001";

    const existingValidAt = "2026-01-10T00:00:00.000Z";
    const newValidAt = "2026-06-15T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: oldEpisodeUuid,
      content: "Alice works at Acme.",
      referenceTime: existingValidAt,
    });
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: newEpisodeUuid,
      content: "Alice left Acme and now works at Globex.",
      referenceTime: newValidAt,
    });

    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: acmeUuid,
      name: "Acme",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: globexUuid,
      name: "Globex",
    });

    // Different entity pair (Alice -> Acme vs Alice -> Globex), matched via Vectorize score >= 0.80
    await seedEdgeRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: oldEdgeUuid,
      sourceUuid: aliceUuid,
      targetUuid: acmeUuid,
      name: "WORKS_AT",
      fact: "Alice works at Acme",
      episodeUuid: oldEpisodeUuid,
      validAt: existingValidAt,
      createdAt: existingValidAt,
      vector: makeBasisVector(12),
    });

    const newFactVec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
    newFactVec[12] = 0.86;
    newFactVec[13] = Math.sqrt(1 - 0.86 * 0.86);

    const { ai, decideYesNoSpy } = makeMockAi({
      embed: async () => [newFactVec],
      decideYesNo: async (params) => {
        expect(params.input).toContain(oldEdgeUuid);
        return { answer: true, confidence: 0.94, yesProbability: 0.94 };
      },
    });

    const result = await resolveAndInvalidateEdgeBatch(
      {
        db: testEnv.DB,
        vectorize,
        embedding: ai.embedding,
        decision: ai.decision,
      },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: newEpisodeUuid,
        referenceTime: newValidAt,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          globex: globexUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Globex",
            name: "WORKS_AT",
            fact: "Alice works at Globex",
            valid_at: newValidAt,
          },
        ],
      },
    );

    expect(decideYesNoSpy).toHaveBeenCalledTimes(1);
    expect(result.invalidatedUuids).toEqual([oldEdgeUuid]);
    expect(result.stats.invalidated).toBe(1);
    expect(result.stats.preClosed).toBe(0);

    const oldEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", oldEdgeUuid)
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(oldEdge?.valid_at).toBe(existingValidAt);
    expect(oldEdge?.invalid_at).toBe(newValidAt);
    expect(oldEdge?.expired_at).toBe(NOW_ISO);

    const newEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(newEdge?.valid_at).toBe(newValidAt);
    expect(newEdge?.invalid_at).toBeNull();
    expect(newEdge?.expired_at).toBeNull();
  });

  it("treats equal valid_at as a replacement and invalidates the existing edge", async () => {
    const oldEpisodeUuid = "25000000-0000-0000-0000-000000000001";
    const newEpisodeUuid = "25000000-0000-0000-0000-000000000002";
    const aliceUuid = "e2500000-0000-0000-0000-000000000001";
    const acmeUuid = "e2500000-0000-0000-0000-000000000002";
    const oldEdgeUuid = "f2500000-0000-0000-0000-000000000001";
    const validAt = "2026-04-01T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: oldEpisodeUuid,
      content: "Alice works at Acme.",
      referenceTime: validAt,
    });
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: newEpisodeUuid,
      content: "Correction: Alice works at Acme part time.",
      referenceTime: validAt,
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: acmeUuid,
      name: "Acme",
    });
    await seedEdgeRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: oldEdgeUuid,
      sourceUuid: aliceUuid,
      targetUuid: acmeUuid,
      name: "WORKS_AT",
      fact: "Alice works at Acme full time",
      episodeUuid: oldEpisodeUuid,
      validAt,
      createdAt: validAt,
    });

    const { ai, decideYesNoSpy } = makeMockAi({
      embed: async () => [makeBasisVector(18)],
      decideYesNo: async () => ({ answer: true, confidence: 0.9, yesProbability: 0.9 }),
    });

    const result = await resolveAndInvalidateEdgeBatch(
      {
        db: testEnv.DB,
        vectorize,
        embedding: ai.embedding,
        decision: ai.decision,
      },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: newEpisodeUuid,
        referenceTime: validAt,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          acme: acmeUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice works at Acme part time",
            valid_at: validAt,
          },
        ],
      },
    );

    expect(decideYesNoSpy).toHaveBeenCalledTimes(1);
    expect(result.invalidatedUuids).toEqual([oldEdgeUuid]);

    const oldEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", oldEdgeUuid)
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(oldEdge?.valid_at).toBe(validAt);
    expect(oldEdge?.invalid_at).toBe(validAt);
    expect(oldEdge?.expired_at).toBe(NOW_ISO);

    const newEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(newEdge?.valid_at).toBe(validAt);
    expect(newEdge?.invalid_at).toBeNull();
    expect(newEdge?.expired_at).toBeNull();
  });

  it("handles out-of-order history (new.valid_at < existing.valid_at) by pre-closing the historical edge and keeping the newer edge active", async () => {
    const newerEpisodeUuid = "30000000-0000-0000-0000-000000000001";
    const olderEpisodeUuid = "30000000-0000-0000-0000-000000000002";
    const aliceUuid = "e3000000-0000-0000-0000-000000000001";
    const roleUuid = "e3000000-0000-0000-0000-000000000002";
    const newerEdgeUuid = "f3000000-0000-0000-0000-000000000001";

    const existingValidAt = "2026-08-01T00:00:00.000Z";
    const historicalValidAt = "2024-03-01T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: newerEpisodeUuid,
      content: "Alice lives in Austin.",
      referenceTime: existingValidAt,
    });
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: olderEpisodeUuid,
      content: "In 2024, Alice lived in Seattle.",
      referenceTime: historicalValidAt,
    });

    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: roleUuid,
      name: "Seattle",
    });

    // Existing active edge shares entity pair (reverse/same pair triggers candidate without needing vector >= 0.80)
    await seedEdgeRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: newerEdgeUuid,
      sourceUuid: aliceUuid,
      targetUuid: roleUuid,
      name: "RESIDES_IN",
      fact: "Alice lives in Austin",
      episodeUuid: newerEpisodeUuid,
      validAt: existingValidAt,
      createdAt: existingValidAt,
    });

    const { ai, decideYesNoSpy } = makeMockAi({
      embed: async () => [makeBasisVector(25)],
      decideYesNo: async () => ({ answer: true, confidence: 0.91, yesProbability: 0.91 }),
    });

    const result = await resolveAndInvalidateEdgeBatch(
      {
        db: testEnv.DB,
        vectorize,
        embedding: ai.embedding,
        decision: ai.decision,
      },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: olderEpisodeUuid,
        referenceTime: historicalValidAt,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          seattle: roleUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Seattle",
            name: "RESIDES_IN",
            fact: "Alice lived in Seattle",
            valid_at: historicalValidAt,
          },
        ],
      },
    );

    expect(decideYesNoSpy).toHaveBeenCalledTimes(1);
    expect(result.invalidatedUuids).toEqual([]);
    expect(result.stats.invalidated).toBe(0);
    expect(result.stats.preClosed).toBe(1);

    // Existing newer edge MUST remain active
    const newerEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", newerEdgeUuid)
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(newerEdge?.valid_at).toBe(existingValidAt);
    expect(newerEdge?.invalid_at).toBeNull();
    expect(newerEdge?.expired_at).toBeNull();

    // Historical edge MUST be pre-closed with invalid_at = existing.valid_at (>= valid_at)
    const historicalEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(historicalEdge?.valid_at).toBe(historicalValidAt);
    expect(historicalEdge?.invalid_at).toBe(existingValidAt);
    expect(historicalEdge?.expired_at).toBe(NOW_ISO);
    expect(Date.parse(historicalEdge?.invalid_at ?? "")).toBeGreaterThanOrEqual(
      Date.parse(historicalEdge?.valid_at ?? ""),
    );
  });

  it("invalidates a contradictory active edge inserted earlier in the same batch across different entity pairs", async () => {
    const episodeUuid = "35000000-0000-0000-0000-000000000001";
    const aliceUuid = "e3500000-0000-0000-0000-000000000001";
    const acmeUuid = "e3500000-0000-0000-0000-000000000002";
    const globexUuid = "e3500000-0000-0000-0000-000000000003";
    const firstValidAt = "2026-01-10T00:00:00.000Z";
    const secondValidAt = "2026-06-15T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Alice left Acme and joined Globex.",
      referenceTime: secondValidAt,
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: acmeUuid,
      name: "Acme",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: globexUuid,
      name: "Globex",
    });

    const sharedFactVector = makeBasisVector(33);
    const { ai, decideYesNoSpy } = makeMockAi({
      embed: async (texts) => texts.map(() => sharedFactVector),
      decideYesNo: async () => ({ answer: true, confidence: 0.95, yesProbability: 0.95 }),
    });

    const result = await resolveAndInvalidateEdgeBatch(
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
        referenceTime: secondValidAt,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          acme: acmeUuid,
          globex: globexUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice works at Acme",
            valid_at: firstValidAt,
          },
          {
            source_entity_name: "Alice",
            target_entity_name: "Globex",
            name: "WORKS_AT",
            fact: "Alice works at Globex",
            valid_at: secondValidAt,
          },
        ],
      },
    );

    expect(decideYesNoSpy).toHaveBeenCalledTimes(1);
    expect(result.edgeUuids).toHaveLength(2);
    expect(result.invalidatedUuids).toEqual([result.edgeUuids[0]]);

    const firstEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(firstEdge?.valid_at).toBe(firstValidAt);
    expect(firstEdge?.invalid_at).toBe(secondValidAt);
    expect(firstEdge?.expired_at).toBe(NOW_ISO);

    const secondEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[1])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(secondEdge?.valid_at).toBe(secondValidAt);
    expect(secondEdge?.invalid_at).toBeNull();
    expect(secondEdge?.expired_at).toBeNull();
  });

  it("pre-closes an out-of-order same-batch cross-pair contradiction and ignores orthogonal cross-pair facts", async () => {
    const episodeUuid = "36000000-0000-0000-0000-000000000001";
    const aliceUuid = "e3600000-0000-0000-0000-000000000001";
    const acmeUuid = "e3600000-0000-0000-0000-000000000002";
    const globexUuid = "e3600000-0000-0000-0000-000000000003";
    const initechUuid = "e3600000-0000-0000-0000-000000000004";
    const firstValidAt = "2026-06-15T00:00:00.000Z";
    const secondValidAt = "2026-01-10T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Alice works at Globex; previously she worked at Acme. Alice advises Initech.",
      referenceTime: firstValidAt,
    });
    for (const [uuid, name] of [
      [aliceUuid, "Alice"],
      [acmeUuid, "Acme"],
      [globexUuid, "Globex"],
      [initechUuid, "Initech"],
    ] as const) {
      await seedEntityRow(testEnv.DB, vectorize, {
        tenantId: "tenant-a",
        groupId: "main",
        uuid,
        name,
      });
    }

    const sharedFactVector = makeBasisVector(33);
    const orthogonalFactVector = makeBasisVector(34);
    const { ai, decideYesNoSpy } = makeMockAi({
      embed: async (texts) =>
        texts.map((text) => (text.includes("Initech") ? orthogonalFactVector : sharedFactVector)),
      decideYesNo: async () => ({ answer: true, confidence: 0.95, yesProbability: 0.95 }),
    });

    const result = await resolveAndInvalidateEdgeBatch(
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
        referenceTime: firstValidAt,
        nowIso: NOW_ISO,
        nameToUuid: {
          alice: aliceUuid,
          acme: acmeUuid,
          globex: globexUuid,
          initech: initechUuid,
        },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Globex",
            name: "WORKS_AT",
            fact: "Alice works at Globex",
            valid_at: firstValidAt,
          },
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice works at Acme",
            valid_at: secondValidAt,
          },
          {
            source_entity_name: "Alice",
            target_entity_name: "Initech",
            name: "ADVISES",
            fact: "Alice advises Initech",
            valid_at: firstValidAt,
          },
        ],
      },
    );

    expect(decideYesNoSpy).toHaveBeenCalledTimes(1);
    expect(result.edgeUuids).toHaveLength(3);
    expect(result.invalidatedUuids).toEqual([]);
    expect(result.stats.preClosed).toBe(1);

    const firstEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(firstEdge?.valid_at).toBe(firstValidAt);
    expect(firstEdge?.invalid_at).toBeNull();
    expect(firstEdge?.expired_at).toBeNull();

    const secondEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[1])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(secondEdge?.valid_at).toBe(secondValidAt);
    expect(secondEdge?.invalid_at).toBe(firstValidAt);
    expect(secondEdge?.expired_at).toBe(NOW_ISO);

    const thirdEdge = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", result.edgeUuids[2])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(thirdEdge?.valid_at).toBe(firstValidAt);
    expect(thirdEdge?.invalid_at).toBeNull();
    expect(thirdEdge?.expired_at).toBeNull();
  });

  it("upserts Vectorize before committing D1 so transient Vectorize failure leaves D1 clean for retry", async () => {
    const episodeUuid = "80000000-0000-0000-0000-000000000001";
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Alice works at Acme",
    });

    const upsertSpy = vi
      .spyOn(mockIndex, "upsert")
      .mockRejectedValueOnce(new Error("Transient Vectorize failure"));

    const { ai } = makeMockAi({
      embed: async (texts) => texts.map((_, idx) => makeBasisVector(60 + idx)),
    });

    // Fail on fallback entity Vectorize upsert -> D1 must NOT have created fallback entities or edges
    await expect(
      resolveAndInvalidateEdgeBatch(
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
          referenceTime: NOW_ISO,
          nowIso: NOW_ISO,
          nameToUuid: {},
          facts: [
            {
              source_entity_name: "Alice",
              target_entity_name: "Acme",
              name: "WORKS_AT",
              fact: "Alice works at Acme",
            },
          ],
        },
      ),
    ).rejects.toThrow("Transient Vectorize failure");

    const entitiesAfterFirstAttempt = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM entities WHERE tenant_id = ?",
    )
      .bind("tenant-a")
      .first<{ cnt: number }>();
    expect(entitiesAfterFirstAttempt?.cnt).toBe(0);

    const edgesAfterFirstAttempt = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM edges WHERE tenant_id = ?",
    )
      .bind("tenant-a")
      .first<{ cnt: number }>();
    expect(edgesAfterFirstAttempt?.cnt).toBe(0);

    // Retry succeeds and persists both D1 rows and Vectorize records
    upsertSpy.mockRestore();
    const retryRes = await resolveAndInvalidateEdgeBatch(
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
        referenceTime: NOW_ISO,
        nowIso: NOW_ISO,
        nameToUuid: {},
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice works at Acme",
          },
        ],
      },
    );

    expect(retryRes.edgeUuids).toHaveLength(1);
    const edgeVectorId = await toVectorId("tenant-a", "f", retryRes.edgeUuids[0] ?? "");
    const storedEdgeVec = await mockIndex.getByIds([edgeVectorId]);
    expect(storedEdgeVec).toHaveLength(1);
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

  it("normalizes LLM timestamps, drops invalid valid_at/invalid_at strings, caps contradiction checks, and handles constructor/__proto__ names", async () => {
    const episodeUuid = "91000000-0000-0000-0000-000000000001";
    const aliceUuid = "e9100000-0000-0000-0000-000000000001";
    const acmeUuid = "e9100000-0000-0000-0000-000000000002";
    const refIso = "2026-05-10T00:00:00.000Z";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid,
      content: "Timestamp and prototype safety check",
      referenceTime: refIso,
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice",
    });
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: acmeUuid,
      name: "Acme",
    });

    const { ai } = makeMockAi({
      embed: async (texts) => texts.map((_, i) => makeBasisVector((i + 40) % 64)),
      decideYesNo: async () => ({ answer: false, confidence: 0.9, yesProbability: 0.1 }),
    });

    const tsRes = await resolveAndInvalidateEdgeBatch(
      { db: testEnv.DB, vectorize, embedding: ai.embedding, decision: ai.decision },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        referenceTime: refIso,
        nowIso: NOW_ISO,
        nameToUuid: { alice: aliceUuid, acme: acmeUuid },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice currently works at Acme",
            valid_at: "2026-03",
            invalid_at: "present",
          },
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "MENTORS",
            fact: "Alice mentors at Acme",
            valid_at: "2026-02-31",
            invalid_at: "null",
          },
          {
            source_entity_name: "constructor",
            target_entity_name: "__proto__",
            name: "RELATES_TO",
            fact: "constructor relates to __proto__",
          },
        ],
      },
    );

    expect(tsRes.edgeUuids).toHaveLength(3);
    const e1 = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = 'tenant-a' AND uuid = ?",
    )
      .bind(tsRes.edgeUuids[0])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(e1).toEqual({
      valid_at: "2026-03-01T00:00:00.000Z",
      invalid_at: null,
      expired_at: null,
    });

    const e2 = await testEnv.DB.prepare(
      "SELECT valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = 'tenant-a' AND uuid = ?",
    )
      .bind(tsRes.edgeUuids[1])
      .first<Pick<EdgeRecord, "valid_at" | "invalid_at" | "expired_at">>();
    expect(e2).toEqual({
      valid_at: refIso,
      invalid_at: null,
      expired_at: null,
    });

    expect(Object.hasOwn(tsRes.nameToUuid, "constructor")).toBe(true);
    expect(Object.hasOwn(tsRes.nameToUuid, "__proto__")).toBe(true);
    expect(typeof Object.getOwnPropertyDescriptor(tsRes.nameToUuid, "constructor")?.value).toBe(
      "string",
    );

    // Seed 20 active edges between Alice and Acme and assert contradiction checks cap at 15
    for (let i = 0; i < 20; i++) {
      await seedEdgeRow(testEnv.DB, vectorize, {
        tenantId: "tenant-a",
        groupId: "main",
        uuid: `f9100000-0000-0000-0000-${String(i).padStart(12, "0")}`,
        sourceUuid: aliceUuid,
        targetUuid: acmeUuid,
        name: "NOTE",
        fact: `Active fact ${i}`,
        episodeUuid,
        validAt: `2026-04-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
      });
    }

    const capAi = makeMockAi({
      embed: async () => [makeBasisVector(1)],
      decideYesNo: async () => ({ answer: false, confidence: 0.9, yesProbability: 0.1 }),
    });
    const capRes = await resolveAndInvalidateEdgeBatch(
      { db: testEnv.DB, vectorize, embedding: capAi.ai.embedding, decision: capAi.ai.decision },
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        referenceTime: refIso,
        nowIso: NOW_ISO,
        nameToUuid: { alice: aliceUuid, acme: acmeUuid },
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "EXTRA",
            fact: "Additional fact checked against capped pair candidates",
          },
        ],
      },
    );
    expect(capRes.stats.decisionCalls).toBe(15);
  });
});
