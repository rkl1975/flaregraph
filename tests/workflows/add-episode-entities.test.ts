import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "../../src/auth/types";
import { revokeApiKey } from "../../src/db/api-keys";
import { listIngestionDlq } from "../../src/db/dlq";
import {
  ENTITY_RESOLUTION_BATCH_SIZE,
  resolveEntityBatch,
} from "../../src/graph/entity-resolution";
import { computeEntityTextSha256, normalizeEntityName } from "../../src/graph/text";
import type { AppEnv } from "../../src/types/env";
import type { AddEpisodeParams } from "../../src/types/workflows";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { AddEpisodeWorkflow } from "../../src/workflows/add-episode";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector, VECTOR_DIMENSIONS } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";
import { makeMockAi, seedEntityRow, seedEpisodeRow, WORKFLOW_TEST_NOW_ISO } from "./fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/workflows/add-episode + src/graph/entity-resolution: AddEpisodeWorkflow steps 1-3 & entity resolution", () => {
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      dupRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        replay: true,
        createdByKeyId: "bootstrap",
      },
      replayRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      otherGroupRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      noiseRun.step,
      { ...testEnv, ENABLE_NOISE_TRIAGE: "true" },
      { db: testEnv.DB, vectorize, ai: noiseAi, now: () => WORKFLOW_TEST_NOW_ISO },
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      lowConfRun.step,
      { ...testEnv, ENABLE_NOISE_TRIAGE: "true" },
      { db: testEnv.DB, vectorize, ai: lowConfAi, now: () => WORKFLOW_TEST_NOW_ISO },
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
          facts: [],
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      step,
      testEnv,
      {
        db: testEnv.DB,
        vectorize,
        ai,
        now: () => WORKFLOW_TEST_NOW_ISO,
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
    expect(res.extractedFactsCount).toBe(0);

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
        return texts.map(() => makeBasisVector(embedCounter++));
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        createdByKeyId: "bootstrap",
      },
      run1.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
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
        referenceTime: WORKFLOW_TEST_NOW_ISO,
        replay: true,
        createdByKeyId: "bootstrap",
      },
      run2.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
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

  it("executes real pipeline steps for edge resolution, saga update, and DLQ persistence on failure", async () => {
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

    const params: AddEpisodeParams = {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: "88888888-8888-8888-8888-888888888888",
      name: "Saga Episode",
      source: "message",
      content: "Alice works at Acme",
      referenceTime: WORKFLOW_TEST_NOW_ISO,
      saga: "onboarding-saga",
      createdByKeyId: "bootstrap",
    };

    const { step, stepNames } = createRecordingStep();
    const res = await runAddEpisodePipeline(params, step, testEnv, {
      db: testEnv.DB,
      vectorize,
      ai,
      now: () => WORKFLOW_TEST_NOW_ISO,
    });

    expect(res.status).toBe("completed");
    expect(stepNames).toEqual([
      "persist-episode",
      "extract-entities-and-facts",
      "resolve-entities-batch-0",
      "resolve-and-invalidate-edges-batch-0",
      "update-saga",
    ]);

    const edges = await testEnv.DB.prepare(
      "SELECT name, fact FROM edges WHERE tenant_id = ? AND group_id = ?",
    )
      .bind("tenant-a", "main")
      .all<{ name: string; fact: string }>();
    expect(edges.results).toEqual([{ name: "WORKS_AT", fact: "Alice works at Acme" }]);

    const saga = await testEnv.DB.prepare(
      "SELECT name, episode_uuids FROM sagas WHERE tenant_id = ? AND group_id = ? AND name = ?",
    )
      .bind("tenant-a", "main", "onboarding-saga")
      .first<{ name: string; episode_uuids: string }>();
    expect(saga).not.toBeNull();
    expect(JSON.parse(saga?.episode_uuids ?? "[]")).toEqual([params.episodeUuid]);
    expect(await listIngestionDlq(testEnv.DB, "tenant-a")).toHaveLength(0);

    // Failing step persists a DLQ entry via the record-dlq step with the failing stepName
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
          now: () => WORKFLOW_TEST_NOW_ISO,
        },
      ),
    ).rejects.toThrow("LLM extraction timeout");

    expect(failRun.stepNames).toContain("record-dlq");
    const dlqEntries = await listIngestionDlq(testEnv.DB, "tenant-a");
    expect(dlqEntries).toHaveLength(1);
    expect(dlqEntries[0]?.step_name).toBe("extract-entities-and-facts");
  });

  it("rejects same-UUID different-content writes with 409 episode_conflict without DLQ pollution and preserves metadata on idempotent retry", async () => {
    const epUuid = "aaaa0000-0000-4000-8000-000000000001";
    const originalContent = "Original immutable episode content.";

    await seedEpisodeRow(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: epUuid,
      name: "Original Title",
      content: originalContent,
      referenceTime: "2026-01-01T00:00:00.000Z",
    });

    const { ai, extractSpy } = makeMockAi({
      extract: async () => ({
        entities: [{ name: "Alice", labels: ["Person"], summary: "Engineer" }],
        facts: [],
      }),
    });

    // 1. Same UUID + different content fails with 409 episode_conflict and writes no DLQ row
    const conflictRun = createRecordingStep();
    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "main",
          episodeUuid: epUuid,
          name: "Tampered Title",
          source: "message",
          content: "Mutated content attempting overwrite",
          referenceTime: WORKFLOW_TEST_NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        conflictRun.step,
        testEnv,
        {
          db: testEnv.DB,
          vectorize,
          ai,
          now: () => WORKFLOW_TEST_NOW_ISO,
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "episode_conflict" });

    expect(extractSpy).not.toHaveBeenCalled();
    expect(conflictRun.stepNames).not.toContain("record-dlq");
    expect(await listIngestionDlq(testEnv.DB, "tenant-a")).toHaveLength(0);

    // 2. Same UUID + identical content succeeds idempotently WITHOUT overwriting original metadata
    const retryRun = createRecordingStep();
    const retryRes = await runAddEpisodePipeline(
      {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: epUuid,
        name: "Changed Retry Title",
        source: "message",
        content: originalContent,
        referenceTime: "2026-12-31T00:00:00.000Z",
        createdByKeyId: "bootstrap",
      },
      retryRun.step,
      testEnv,
      { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
    );

    expect(retryRes.status).toBe("completed");
    expect(retryRes.deduplicated).toBe(false);
    const preserved = await testEnv.DB.prepare(
      "SELECT name, content, reference_time FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", epUuid)
      .first<{ name: string; content: string; reference_time: string }>();
    expect(preserved).toEqual({
      name: "Original Title",
      content: originalContent,
      reference_time: "2026-01-01T00:00:00.000Z",
    });
  });

  it("handles TOCTOU concurrent insert race on ON CONFLICT DO NOTHING with 409/403", async () => {
    const { ai } = makeMockAi();

    const makeRacyDb = (onInsertRace: () => Promise<void>): D1Database =>
      new Proxy(testEnv.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (query: string) => {
              const stmt = target.prepare(query);
              if (query.includes("INSERT INTO episodes")) {
                return new Proxy(stmt, {
                  get(sTarget, sProp, sReceiver) {
                    if (sProp === "bind") {
                      return (...args: unknown[]) => {
                        const bound = sTarget.bind(...args);
                        return new Proxy(bound, {
                          get(bTarget, bProp, bReceiver) {
                            if (bProp === "run") {
                              return async () => {
                                await onInsertRace();
                                return bTarget.run();
                              };
                            }
                            const val = Reflect.get(bTarget, bProp, bReceiver);
                            return typeof val === "function" ? val.bind(bTarget) : val;
                          },
                        });
                      };
                    }
                    const val = Reflect.get(sTarget, sProp, sReceiver);
                    return typeof val === "function" ? val.bind(sTarget) : val;
                  },
                });
              }
              return stmt;
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

    // Case 1: Concurrent insert of same UUID with different content in same group -> 409 episode_conflict
    const raceUuid1 = "bbbb0000-0000-4000-8000-000000000001";
    const racyDb1 = makeRacyDb(async () => {
      await seedEpisodeRow(testEnv.DB, {
        tenantId: "tenant-a",
        groupId: "main",
        episodeUuid: raceUuid1,
        content: "Winner concurrent content",
      });
    });

    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "main",
          episodeUuid: raceUuid1,
          name: "Loser Episode",
          source: "message",
          content: "Loser conflicting content",
          referenceTime: WORKFLOW_TEST_NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        createRecordingStep().step,
        testEnv,
        { db: racyDb1, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
      ),
    ).rejects.toMatchObject({ status: 409, code: "episode_conflict" });

    // Case 2: Concurrent insert of same UUID in a different group -> 403 group_forbidden
    const raceUuid2 = "bbbb0000-0000-4000-8000-000000000002";
    const racyDb2 = makeRacyDb(async () => {
      await seedEpisodeRow(testEnv.DB, {
        tenantId: "tenant-a",
        groupId: "secret-group",
        episodeUuid: raceUuid2,
        content: "Secret concurrent content",
      });
    });

    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "main",
          episodeUuid: raceUuid2,
          name: "Cross-group Loser",
          source: "message",
          content: "Secret concurrent content",
          referenceTime: WORKFLOW_TEST_NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        createRecordingStep().step,
        testEnv,
        { db: racyDb2, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
      ),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });

    // Case 3: Concurrent insert + delete race (meta.changes === 0 and reread returns null) -> 409 episode_conflict
    const raceUuid3 = "bbbb0000-0000-4000-8000-000000000003";
    const racyDb3 = new Proxy(testEnv.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (query: string) => {
            const stmt = target.prepare(query);
            if (query.includes("INSERT INTO episodes")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === "run") {
                            return async () => ({
                              success: true,
                              meta: { changes: 0 },
                              results: [],
                            });
                          }
                          const val = Reflect.get(bTarget, bProp, bReceiver);
                          return typeof val === "function" ? val.bind(bTarget) : val;
                        },
                      });
                    };
                  }
                  const val = Reflect.get(sTarget, sProp, sReceiver);
                  return typeof val === "function" ? val.bind(sTarget) : val;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    await expect(
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "main",
          episodeUuid: raceUuid3,
          name: "Deleted Mid-Race",
          source: "message",
          content: "Concurrent delete race content",
          referenceTime: WORKFLOW_TEST_NOW_ISO,
          createdByKeyId: "bootstrap",
        },
        createRecordingStep().step,
        testEnv,
        { db: racyDb3, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
      ),
    ).rejects.toMatchObject({ status: 409, code: "episode_conflict" });

    expect(await listIngestionDlq(testEnv.DB, "tenant-a")).toHaveLength(0);
  });

  it("revalidates key revocation, expiry, scope, group access, missing keyId, and admin replay authorization before persist-episode", async () => {
    const nowMs = Date.parse(WORKFLOW_TEST_NOW_ISO);
    const { ai } = makeMockAi({
      extract: async () => ({ entities: [], facts: [] }),
    });

    const validKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["read", "write"],
      allowedGroupIds: ["main"],
    });
    const revokedKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["write"],
      allowedGroupIds: null,
    });
    await revokeApiKey(testEnv.DB, "tenant-a", revokedKey.keyId, nowMs - 1000);

    const expiredKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["write"],
      allowedGroupIds: null,
      expiresAt: nowMs - 1,
    });
    const readOnlyKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["read"],
      allowedGroupIds: null,
    });
    const narrowedKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["write"],
      allowedGroupIds: ["allowed-only"],
    });
    const adminReplayKey = await mintTestKey(testEnv, {
      tenantId: "tenant-a",
      scopes: ["admin"],
      allowedGroupIds: null,
    });

    const runWith = (overrides: Partial<AddEpisodeParams>) =>
      runAddEpisodePipeline(
        {
          tenantId: "tenant-a",
          groupId: "main",
          episodeUuid: crypto.randomUUID(),
          name: "Authz Test",
          source: "text",
          content: `Unique content ${crypto.randomUUID()}`,
          referenceTime: WORKFLOW_TEST_NOW_ISO,
          ...overrides,
        },
        createRecordingStep().step,
        testEnv,
        { db: testEnv.DB, vectorize, ai, now: () => WORKFLOW_TEST_NOW_ISO },
      );

    // Allowed: valid key
    const okValid = await runWith({ createdByKeyId: validKey.keyId });
    expect(okValid.status).toBe("completed");

    // Allowed: bootstrap principal
    const okBootstrap = await runWith({ createdByKeyId: "bootstrap" });
    expect(okBootstrap.status).toBe("completed");

    // Denied: missing / blank keyId
    await expect(runWith({ createdByKeyId: undefined })).rejects.toMatchObject({
      status: 403,
      code: "key_authorization_missing",
    });
    await expect(runWith({ createdByKeyId: "   " })).rejects.toMatchObject({
      status: 403,
      code: "key_authorization_missing",
    });

    // Denied: revoked key
    await expect(runWith({ createdByKeyId: revokedKey.keyId })).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });

    // Denied: expired key
    await expect(runWith({ createdByKeyId: expiredKey.keyId })).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });

    // Denied: read-only key lacking write/admin
    await expect(runWith({ createdByKeyId: readOnlyKey.keyId })).rejects.toMatchObject({
      status: 403,
      code: "insufficient_scope",
    });

    // Denied: narrowed allowed_group_ids excluding target group
    await expect(runWith({ createdByKeyId: narrowedKey.keyId })).rejects.toMatchObject({
      status: 403,
      code: "group_forbidden",
    });

    // Allowed: admin DLQ replay via authorizedByKeyId after original createdByKeyId was revoked
    const replayEpUuid = "cccc0000-0000-4000-8000-000000000001";
    const okReplay = await runWith({
      episodeUuid: replayEpUuid,
      createdByKeyId: revokedKey.keyId,
      authorizedByKeyId: adminReplayKey.keyId,
      replay: true,
    });
    expect(okReplay.status).toBe("completed");

    // Verify original createdByKeyId provenance is preserved in D1
    const replayRow = await testEnv.DB.prepare(
      "SELECT created_by_key_id FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-a", replayEpUuid)
      .first<{ created_by_key_id: string | null }>();
    expect(replayRow?.created_by_key_id).toBe(revokedKey.keyId);

    // Terminal auth rejections MUST NOT pollute ingestion_dlq
    expect(await listIngestionDlq(testEnv.DB, "tenant-a")).toHaveLength(0);
  });

  it("fails closed with AuthError(503, server_misconfigured) when DB or VECTORIZE is missing even with TEST_MIGRATIONS", async () => {
    const { step } = createRecordingStep();
    const payload: AddEpisodeParams = {
      tenantId: "tenant-a",
      groupId: "main",
      episodeUuid: "dddd0000-0000-4000-8000-000000000001",
      name: "Missing binding test",
      source: "text",
      content: "Should fail closed.",
      referenceTime: WORKFLOW_TEST_NOW_ISO,
    };
    const event = {
      payload,
      timestamp: new Date(WORKFLOW_TEST_NOW_ISO),
      instanceId: "add-ep-missing-binding",
      workflowName: "add-episode-workflow",
    };

    expect(testEnv.TEST_MIGRATIONS).toBeDefined();

    const missingDbWorkflow = Object.assign(
      Object.create(AddEpisodeWorkflow.prototype) as AddEpisodeWorkflow,
      {
        env: {
          ...testEnv,
          DB: undefined as unknown as D1Database,
          VECTORIZE: new MockVectorize(),
        } as unknown as AppEnv,
      },
    );
    await expect(
      missingDbWorkflow.run(event, step as unknown as import("cloudflare:workers").WorkflowStep),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 503 &&
        error.code === "server_misconfigured" &&
        error.message === "DB binding is not configured",
    );

    const missingVecWorkflow = Object.assign(
      Object.create(AddEpisodeWorkflow.prototype) as AddEpisodeWorkflow,
      {
        env: {
          ...testEnv,
          VECTORIZE: undefined as unknown as VectorizeIndex,
        } as unknown as AppEnv,
      },
    );
    await expect(
      missingVecWorkflow.run(event, step as unknown as import("cloudflare:workers").WorkflowStep),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AuthError &&
        error.status === 503 &&
        error.code === "server_misconfigured" &&
        error.message === "VECTORIZE binding is not configured",
    );
  });
});
