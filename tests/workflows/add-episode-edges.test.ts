import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionProvider } from "../../src/ai/decisions";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import { sha256Hex } from "../../src/auth/keys";
import { claimDlqEntryForReplay, listIngestionDlq, recordIngestionDlq } from "../../src/db/dlq";
import { type EdgeRecord, ensureTenantExists } from "../../src/db/tenants";
import {
  computeEdgeTextSha256,
  EDGE_RESOLUTION_BATCH_SIZE,
  resolveAndInvalidateEdgeBatch,
} from "../../src/graph/edge-invalidation";
import {
  computeEntityTextSha256,
  type EpisodeExtraction,
  normalizeEntityName,
} from "../../src/graph/entity-resolution";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient, toVectorId, VECTOR_DIMENSIONS } from "../../src/vector/client";
import { MockVectorize } from "../../src/vector/mock";
import { runAddEpisodePipeline, type WorkflowStepLike } from "../../src/workflows/add-episode";

const testEnv = env as unknown as AppEnv;
const NOW_ISO = "2026-12-06T12:00:00.000Z";

function makeBasisVector(
  primaryIndex: number,
  secondaryIndex?: number,
  secondaryWeight = 0,
): number[] {
  const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  vec[primaryIndex] = 1;
  if (secondaryIndex !== undefined) {
    vec[secondaryIndex] = secondaryWeight;
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

function createRecordingStep(): {
  step: WorkflowStepLike;
  stepNames: string[];
} {
  const stepNames: string[] = [];
  const step: WorkflowStepLike = {
    async do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T> {
      stepNames.push(name);
      return callback();
    },
  };
  return { step, stepNames };
}

function makeMockAi(overrides?: {
  extract?: (params: ExtractStructuredParams<unknown>) => Promise<EpisodeExtraction>;
  embed?: EmbeddingProvider["embed"];
  decideYesNo?: DecisionProvider["decideYesNo"];
}): {
  ai: AIProviderBundle;
  extractSpy: ReturnType<typeof vi.fn>;
  embedSpy: ReturnType<typeof vi.fn>;
  decideYesNoSpy: ReturnType<typeof vi.fn>;
} {
  const extractSpy = vi.fn(
    overrides?.extract ??
      (async () => ({
        entities: [],
        facts: [],
      })),
  );
  const embedSpy = vi.fn(
    overrides?.embed ??
      (async (texts: string[]) => texts.map((_, idx) => makeBasisVector(idx % VECTOR_DIMENSIONS))),
  );
  const decideYesNoSpy = vi.fn(
    overrides?.decideYesNo ??
      (async () => ({
        answer: false,
        confidence: 0.75,
        yesProbability: 0.25,
      })),
  );

  const ai: AIProviderBundle = {
    extraction: {
      providerName: "mock-extraction",
      model: "mock-extract-1",
      extractStructured: (async <T>(params: ExtractStructuredParams<T>): Promise<T> => {
        const raw = await extractSpy(params as ExtractStructuredParams<unknown>);
        return params.schema.parse(raw);
      }) as ExtractionProvider["extractStructured"],
      generateText: async () => "summary",
    },
    embedding: {
      providerName: "mock-embedding",
      model: "mock-embed-768",
      embed: embedSpy as unknown as EmbeddingProvider["embed"],
    },
    decision: {
      providerName: "mock-decision",
      model: "mock-decision-1",
      decideYesNo: decideYesNoSpy as unknown as DecisionProvider["decideYesNo"],
      decideChoice: async (params) => {
        const keys = Object.keys(params.options);
        const first = keys[0] as keyof typeof params.options;
        const probs = {} as Record<keyof typeof params.options, number>;
        for (const k of keys) {
          probs[k as keyof typeof params.options] = 1 / keys.length;
        }
        return { choice: first, confidence: 1 / keys.length, probabilities: probs };
      },
    },
  };

  return { ai, extractSpy, embedSpy, decideYesNoSpy };
}

async function seedEpisodeRow(
  db: D1Database,
  input: {
    tenantId: string;
    groupId: string;
    episodeUuid: string;
    content: string;
    referenceTime?: string;
  },
): Promise<void> {
  const contentSha256 = await sha256Hex(input.content);
  await db
    .prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description,
        content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
      ) VALUES (?, ?, ?, 'Seed Episode', 'message', NULL, ?, ?, ?, NULL, NULL, ?)
      ON CONFLICT(tenant_id, uuid) DO NOTHING`,
    )
    .bind(
      input.tenantId,
      input.episodeUuid,
      input.groupId,
      input.content,
      contentSha256,
      input.referenceTime ?? NOW_ISO,
      NOW_ISO,
    )
    .run();
}

async function seedEntityRow(
  db: D1Database,
  vectorize: TenantVectorizeClient,
  input: {
    tenantId: string;
    groupId: string;
    uuid: string;
    name: string;
    summary?: string;
    vector?: number[];
  },
): Promise<void> {
  const normalizedName = normalizeEntityName(input.name);
  const summary = input.summary ?? "";
  const textSha256 = await computeEntityTextSha256(input.name, summary);
  await db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '["Entity"]', ?, ?, NULL, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        summary = excluded.summary,
        text_sha256 = excluded.text_sha256,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      normalizedName,
      summary,
      textSha256,
      NOW_ISO,
      NOW_ISO,
    )
    .run();

  if (input.vector) {
    await vectorize.upsertRecords(input.tenantId, input.groupId, [
      { kind: "e", uuid: input.uuid, values: input.vector },
    ]);
  }
}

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

describe("M4 S4.2: Edge invalidation, saga append, and D1 DLQ", () => {
  let mockIndex: MockVectorize;
  let vectorize: TenantVectorizeClient;

  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    mockIndex = new MockVectorize({ indexedMetadataKeys: ["tenant_id", "group_id", "kind"] });
    vectorize = new TenantVectorizeClient(mockIndex);

    await testEnv.DB.prepare("DELETE FROM tenants").run();
    await ensureTenantExists(testEnv.DB, "tenant-a", "Tenant A");
    await ensureTenantExists(testEnv.DB, "tenant-b", "Tenant B");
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
      embed: async (texts) =>
        texts.map((_, idx) => makeBasisVector((50 + idx) % VECTOR_DIMENSIONS)),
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
    const rawApiKey = "gcf_0123456789abcdef_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abc";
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
    expect(dlqEntry?.error_message).toContain("gcf_[REDACTED]");
    expect(dlqEntry?.error_message).toContain("[REDACTED]");

    expect(dlqEntry?.payload).not.toContain(rawApiKey);
    expect(dlqEntry?.payload).not.toContain(rawGoogleKey);
    expect(dlqEntry?.payload).toContain("gcf_[REDACTED]");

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
