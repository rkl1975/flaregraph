import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionProvider } from "../../src/ai/decisions";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import { sha256Hex } from "../../src/auth/keys";
import { ensureTenantExists } from "../../src/db/tenants";
import {
  computeEntityTextSha256,
  ENTITY_RESOLUTION_BATCH_SIZE,
  type EpisodeExtraction,
  normalizeEntityName,
  resolveEntityBatch,
} from "../../src/graph/entity-resolution";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient, toVectorId, VECTOR_DIMENSIONS } from "../../src/vector/client";
import { MockVectorize } from "../../src/vector/mock";
import {
  type AddEpisodeHooks,
  type AddEpisodeParams,
  runAddEpisodePipeline,
  type WorkflowStepLike,
} from "../../src/workflows/add-episode";

const testEnv = env as unknown as AppEnv;
const NOW_ISO = "2026-12-06T10:00:00.000Z";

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
      (async (texts: string[]) => texts.map((_, idx) => makeBasisVector(idx % 768))),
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
    name?: string;
    content: string;
  },
): Promise<void> {
  const contentSha256 = await sha256Hex(input.content);
  await db
    .prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description,
        content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
      ) VALUES (?, ?, ?, ?, 'message', NULL, ?, ?, ?, NULL, NULL, ?)
      ON CONFLICT(tenant_id, uuid) DO NOTHING`,
    )
    .bind(
      input.tenantId,
      input.episodeUuid,
      input.groupId,
      input.name ?? "Seed Episode",
      input.content,
      contentSha256,
      NOW_ISO,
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
    summary: string;
    labels?: string[];
    vector?: number[];
  },
): Promise<void> {
  const normalizedName = normalizeEntityName(input.name);
  const textSha256 = await computeEntityTextSha256(input.name, input.summary);
  const labels = JSON.stringify(input.labels ?? ["Entity"]);

  await db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        summary = excluded.summary,
        labels = excluded.labels,
        text_sha256 = excluded.text_sha256,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      normalizedName,
      labels,
      input.summary,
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

describe("M4 S4.1: AddEpisodeWorkflow steps 1-3 & entity resolution", () => {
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

  it("normalizes entity names and computes deterministic text SHA-256", async () => {
    expect(normalizeEntityName("  Alice   Marie\t\nSmith  ")).toBe("alice marie smith");
    expect(normalizeEntityName("Graphiti-CF")).toBe("graphiti-cf");

    const hashA = await computeEntityTextSha256("Alice", "Staff engineer");
    const hashB = await computeEntityTextSha256("Alice", "Staff engineer");
    const hashC = await computeEntityTextSha256("Alice", "Principal engineer");

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("deduplicates matching content_sha256 for a different episodeUuid with 0 AI calls, while allowing same episodeUuid retry/replay", async () => {
    const content = "Alice joined Acme Corp on 2026-01-15.";
    const originalUuid = "11111111-1111-1111-1111-111111111111";
    const duplicateUuid = "22222222-2222-2222-2222-222222222222";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "group-1",
      episodeUuid: originalUuid,
      content,
    });

    const { ai, extractSpy, embedSpy, decideYesNoSpy } = makeMockAi({
      extract: async () => ({
        entities: [{ name: "Alice", labels: ["Person"], summary: "Engineer at Acme Corp" }],
        facts: [],
      }),
    });

    // 1. Different episodeUuid with same content in same (tenant_id, group_id) short-circuits
    const dupRun = createRecordingStep();
    const dupRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "group-1",
        episodeUuid: duplicateUuid,
        name: "Duplicate Episode",
        source: "message",
        content,
        referenceTime: NOW_ISO,
      },
      dupRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(dupRes).toEqual({
      status: "deduplicated",
      deduplicated: true,
      noiseFiltered: false,
      episodeUuid: originalUuid,
      entityNameToUuid: {},
      extractedFactsCount: 0,
    });
    expect(dupRun.stepNames).toEqual(["persist-episode"]);
    expect(extractSpy).not.toHaveBeenCalled();
    expect(embedSpy).not.toHaveBeenCalled();
    expect(decideYesNoSpy).not.toHaveBeenCalled();

    const dupRow = await testEnv.DB.prepare(
      "SELECT uuid FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", duplicateUuid)
      .first<{ uuid: string }>();
    expect(dupRow).toBeNull();

    // 2. Same episodeUuid (retry / DLQ replay) MUST proceed even though content_sha256 exists
    const replayRun = createRecordingStep();
    const replayRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "group-1",
        episodeUuid: originalUuid,
        name: "Original Episode Replay",
        source: "message",
        content,
        referenceTime: NOW_ISO,
        replay: true,
      },
      replayRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(replayRes.status).toBe("completed");
    expect(replayRes.deduplicated).toBe(false);
    expect(replayRes.episodeUuid).toBe(originalUuid);
    expect(Object.keys(replayRes.entityNameToUuid)).toEqual(["alice"]);
    expect(replayRun.stepNames).toEqual([
      "persist-episode",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
    ]);
    expect(extractSpy).toHaveBeenCalledTimes(1);

    // 3. Same content in a different group_id is NOT deduplicated
    const otherGroupRun = createRecordingStep();
    const otherGroupRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "group-2",
        episodeUuid: duplicateUuid,
        name: "Other Group Episode",
        source: "message",
        content,
        referenceTime: NOW_ISO,
      },
      otherGroupRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(otherGroupRes.status).toBe("completed");
    expect(otherGroupRes.deduplicated).toBe(false);
    expect(extractSpy).toHaveBeenCalledTimes(2);
  });

  it("supports optional noise triage when ENABLE_NOISE_TRIAGE is true", async () => {
    const {
      ai: noiseAi,
      extractSpy: noiseExtractSpy,
      decideYesNoSpy: noiseDecideSpy,
    } = makeMockAi({
      decideYesNo: async () => ({
        answer: true,
        confidence: 0.92,
        yesProbability: 0.92,
      }),
    });

    const noiseRun = createRecordingStep();
    const noiseRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: "33333333-3333-3333-3333-333333333333",
        name: "Chit chat",
        source: "message",
        content: "hey ok sounds good thanks!",
        referenceTime: NOW_ISO,
      },
      noiseRun.step,
      { ...testEnv, ENABLE_NOISE_TRIAGE: "true" },
      { db: testEnv.DB, vectorize, ai: noiseAi, now: () => NOW_ISO },
    );

    expect(noiseRes).toEqual({
      status: "noise_filtered",
      deduplicated: false,
      noiseFiltered: true,
      episodeUuid: "33333333-3333-3333-3333-333333333333",
      entityNameToUuid: {},
      extractedFactsCount: 0,
    });
    expect(noiseRun.stepNames).toEqual(["persist-episode", "triage-noise"]);
    expect(noiseDecideSpy).toHaveBeenCalledTimes(1);
    expect(noiseExtractSpy).not.toHaveBeenCalled();

    // Below 0.85 confidence proceeds to extraction
    const { ai: lowConfAi, extractSpy: lowConfExtractSpy } = makeMockAi({
      decideYesNo: async () => ({
        answer: true,
        confidence: 0.72,
        yesProbability: 0.72,
      }),
      extract: async () => ({
        entities: [{ name: "Cloudflare Workers", labels: ["Platform"], summary: "Edge runtime" }],
        facts: [],
      }),
    });

    const lowConfRun = createRecordingStep();
    const lowConfRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: "44444444-4444-4444-4444-444444444444",
        name: "Technical note",
        source: "message",
        content: "Deployed on Cloudflare Workers",
        referenceTime: NOW_ISO,
      },
      lowConfRun.step,
      { ...testEnv, ENABLE_NOISE_TRIAGE: "true" },
      { db: testEnv.DB, vectorize, ai: lowConfAi, now: () => NOW_ISO },
    );

    expect(lowConfRes.status).toBe("completed");
    expect(lowConfRes.noiseFiltered).toBe(false);
    expect(lowConfRun.stepNames).toEqual([
      "persist-episode",
      "triage-noise",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
    ]);
    expect(lowConfExtractSpy).toHaveBeenCalledTimes(1);
  });

  it("executes single-pass extraction and resolves exact D1 matches with 0 embedding/decision calls", async () => {
    const aliceUuid = "aaaa1111-1111-1111-1111-111111111111";
    await seedEntityRow(testEnv.DB, vectorize, {
      tenantId: "tenant-a",
      groupId: "main",
      uuid: aliceUuid,
      name: "Alice Smith",
      summary: "Staff engineer",
      labels: ["Person"],
      vector: makeBasisVector(0),
    });

    const { ai, extractSpy, embedSpy, decideYesNoSpy } = makeMockAi({
      extract: async (params) => {
        expect(params.schemaName).toBe("EpisodeExtraction");
        return {
          entities: [{ name: "  ALICE   SMITH ", labels: ["Person"], summary: "Staff engineer" }],
          facts: [
            {
              source_entity_name: "Alice Smith",
              target_entity_name: "Graphiti",
              name: "WORKS_ON",
              fact: "Alice Smith works on Graphiti",
            },
          ],
        };
      },
    });

    const episodeUuid = "55555555-5555-5555-5555-555555555555";
    const { step, stepNames } = createRecordingStep();
    const res = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid,
        name: "Team Sync",
        source: "message",
        content: "Alice Smith shared Graphiti updates.",
        referenceTime: NOW_ISO,
      },
      step,
      testEnv,
      {
        db: testEnv.DB,
        vectorize,
        ai,
        now: () => NOW_ISO,
        hooks: { resolveAndInvalidateEdges: async () => {} },
      },
    );

    expect(stepNames).toEqual([
      "persist-episode",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
    ]);
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy).not.toHaveBeenCalled();
    expect(decideYesNoSpy).not.toHaveBeenCalled();
    expect(res.entityNameToUuid).toEqual({ "alice smith": aliceUuid });
    expect(res.extractedFactsCount).toBe(1);

    const mention = await testEnv.DB.prepare(
      "SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?",
    )
      .bind("tenant-a", episodeUuid)
      .all<{ entity_uuid: string }>();
    expect(mention.results?.map((r) => r.entity_uuid)).toEqual([aliceUuid]);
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
        nowIso: NOW_ISO,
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
      embeddingsComputed: 5,
    });
    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect(decideYesNoSpy).toHaveBeenCalledTimes(2);
    expect(result.nameToUuid["cf workers"]).toBe(autoMergeTargetUuid);
    expect(result.nameToUuid["acme corp"]).toBe(bandTargetUuid);
    expect(result.nameToUuid["acme hardware"]).not.toBe(bandTargetUuid);
    expect(result.nameToUuid["rust lang"]).not.toBe(lowScoreTargetUuid);
    expect(result.nameToUuid["isolated entity"]).not.toBe("eb000001-0000-0000-0000-000000000001");

    // CF Workers had unchanged summary ("Serverless edge compute"), so its vector MUST NOT be re-upserted;
    // only Acme Corp (summary changed) + 3 new entities = 4 vectors upserted!
    const upsertedIds = upsertSpy.mock.calls.flatMap((call) => call[0].map((v) => v.id));
    const cfWorkersVectorId = await toVectorId("tenant-a", "e", autoMergeTargetUuid);
    const acmeCorpVectorId = await toVectorId("tenant-a", "e", bandTargetUuid);
    expect(upsertedIds).not.toContain(cfWorkersVectorId);
    expect(upsertedIds).toContain(acmeCorpVectorId);
    expect(upsertedIds).toHaveLength(4);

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
        nowIso: NOW_ISO,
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

  it("chunks 25 extracted entities into <= 10-entity resolution steps and is idempotent on retry", async () => {
    const entities = Array.from({ length: 25 }, (_, i) => ({
      name: `Entity ${i + 1}`,
      labels: ["Concept"],
      summary: `Summary for entity ${i + 1}`,
    }));

    let embedCounter = 0;
    const { ai, extractSpy, embedSpy } = makeMockAi({
      extract: async () => ({
        entities,
        facts: [],
      }),
      embed: async (texts) => {
        expect(texts.length).toBeLessThanOrEqual(ENTITY_RESOLUTION_BATCH_SIZE);
        return texts.map(() => makeBasisVector(embedCounter++ % VECTOR_DIMENSIONS));
      },
    });

    const episodeUuid = "77777777-7777-7777-7777-777777777777";
    const run1 = createRecordingStep();
    const res1 = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "batch-group",
        episodeUuid,
        name: "Large Batch Episode",
        source: "document",
        content: "A document mentioning 25 entities.",
        referenceTime: NOW_ISO,
      },
      run1.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(res1.status).toBe("completed");
    expect(run1.stepNames).toEqual([
      "persist-episode",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
      "resolve-entities-batch-1",
      "resolve-entities-batch-2",
    ]);
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(embedSpy).toHaveBeenCalledTimes(3);
    expect(embedSpy.mock.calls.map((c) => c[0].length)).toEqual([10, 10, 5]);
    expect(Object.keys(res1.entityNameToUuid)).toHaveLength(25);

    const entityCount = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM entities WHERE tenant_id = ? AND group_id = ?",
    )
      .bind("tenant-a", "batch-group")
      .first<{ cnt: number }>();
    expect(entityCount?.cnt).toBe(25);

    const mentionCount = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?",
    )
      .bind("tenant-a", episodeUuid)
      .first<{ cnt: number }>();
    expect(mentionCount?.cnt).toBe(25);

    // Retry the same episodeUuid: all 25 entities now match in D1 with 0 embedding calls!
    embedSpy.mockClear();
    const run2 = createRecordingStep();
    const res2 = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "batch-group",
        episodeUuid,
        name: "Large Batch Episode",
        source: "document",
        content: "A document mentioning 25 entities.",
        referenceTime: NOW_ISO,
        replay: true,
      },
      run2.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => NOW_ISO },
    );

    expect(res2.entityNameToUuid).toEqual(res1.entityNameToUuid);
    expect(embedSpy).not.toHaveBeenCalled();

    const mentionCountAfterRetry = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?",
    )
      .bind("tenant-a", episodeUuid)
      .first<{ cnt: number }>();
    expect(mentionCountAfterRetry?.cnt).toBe(25);
  });

  it("invokes typed S4.2 hooks for edge invalidation, saga update, and DLQ on failure", async () => {
    const { ai } = makeMockAi({
      extract: async () => ({
        entities: [
          { name: "Alice", labels: ["Person"], summary: "Engineer" },
          { name: "Acme", labels: ["Org"], summary: "Company" },
        ],
        facts: [
          {
            source_entity_name: "Alice",
            target_entity_name: "Acme",
            name: "WORKS_AT",
            fact: "Alice works at Acme",
          },
        ],
      }),
    });

    const resolveEdgesSpy = vi.fn<NonNullable<AddEpisodeHooks["resolveAndInvalidateEdges"]>>(
      async () => {},
    );
    const updateSagaSpy = vi.fn<NonNullable<AddEpisodeHooks["updateSaga"]>>(async () => {});
    const recordDlqSpy = vi.fn<NonNullable<AddEpisodeHooks["recordDlq"]>>(async () => {});

    const params: AddEpisodeParams = {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: "88888888-8888-8888-8888-888888888888",
      name: "Saga Episode",
      source: "message",
      content: "Alice works at Acme",
      referenceTime: NOW_ISO,
      saga: "onboarding-saga",
    };

    const { step } = createRecordingStep();
    const res = await runAddEpisodePipeline(params, step, testEnv, {
      db: testEnv.DB,
      vectorize,
      ai,
      now: () => NOW_ISO,
      hooks: {
        resolveAndInvalidateEdges: resolveEdgesSpy,
        updateSaga: updateSagaSpy,
        recordDlq: recordDlqSpy,
      },
    });

    expect(res.status).toBe("completed");
    expect(resolveEdgesSpy).toHaveBeenCalledTimes(1);
    expect(resolveEdgesSpy.mock.calls[0]?.[0].facts).toHaveLength(1);
    expect(Object.keys(resolveEdgesSpy.mock.calls[0]?.[0].entityNameToUuid ?? {})).toEqual([
      "alice",
      "acme",
    ]);
    expect(updateSagaSpy).toHaveBeenCalledTimes(1);
    expect(recordDlqSpy).not.toHaveBeenCalled();

    // Failing step triggers recordDlq hook with the failing stepName
    const failingAi = makeMockAi({
      extract: async () => {
        throw new Error("LLM extraction timeout");
      },
    });
    const failRun = createRecordingStep();
    await expect(
      runAddEpisodePipeline(
        {
          ...params,
          episodeUuid: "99999999-9999-9999-9999-999999999999",
          content: "Failing episode content",
        },
        failRun.step,
        testEnv,
        {
          db: testEnv.DB,
          vectorize,
          ai: failingAi.ai,
          now: () => NOW_ISO,
          hooks: { recordDlq: recordDlqSpy },
        },
      ),
    ).rejects.toThrow("LLM extraction timeout");

    expect(recordDlqSpy).toHaveBeenCalledTimes(1);
    expect(recordDlqSpy.mock.calls[0]?.[0].stepName).toBe("extract-entities-and-facts");
  });
});
