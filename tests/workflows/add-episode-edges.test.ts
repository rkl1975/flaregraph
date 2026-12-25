import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claimDlqEntryForReplay, listIngestionDlq, recordIngestionDlq } from "../../src/db/dlq";
import type { EdgeRecord } from "../../src/db/types";
import {
  EDGE_RESOLUTION_BATCH_SIZE,
  resolveAndInvalidateEdgeBatch,
} from "../../src/graph/edge-invalidation";
import { computeEdgeTextSha256 } from "../../src/graph/text";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { VECTOR_DIMENSIONS } from "../../src/vector/constants";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";
import { makeMockAi, seedEntityRow, seedEpisodeRow } from "./fixtures";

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

describe("src/workflows/add-episode + src/graph/edge-invalidation: edge invalidation, saga append, and D1 DLQ", () => {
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

  it("auto-resolves/creates missing fact entities (Audit #9) without FK failure and chunks > 10 facts in workflow", async () => {
    const episodeUuid = "40000000-0000-0000-0000-000000000001";
    const facts = Array.from({ length: 12 }, (_, idx) => ({
      source_entity_name: idx === 0 ? "Unresolved Source" : "Alice",
      target_entity_name: `Project ${idx + 1}`,
      name: "CONTRIBUTES_TO",
      fact: `Contributor works on Project ${idx + 1}`,
    }));

    const { ai } = makeMockAi({
      extract: async () => ({
        // Intentionally omit "Unresolved Source" and all "Project N" entities to trigger Audit #9 fallback
        entities: [{ name: "Alice", labels: ["Person"], summary: "Engineer" }],
        facts,
      }),
      embed: async (texts) => texts.map((_, idx) => makeBasisVector(50 + idx)),
    });

    const { step, stepNames } = createRecordingStep();
    const res = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "fk-group",
        episodeUuid,
        name: "FK Fallback Episode",
        source: "message",
        content: "Alice and Unresolved Source contributed to 12 projects.",
        referenceTime: NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(res.status).toBe("completed");
    expect(res.extractedFactsCount).toBe(12);
    expect(EDGE_RESOLUTION_BATCH_SIZE).toBe(10);
    expect(stepNames).toEqual([
      "persist-episode",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
      "resolve-and-invalidate-edges-batch-0",
      "resolve-and-invalidate-edges-batch-1",
    ]);

    const edgeCount = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM edges WHERE tenant_id = ? AND group_id = ?",
    )
      .bind("tenant-a", "fk-group")
      .first<{ cnt: number }>();
    expect(edgeCount?.cnt).toBe(12);

    const unresolvedRow = await testEnv.DB.prepare(
      "SELECT uuid, name FROM entities WHERE tenant_id = ? AND group_id = ? AND normalized_name = ?",
    )
      .bind("tenant-a", "fk-group", "unresolved source")
      .first<{ uuid: string; name: string }>();
    expect(unresolvedRow?.name).toBe("Unresolved Source");
    expect(res.entityNameToUuid["unresolved source"]).toBe(unresolvedRow?.uuid);

    // Provenance record exists for fallback entity too
    const mention = await testEnv.DB.prepare(
      "SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ? AND entity_uuid = ?",
    )
      .bind("tenant-a", episodeUuid, unresolvedRow?.uuid)
      .first<{ entity_uuid: string }>();
    expect(mention?.entity_uuid).toBe(unresolvedRow?.uuid);
  });

  it("idempotently appends episodes to sagas across retries without duplicating episode_uuids", async () => {
    const ep1 = "50000000-0000-0000-0000-000000000001";
    const ep2 = "50000000-0000-0000-0000-000000000002";

    const { ai } = makeMockAi({
      extract: async () => ({
        entities: [{ name: "Graphiti", labels: ["System"], summary: "Temporal KG" }],
        facts: [],
      }),
    });

    const run1 = createRecordingStep();
    await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "saga-group",
        episodeUuid: ep1,
        name: "Saga Ep 1",
        source: "message",
        content: "First episode in saga.",
        referenceTime: "2026-12-06T10:00:00.000Z",
        saga: "release-rollout",
        createdByKeyId: "bootstrap",
      },
      run1.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );
    expect(run1.stepNames).toContain("update-saga");

    // Retry same episodeUuid -> MUST NOT duplicate ep1 in episode_uuids
    const retryRun = createRecordingStep();
    await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "saga-group",
        episodeUuid: ep1,
        name: "Saga Ep 1",
        source: "message",
        content: "First episode in saga.",
        referenceTime: "2026-12-06T10:00:00.000Z",
        saga: "release-rollout",
        replay: true,
        createdByKeyId: "bootstrap",
      },
      retryRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    // Second distinct episode in same saga appends ep2
    const run2 = createRecordingStep();
    await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "saga-group",
        episodeUuid: ep2,
        name: "Saga Ep 2",
        source: "message",
        content: "Second episode in saga.",
        referenceTime: "2026-12-06T11:00:00.000Z",
        saga: "release-rollout",
        createdByKeyId: "bootstrap",
      },
      run2.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    const sagaRow = await testEnv.DB.prepare(
      "SELECT uuid, name, episode_uuids FROM sagas WHERE tenant_id = ? AND group_id = ? AND name = ?",
    )
      .bind("tenant-a", "saga-group", "release-rollout")
      .first<{ uuid: string; name: string; episode_uuids: string }>();

    expect(sagaRow?.name).toBe("release-rollout");
    expect(JSON.parse(sagaRow?.episode_uuids ?? "[]")).toEqual([ep1, ep2]);
  });

  it("redacts secrets in record-dlq and prevents concurrent double-replay in claimDlqEntryForReplay", async () => {
    const rawApiKey = "fg_0123456789abcdef_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abc";
    const rawBearer = "Bearer super-secret-jwt-token.12345";
    const rawGoogleKey = "AIzaSySecretGoogleApiKey1234567890";
    const episodeUuid = "60000000-0000-0000-0000-000000000001";

    const { ai } = makeMockAi({
      extract: async () => {
        throw new Error(
          `Upstream failure with ${rawBearer}, key=${rawApiKey}, x-goog-api-key=${rawGoogleKey}`,
        );
      },
    });

    const { step, stepNames } = createRecordingStep();
    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "dlq-group",
          episodeUuid,
          name: "DLQ Failure Episode",
          source: "message",
          sourceDescription: `Auth header Bearer ${rawGoogleKey}`,
          content: `Payload accidentally containing ${rawApiKey} and x-goog-api-key: ${rawGoogleKey}`,
          referenceTime: NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        step,
        testEnv,
        {
          db: testEnv.DB,
          vectorize,
          ai,
          workflowId: "wf-instance-001",
          now: () => NOW_ISO,
        },
      ),
    ).rejects.toThrow("Upstream failure");

    expect(stepNames).toEqual(["persist-episode", "extract-entities-and-facts", "record-dlq"]);

    const entries = await listIngestionDlq(testEnv.DB, "tenant-a", {
      groupIds: ["dlq-group"],
    });
    expect(entries).toHaveLength(1);
    const dlqEntry = entries[0];
    expect(dlqEntry?.workflow_id).toBe("wf-instance-001");
    expect(dlqEntry?.episode_uuid).toBe(episodeUuid);
    expect(dlqEntry?.step_name).toBe("extract-entities-and-facts");
    expect(dlqEntry?.replayed_at).toBeNull();

    // Verify all secrets are redacted from BOTH error_message AND payload
    expect(dlqEntry?.error_message).not.toContain(rawApiKey);
    expect(dlqEntry?.error_message).not.toContain(rawGoogleKey);
    expect(dlqEntry?.error_message).not.toContain("super-secret-jwt-token");
    expect(dlqEntry?.error_message).toContain("Bearer [REDACTED]");
    expect(dlqEntry?.error_message).toContain("fg_[REDACTED]");
    expect(dlqEntry?.error_message).toContain("[REDACTED]");

    expect(dlqEntry?.payload).not.toContain(rawApiKey);
    expect(dlqEntry?.payload).not.toContain(rawGoogleKey);
    expect(dlqEntry?.payload).toContain("fg_[REDACTED]");

    // Also test direct recordIngestionDlq object key redaction (`x-goog-api-key`, `authorization`)
    const directEntry = await recordIngestionDlq(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "dlq-group",
      workflowId: "wf-direct-002",
      stepName: "resolve-and-invalidate-edges-batch-0",
      error: new Error(`Failed auth: ${rawBearer}`),
      payload: {
        headers: {
          "x-goog-api-key": rawGoogleKey,
          authorization: rawBearer,
        },
        nested: {
          token: rawApiKey,
        },
      },
      nowMs: 1700000000100,
    });

    const parsedDirectPayload = JSON.parse(directEntry.payload) as {
      headers: Record<string, string>;
      nested: Record<string, string>;
    };
    expect(parsedDirectPayload.headers["x-goog-api-key"]).toBe("[REDACTED]");
    expect(parsedDirectPayload.headers.authorization).toBe("[REDACTED]");
    expect(parsedDirectPayload.nested.token).toBe("[REDACTED]");

    // Cross-tenant claim MUST fail (return null)
    const wrongTenantClaim = await claimDlqEntryForReplay(
      testEnv.DB,
      "tenant-b",
      dlqEntry?.id ?? "",
      1700000000200,
    );
    expect(wrongTenantClaim).toBeNull();

    // Concurrent replay claims: only ONE wins atomically
    const [claim1, claim2] = await Promise.all([
      claimDlqEntryForReplay(testEnv.DB, "tenant-a", dlqEntry?.id ?? "", 1700000000300),
      claimDlqEntryForReplay(testEnv.DB, "tenant-a", dlqEntry?.id ?? "", 1700000000400),
    ]);
    const winners = [claim1, claim2].filter((c) => c !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.replayed_at).not.toBeNull();

    // Subsequent claim after already replayed MUST return null
    const thirdClaim = await claimDlqEntryForReplay(
      testEnv.DB,
      "tenant-a",
      dlqEntry?.id ?? "",
      1700000000500,
    );
    expect(thirdClaim).toBeNull();

    // Replayed item is excluded by default from listIngestionDlq, included when includeReplayed=true
    const pendingAfterReplay = await listIngestionDlq(testEnv.DB, "tenant-a", {
      groupIds: ["dlq-group"],
    });
    expect(pendingAfterReplay.map((e) => e.id)).toEqual([directEntry.id]);

    const allAfterReplay = await listIngestionDlq(testEnv.DB, "tenant-a", {
      groupIds: ["dlq-group"],
      includeReplayed: true,
    });
    expect(allAfterReplay).toHaveLength(2);
  });

  it("blocks cross-group episode UUID overwrite and prioritizes own UUID in content_sha256 dedup", async () => {
    const sharedUuid = "70000000-0000-0000-0000-000000000001";
    const earlierDupUuid = "70000000-0000-0000-0000-000000000000";
    const sharedContent = "Idempotent replay content";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "group-alpha",
      episodeUuid: earlierDupUuid,
      content: sharedContent,
    });
    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "group-alpha",
      episodeUuid: sharedUuid,
      content: sharedContent,
    });

    const { ai, extractSpy } = makeMockAi({
      extract: async () => ({
        entities: [{ name: "ReplayEntity", labels: ["Concept"], summary: "Replayed" }],
        facts: [],
      }),
    });

    // Cross-group overwrite attempt using sharedUuid in group-beta MUST fail with 403 group_forbidden
    const crossGroupRun = createRecordingStep();
    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "group-beta",
          episodeUuid: sharedUuid,
          name: "Cross-group attempt",
          source: "message",
          content: "Malicious overwrite",
          referenceTime: NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        crossGroupRun.step,
        testEnv,
        { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
      ),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });
    expect(extractSpy).not.toHaveBeenCalled();

    const preserved = await testEnv.DB.prepare(
      "SELECT group_id, content FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", sharedUuid)
      .first<{ group_id: string; content: string }>();
    expect(preserved?.group_id).toBe("group-alpha");
    expect(preserved?.content).toBe(sharedContent);
    expect(await listIngestionDlq(testEnv.DB, "tenant-a")).toHaveLength(0);

    // Same-UUID replay with duplicate content_sha256 in same group prioritizes own UUID and proceeds
    const replayRun = createRecordingStep();
    const replayRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "group-alpha",
        episodeUuid: sharedUuid,
        name: "Own UUID Replay",
        source: "message",
        content: sharedContent,
        referenceTime: NOW_ISO,
        replay: true,
        createdByKeyId: "bootstrap",
      },
      replayRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(replayRes.status).toBe("completed");
    expect(replayRes.deduplicated).toBe(false);
    expect(replayRes.episodeUuid).toBe(sharedUuid);
    expect(extractSpy).toHaveBeenCalledTimes(1);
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
});
