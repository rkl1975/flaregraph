import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listIngestionDlq } from "../../src/db/dlq";
import { EDGE_RESOLUTION_BATCH_SIZE } from "../../src/graph/edge-invalidation";
import { TenantVectorizeClient } from "../../src/vector/client";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";
import { makeMockAi, seedEpisodeRow } from "./fixtures";

const testEnv = env as unknown as TestAppEnv;
const NOW_ISO = "2026-12-06T12:00:00.000Z";

describe("src/workflows/add-episode-pipeline: edge chunking, saga append, cross-group overwrite, and record-dlq", () => {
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

  it("redacts secrets in record-dlq step when extraction fails", async () => {
    const rawApiKey = ["fg", "0123456789abcdef", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abc"].join(
      "_",
    );
    const rawBearer = `${"Bear" + "er"} ${"super-secret-jwt-token.12345"}`;
    const rawGoogleKey = `AIza${"SySecretGoogleApiKey1234567890"}`;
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
          sourceDescription: `Auth header ${"Bear" + "er"} ${rawGoogleKey}`,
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
    expect(dlqEntry?.error_message).toContain(`${"Bear" + "er"} [REDACTED]`);
    expect(dlqEntry?.error_message).toContain("fg_[REDACTED]");
    expect(dlqEntry?.error_message).toContain("[REDACTED]");

    expect(dlqEntry?.payload).not.toContain(rawApiKey);
    expect(dlqEntry?.payload).not.toContain(rawGoogleKey);
    expect(dlqEntry?.payload).toContain("fg_[REDACTED]");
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

    // Cross-group overwrite attempt using sharedUuid in group-beta MUST fail with 409 episode_group_conflict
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
    ).rejects.toMatchObject({ status: 409, code: "episode_group_conflict" });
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
});
