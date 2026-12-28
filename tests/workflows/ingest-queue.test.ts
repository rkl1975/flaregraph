import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { revokeApiKey } from "../../src/db/api-keys";
import { sha256Hex } from "../../src/lib/crypto";
import { addMemoryService } from "../../src/services/episodes";
import { resolveServiceDeps } from "../../src/services/runtime";
import type { AppEnv } from "../../src/types/env";
import type { AddEpisodeParams } from "../../src/types/workflows";
import {
  CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES,
  deriveIngestWorkflowId,
  handleIngestDlqBatch,
  handleIngestQueueBatch,
  QUEUE_MESSAGE_METADATA_RESERVE_BYTES,
  serializedQueueMessageBytes,
} from "../../src/workflows/ingest-queue";
import { createTestHarness, restRequest, type TestHarness } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { createStubAddEpisodeWorkflow } from "../helpers/pure";

const baseEnv = env as unknown as TestAppEnv;

describe("src/workflows/ingest-queue: batch dispatch, chunking, oversized fallback, and D1 key revalidation", () => {
  let harness: TestHarness;
  let queuedMessages: AddEpisodeParams[] = [];
  let sendBatchCallSizes: number[] = [];
  let writeKey = "";
  let writeKeyId = "";

  const mockQueue = {
    async send(body: AddEpisodeParams): Promise<void> {
      queuedMessages.push(body);
    },
    async sendBatch(messages: Iterable<{ body: AddEpisodeParams }>): Promise<void> {
      let count = 0;
      for (const msg of messages) {
        queuedMessages.push(msg.body);
        count += 1;
      }
      sendBatchCallSizes.push(count);
    },
  } as unknown as Queue<AddEpisodeParams>;

  function testEnv(overrides: Partial<AppEnv> = {}): AppEnv {
    return {
      ...harness.env,
      FEATURE_INGEST_QUEUE: "true",
      INGEST_QUEUE: mockQueue,
      ...overrides,
    };
  }

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({ baseEnv });
    queuedMessages = [];
    sendBatchCallSizes = [];

    await seedTenant(baseEnv.DB, { id: "t-queue", name: "Queue Tenant" });
    const minted = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      label: "queue-test",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });
    writeKey = minted.rawKey;
    writeKeyId = minted.keyId;
  });

  it("enqueues 250 episodes via POST /v1/episodes/batch and drains all 25 batches cleanly", async () => {
    const makeChunk = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        group_id: "personal",
        name: `Burst episode ${start + idx}`,
        episode_body: `FlareGraph queued episode number ${start + idx}.`,
        agent_id: `antigravity:worker-${(start + idx) % 4}`,
      }));

    const r1 = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: { episodes: makeChunk(0, 100) },
    });
    const r2 = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: { episodes: makeChunk(100, 100) },
    });
    const r3 = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: { episodes: makeChunk(200, 50) },
    });

    expect(r1.res.status).toBe(202);
    expect(r2.res.status).toBe(202);
    expect(r3.res.status).toBe(202);
    expect(queuedMessages).toHaveLength(250);

    // Drain in 25 batches of 10 via handleIngestQueueBatch
    const createdIds = new Set<string>();
    const addEpisode = createStubAddEpisodeWorkflow({
      onCreate: async (opts) => {
        const id = opts?.id ?? opts?.params?.episodeUuid ?? "";
        if (createdIds.has(id)) {
          throw new Error(`Workflow instance ${id} already exists`);
        }
        createdIds.add(id);
      },
    });

    const consumerEnv = testEnv({ ADD_EPISODE_WORKFLOW: addEpisode.workflow });

    let totalAcked = 0;
    for (let i = 0; i < queuedMessages.length; i += 10) {
      const slice = queuedMessages.slice(i, i + 10);
      const batch = {
        queue: "flaregraph-ingest",
        messages: slice.map((body, j) => ({
          id: `msg-${i + j}`,
          timestamp: new Date(),
          body,
          attempts: 1,
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        })),
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<AddEpisodeParams>;

      const summary = await handleIngestQueueBatch(batch, consumerEnv);
      totalAcked += summary.acked;
      expect(summary.retried).toBe(0);
    }

    expect(totalAcked).toBe(250);
    expect(createdIds.size).toBe(250);
  });

  it("chunks large batches across multiple sendBatch() calls to stay under the 256 KB Queue cap", async () => {
    // 12 episodes * ~25 KB each = ~300 KB (fits under 512 KB HTTP cap, exceeds 200 KB chunk cap)
    const episodes = Array.from({ length: 12 }, (_, idx) => ({
      group_id: "personal",
      name: `Large episode ${idx}`,
      episode_body: `Episode ${idx}: ${"x".repeat(25_000)}`,
    }));

    const { res } = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: { episodes },
    });

    expect(res.status).toBe(202);
    expect(queuedMessages).toHaveLength(12);
    expect(sendBatchCallSizes.length).toBeGreaterThan(1);
    expect(sendBatchCallSizes.reduce((a, b) => a + b, 0)).toBe(12);
  });

  it("direct-dispatches an oversized individual Queue message instead of dropping the batch", async () => {
    const strictQueuedMessages: AddEpisodeParams[] = [];
    const strictQueue = {
      async send(body: AddEpisodeParams): Promise<void> {
        const size = new TextEncoder().encode(JSON.stringify(body)).byteLength;
        if (size > 128_000) {
          throw new Error(`message length of ${size} bytes exceeds limit of 128000`);
        }
        strictQueuedMessages.push(body);
      },
      async sendBatch(messages: Iterable<{ body: AddEpisodeParams }>): Promise<void> {
        const materialized = Array.from(messages);
        for (const msg of materialized) {
          const size = new TextEncoder().encode(JSON.stringify(msg.body)).byteLength;
          if (size > 128_000) {
            throw new Error(
              `message in batch has length ${size} bytes which exceeds single message size limit of 128000 bytes`,
            );
          }
        }
        strictQueuedMessages.push(...materialized.map((msg) => msg.body));
      },
    } as unknown as Queue<AddEpisodeParams>;

    const addEpisode = createStubAddEpisodeWorkflow({ idPrefix: "wf-direct" });
    const strictEnv = testEnv({
      INGEST_QUEUE: strictQueue,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    });

    const oversizedUuid = "ep-batch-oversized-1";
    const controlCharacterContent = "\u0000".repeat(24_000);
    const { res } = await restRequest(harness.app, strictEnv, "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: {
        episodes: [
          {
            uuid: oversizedUuid,
            group_id: "personal",
            name: "Oversized serialized control characters",
            episode_body: controlCharacterContent,
          },
          {
            group_id: "personal",
            name: "Small episode",
            episode_body: "Small safe body",
          },
        ],
      },
    });

    expect(res.status).toBe(202);
    expect(strictQueuedMessages).toHaveLength(1);
    expect(strictQueuedMessages[0]?.content).toBe("Small safe body");
    expect(addEpisode.calls).toHaveLength(1);
    expect(addEpisode.calls[0]?.params?.content).toBe(controlCharacterContent);
    expect(addEpisode.calls[0]?.id).toBe(
      await deriveIngestWorkflowId(
        "t-queue",
        "personal",
        oversizedUuid,
        await sha256Hex(controlCharacterContent),
      ),
    );
  });

  it("direct-dispatches oversized addMemoryService calls with deterministic id and handles duplicate create idempotently", async () => {
    const oversizedUuid = "ep-single-oversized-1";
    const controlCharacterContent = "\u0000".repeat(24_000);
    const expectedWorkflowId = await deriveIngestWorkflowId(
      "t-queue",
      "personal",
      oversizedUuid,
      await sha256Hex(controlCharacterContent),
    );
    const directCalls: Array<{ id?: string; params?: AddEpisodeParams }> = [];
    let shouldThrowDuplicate = false;

    const addEpisode = createStubAddEpisodeWorkflow({
      idPrefix: "unexpected-random-id",
      onCreate: async (opts) => {
        directCalls.push({ id: opts?.id, params: opts?.params });
        if (shouldThrowDuplicate) {
          throw new Error(`Workflow instance ${opts?.id} already exists`);
        }
      },
    });

    const singleEnv = testEnv({
      INGEST_QUEUE: {
        async send() {
          throw new Error("Queue.send should not be called for oversized single episode");
        },
      } as unknown as Queue<AddEpisodeParams>,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    });

    const payload = {
      uuid: oversizedUuid,
      group_id: "personal",
      name: "Oversized single episode",
      episode_body: controlCharacterContent,
    };

    // HTTP POST /v1/episodes enforces BODY_LIMIT_64KB before reaching addMemoryService.
    const { res: httpRes } = await restRequest(harness.app, singleEnv, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: payload,
    });
    expect(httpRes.status).toBe(413);

    const deps = resolveServiceDeps(singleEnv, {
      vectorizeBinding: harness.vectorize,
      ai: harness.ai,
    });
    const auth = {
      kind: "api_key" as const,
      tenantId: "t-queue",
      keyId: writeKeyId,
      scopes: ["read" as const, "write" as const],
      allowedGroupIds: null,
    };

    const firstResult = await addMemoryService(deps, auth, payload);
    expect(firstResult).toEqual({
      workflow_id: expectedWorkflowId,
      episode_uuid: oversizedUuid,
      tenant_id: "t-queue",
      group_id: "personal",
      status: "queued",
    });
    expect(directCalls).toHaveLength(1);
    expect(directCalls[0]?.id).toBe(expectedWorkflowId);
    expect(directCalls[0]?.params?.content).toBe(controlCharacterContent);

    shouldThrowDuplicate = true;
    const retryResult = await addMemoryService(deps, auth, payload);
    expect(retryResult).toEqual({
      workflow_id: expectedWorkflowId,
      episode_uuid: oversizedUuid,
      tenant_id: "t-queue",
      group_id: "personal",
      status: "queued",
    });
    expect(directCalls).toHaveLength(2);
    expect(directCalls[1]?.id).toBe(expectedWorkflowId);
  });

  it("dispatches at-limit messages to Queue and over-limit messages directly at the 128000 - 512 byte boundary", async () => {
    const referenceTime = "2026-01-01T00:00:00.000Z";
    const limit = CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES - QUEUE_MESSAGE_METADATA_RESERVE_BYTES;

    const makeBodyForSerializedBytes = (episodeUuid: string, targetBytes: number): string => {
      const baseParams: AddEpisodeParams = {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid,
        name: "Boundary check",
        source: "text",
        createdByKeyId: writeKeyId,
        content: "",
        referenceTime,
      };
      const delta = targetBytes - serializedQueueMessageBytes(baseParams);
      expect(delta).toBeGreaterThan(0);
      const nulCount = Math.floor(delta / 6);
      const padCount = delta % 6;
      const content = `${"\u0000".repeat(nulCount)}${"a".repeat(padCount)}`;
      expect(serializedQueueMessageBytes({ ...baseParams, content })).toBe(targetBytes);
      return content;
    };

    const atUuid = "ep-boundary-at";
    const overUuid = "ep-boundary-over";
    const atBody = makeBodyForSerializedBytes(atUuid, limit);
    const overBody = makeBodyForSerializedBytes(overUuid, limit + 1);

    const sentToQueue: AddEpisodeParams[] = [];
    const addEpisode = createStubAddEpisodeWorkflow({ idPrefix: "wf-boundary" });
    const boundaryEnv = testEnv({
      INGEST_QUEUE: {
        async sendBatch(messages: Iterable<{ body: AddEpisodeParams }>) {
          for (const msg of messages) {
            sentToQueue.push(msg.body);
          }
        },
      } as unknown as Queue<AddEpisodeParams>,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    });

    const { res } = await restRequest(harness.app, boundaryEnv, "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: {
        episodes: [
          {
            uuid: atUuid,
            group_id: "personal",
            name: "Boundary check",
            reference_time: referenceTime,
            episode_body: atBody,
          },
          {
            uuid: overUuid,
            group_id: "personal",
            name: "Boundary check",
            reference_time: referenceTime,
            episode_body: overBody,
          },
        ],
      },
    });

    expect(res.status).toBe(202);
    expect(sentToQueue).toHaveLength(1);
    expect(sentToQueue[0]?.episodeUuid).toBe(atUuid);
    expect(addEpisode.calls).toHaveLength(1);
    expect(addEpisode.calls[0]?.params?.episodeUuid).toBe(overUuid);
    expect(addEpisode.calls[0]?.id).toBe(
      await deriveIngestWorkflowId("t-queue", "personal", overUuid, await sha256Hex(overBody)),
    );
  });

  it("fails with 503 before calling sendBatch when a mixed batch needs direct dispatch without ADD_EPISODE_WORKFLOW", async () => {
    let sendBatchCalls = 0;
    const missingWorkflowEnv = testEnv({
      ADD_EPISODE_WORKFLOW: undefined,
      INGEST_QUEUE: {
        async sendBatch() {
          sendBatchCalls += 1;
        },
      } as unknown as Queue<AddEpisodeParams>,
    });

    const { res, data } = await restRequest<{ error: string }>(
      harness.app,
      missingWorkflowEnv,
      "/v1/episodes/batch",
      {
        method: "POST",
        token: writeKey,
        body: {
          episodes: [
            {
              group_id: "personal",
              name: "Small episode",
              episode_body: "Fits in queue",
            },
            {
              group_id: "personal",
              name: "Oversized episode",
              episode_body: "\u0000".repeat(24_000),
            },
          ],
        },
      },
    );

    expect(res.status).toBe(503);
    expect(data.error).toBe("server_misconfigured");
    expect(sendBatchCalls).toBe(0);
  });

  it("revalidates key status, expiry, scope, and groups in handleIngestQueueBatch", async () => {
    const fixedNowMs = 1_750_000_000_000;
    const validKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["read", "write"],
      allowedGroupIds: ["personal"],
    });
    const revokedKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["write"],
      allowedGroupIds: null,
    });
    await revokeApiKey(baseEnv.DB, "t-queue", revokedKey.keyId, fixedNowMs - 1000);

    const expiredKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["write"],
      allowedGroupIds: null,
      expiresAt: fixedNowMs,
    });
    const readOnlyKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["read"],
      allowedGroupIds: null,
    });
    const narrowedKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["write"],
      allowedGroupIds: ["other-group"],
    });
    const adminKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });

    const addEpisode = createStubAddEpisodeWorkflow();
    const acked: string[] = [];
    const retried: string[] = [];

    const consumerEnv = testEnv({ ADD_EPISODE_WORKFLOW: addEpisode.workflow });

    const mkMsg = (id: string, body: Partial<AddEpisodeParams>) => ({
      id,
      attempts: 1,
      body: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: id,
        name: id,
        source: "text",
        content: "Body",
        referenceTime: "2026-01-01T00:00:00.000Z",
        ...body,
      },
      ack() {
        acked.push(id);
      },
      retry() {
        retried.push(id);
      },
    });

    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        mkMsg("ep-valid", { createdByKeyId: validKey.keyId }),
        mkMsg("ep-bootstrap", { createdByKeyId: "bootstrap" }),
        mkMsg("ep-missing-key", { createdByKeyId: undefined }),
        mkMsg("ep-empty-key", { createdByKeyId: "   " }),
        mkMsg("ep-revoked", { createdByKeyId: revokedKey.keyId }),
        mkMsg("ep-expired", { createdByKeyId: expiredKey.keyId }),
        mkMsg("ep-readonly", { createdByKeyId: readOnlyKey.keyId }),
        mkMsg("ep-narrowed", { createdByKeyId: narrowedKey.keyId }),
        mkMsg("ep-admin-replay", {
          createdByKeyId: revokedKey.keyId,
          authorizedByKeyId: adminKey.keyId,
          replay: true,
        }),
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv, {
      nowMs: () => fixedNowMs,
      jitterFn: () => 0,
    });

    expect(summary).toEqual({
      total: 9,
      acked: 9,
      deduplicated: 0,
      rejected: 6,
      retried: 0,
    });
    expect(addEpisode.calls.map((call) => call.params?.episodeUuid)).toEqual([
      "ep-valid",
      "ep-bootstrap",
      "ep-admin-replay",
    ]);
    expect(acked).toHaveLength(9);
    expect(retried).toEqual([]);
  });

  it("recovers duplicate workflow IDs after delete/failure with current params, preserves running duplicates, and rejects conflicting content", async () => {
    const fixedNowMs = 1_750_000_000_000;
    const auth = {
      kind: "api_key" as const,
      tenantId: "t-queue",
      keyId: writeKeyId,
      scopes: ["read" as const, "write" as const],
      allowedGroupIds: null,
    };

    const mkDeps = (workflow: Workflow<AddEpisodeParams>) =>
      resolveServiceDeps(
        testEnv({
          INGEST_QUEUE: undefined,
          FEATURE_INGEST_QUEUE: "false",
          ADD_EPISODE_WORKFLOW: workflow,
        }),
        { vectorizeBinding: harness.vectorize, ai: harness.ai },
      );

    const statusMap = new Map<string, string>();
    const wfRecover = createStubAddEpisodeWorkflow({
      idPrefix: "wf-fresh",
      onCreate: async (opts) => {
        if (opts?.id) {
          if (statusMap.has(opts.id)) {
            throw new Error(`Workflow instance ${opts.id} already exists`);
          }
          statusMap.set(opts.id, "queued");
        }
      },
      getStatus: (id) => ({ status: statusMap.get(id) ?? "running" }),
    });
    const depsRecover = mkDeps(wfRecover.workflow);
    const deriveId = async (uuid: string, body: string, groupId = "personal") =>
      deriveIngestWorkflowId("t-queue", groupId, uuid, await sha256Hex(body));

    // 1. Deleted episode with prior instance "complete" creates one deterministic recovery
    // workflow with the current params instead of a fresh random ID or stale restart.
    const epDeletedId = "ep-recover-deleted";
    const deletedWfId = await deriveId(epDeletedId, "Fresh body after delete");
    statusMap.set(deletedWfId, "complete");
    const resDeleted = await addMemoryService(depsRecover, auth, {
      uuid: epDeletedId,
      group_id: "personal",
      name: "Re-added after delete",
      episode_body: "Fresh body after delete",
    });
    expect(resDeleted.workflow_id).not.toBe(deletedWfId);
    expect(wfRecover.calls).toHaveLength(1);
    expect(wfRecover.calls[0]?.id).toBe(resDeleted.workflow_id);
    expect(wfRecover.calls[0]?.params?.name).toBe("Re-added after delete");
    expect(wfRecover.restarts).toEqual([]);

    // 2. Prior instance "errored" receives current metadata via deterministic recovery ID.
    const epErroredId = "ep-recover-errored";
    const erroredWfId = await deriveId(epErroredId, "Retry body");
    statusMap.set(erroredWfId, "errored");
    const resErrored = await addMemoryService(depsRecover, auth, {
      uuid: epErroredId,
      group_id: "personal",
      name: "Retry after error",
      episode_body: "Retry body",
      saga: "release-1",
    });
    expect(resErrored.workflow_id).not.toBe(erroredWfId);
    expect(wfRecover.calls).toHaveLength(2);
    expect(wfRecover.calls[1]?.id).toBe(resErrored.workflow_id);
    expect(wfRecover.calls[1]?.params).toMatchObject({
      name: "Retry after error",
      saga: "release-1",
    });

    // Repeating the same retry while recovery is queued is idempotent (no extra workflow).
    const resErroredRepeat = await addMemoryService(depsRecover, auth, {
      uuid: epErroredId,
      group_id: "personal",
      name: "Retry after error",
      episode_body: "Retry body",
      saga: "release-1",
    });
    expect(resErroredRepeat.workflow_id).toBe(resErrored.workflow_id);
    expect(wfRecover.calls).toHaveLength(2);

    const epTerminatedId = "ep-recover-terminated";
    const terminatedWfId = await deriveId(epTerminatedId, "Terminated body");
    statusMap.set(terminatedWfId, "terminated");
    const resTerminated = await addMemoryService(depsRecover, auth, {
      uuid: epTerminatedId,
      group_id: "personal",
      name: "Retry after terminate",
      episode_body: "Terminated body",
    });
    expect(resTerminated.workflow_id).not.toBe(terminatedWfId);
    expect(wfRecover.calls).toHaveLength(3);

    // 3. Prior instance "running" with no conflict stays idempotent on the base ID.
    const epRunningId = "ep-still-running";
    const runningWfId = await deriveId(epRunningId, "Still running");
    statusMap.set(runningWfId, "running");
    const resRunning = await addMemoryService(depsRecover, auth, {
      uuid: epRunningId,
      group_id: "personal",
      name: "In flight",
      episode_body: "Still running",
    });
    expect(resRunning.workflow_id).toBe(runningWfId);
    expect(wfRecover.calls).toHaveLength(3);

    // 3b. With instance A running and no D1 row, group B or conflicting content is NOT deduplicated (SEC-016)
    const resGroupB = await addMemoryService(depsRecover, auth, {
      uuid: epRunningId,
      group_id: "work",
      name: "In flight group B",
      episode_body: "Still running",
    });
    expect(resGroupB.workflow_id).not.toBe(runningWfId);
    expect(resGroupB.workflow_id).toBe(await deriveId(epRunningId, "Still running", "work"));
    expect(wfRecover.calls).toHaveLength(4);

    const resDiffContent = await addMemoryService(depsRecover, auth, {
      uuid: epRunningId,
      group_id: "personal",
      name: "In flight conflict",
      episode_body: "Different content",
    });
    expect(resDiffContent.workflow_id).not.toBe(runningWfId);
    expect(wfRecover.calls).toHaveLength(5);

    // 3c. DLQ consumer writes redacted rows to D1 ingestion_dlq and retries when D1 is down (SEC-029)
    const dlqAcked: string[] = [];
    const dlqRetried: string[] = [];
    const dlqSummary = await handleIngestDlqBatch(
      {
        queue: "flaregraph-ingest-dlq",
        messages: [
          {
            id: "dlq-msg-1",
            attempts: 1,
            body: {
              tenantId: "t-queue",
              groupId: "personal",
              episodeUuid: "ep-dlq-1",
              content: `token=fg_${"a".repeat(16)}_${"b".repeat(24)}`,
            },
            ack() {
              dlqAcked.push("dlq-msg-1");
            },
            retry() {
              dlqRetried.push("dlq-msg-1");
            },
          },
        ],
      } as unknown as MessageBatch<unknown>,
      testEnv(),
    );
    expect(dlqSummary).toEqual({ total: 1, acked: 1, deduplicated: 0, rejected: 0, retried: 0 });
    expect(dlqAcked).toEqual(["dlq-msg-1"]);
    const storedDlq = await baseEnv.DB.prepare(
      "SELECT step_name, payload FROM ingestion_dlq WHERE tenant_id = ? AND episode_uuid = ?",
    )
      .bind("t-queue", "ep-dlq-1")
      .first<{ step_name: string; payload: string }>();
    expect(storedDlq?.step_name).toBe("queue-dlq");
    expect(storedDlq?.payload).not.toContain(`fg_${"a".repeat(16)}_${"b".repeat(24)}`);

    const dlqDownRetried: string[] = [];
    const dlqDownSummary = await handleIngestDlqBatch(
      {
        queue: "flaregraph-ingest-dlq",
        messages: [
          {
            id: "dlq-msg-2",
            attempts: 1,
            body: { tenantId: "t-queue", groupId: "personal", episodeUuid: "ep-dlq-2" },
            ack() {},
            retry() {
              dlqDownRetried.push("dlq-msg-2");
            },
          },
        ],
      } as unknown as MessageBatch<unknown>,
      { ...testEnv(), DB: undefined as unknown as D1Database },
    );
    expect(dlqDownSummary.retried).toBe(1);
    expect(dlqDownRetried).toEqual(["dlq-msg-2"]);

    // 4. Duplicate workflow ID in handleIngestQueueBatch with conflicting D1 content acks+rejects
    const epConflictId = "ep-queue-conflict";
    const conflictBody = "Conflicting body";
    const conflictWfId = await deriveId(epConflictId, conflictBody);
    statusMap.set(conflictWfId, "running");
    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES ('t-queue', ?, 'personal', 'Existing', 'text', 'Original', 'sha-orig', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(epConflictId)
      .run();
    const acked: string[] = [];
    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "msg-conflict",
          attempts: 1,
          body: {
            tenantId: "t-queue",
            groupId: "personal",
            episodeUuid: epConflictId,
            name: "Conflict",
            source: "text",
            content: conflictBody,
            referenceTime: "2026-01-01T00:00:00.000Z",
            createdByKeyId: writeKeyId,
          },
          ack() {
            acked.push("msg-conflict");
          },
          retry() {
            throw new Error("Should not retry 409 conflict");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;
    const summary = await handleIngestQueueBatch(
      batch,
      testEnv({ ADD_EPISODE_WORKFLOW: wfRecover.workflow }),
      { nowMs: () => fixedNowMs, jitterFn: () => 0 },
    );
    expect(summary).toEqual({ total: 1, acked: 1, deduplicated: 0, rejected: 1, retried: 0 });
    expect(acked).toEqual(["msg-conflict"]);
  });

  it("short-circuits content-deduplicated completions and keeps concurrent same-UUID retries on one deterministic recovery instance (SEC-009)", async () => {
    const fixedNowMs = 1_750_000_000_000;
    const statusMap = new Map<string, string>();
    const wf = createStubAddEpisodeWorkflow({
      onCreate: async (opts) => {
        if (opts?.id) {
          if (statusMap.has(opts.id)) {
            throw new Error(`Workflow instance ${opts.id} already exists`);
          }
          statusMap.set(opts.id, "queued");
        }
      },
      getStatus: (id) => ({ status: statusMap.get(id) ?? "running" }),
      onRestart: (id) => {
        if (statusMap.get(id) === "running") {
          throw new Error("instance is already running");
        }
        statusMap.set(id, "running");
      },
    });

    // Same content already stored under another episode UUID in this group: the prior
    // "complete" instance content-deduplicated, so retries are a no-op (no recovery).
    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES ('t-queue', 'ep-canonical', 'personal', 'Canonical', 'text', 'Shared body', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(await sha256Hex("Shared body"))
      .run();

    const mkMsg = (id: string, episodeUuid: string, content: string) => ({
      id,
      attempts: 1,
      body: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid,
        name: episodeUuid,
        source: "text",
        content,
        referenceTime: "2026-01-01T00:00:00.000Z",
        createdByKeyId: writeKeyId,
      },
      ack() {},
      retry() {
        throw new Error(`unexpected retry for ${id}`);
      },
    });
    const run = (messages: ReturnType<typeof mkMsg>[]) =>
      handleIngestQueueBatch(
        { queue: "flaregraph-ingest", messages } as unknown as MessageBatch<AddEpisodeParams>,
        testEnv({ ADD_EPISODE_WORKFLOW: wf.workflow }),
        { nowMs: () => fixedNowMs, jitterFn: () => 0 },
      );

    const dupWfId = await deriveIngestWorkflowId(
      "t-queue",
      "personal",
      "ep-dup-retry",
      await sha256Hex("Shared body"),
    );
    statusMap.set(dupWfId, "complete");
    const dedupSummary = await run([
      mkMsg("m-dup-1", "ep-dup-retry", "Shared body"),
      mkMsg("m-dup-2", "ep-dup-retry", "Shared body"),
    ]);
    expect(dedupSummary).toEqual({ total: 2, acked: 2, deduplicated: 2, rejected: 0, retried: 0 });
    expect(wf.calls).toHaveLength(0);
    expect(wf.restarts).toEqual([]);

    // Concurrent retries of an errored base instance create one deterministic recovery
    // instance; the racing retry observes it queued and deduplicates instead of fanning out.
    const erroredWfId = await deriveIngestWorkflowId(
      "t-queue",
      "personal",
      "ep-errored-race",
      await sha256Hex("Race body"),
    );
    statusMap.set(erroredWfId, "errored");
    const [first, second] = await Promise.all([
      run([mkMsg("m-race-1", "ep-errored-race", "Race body")]),
      run([mkMsg("m-race-2", "ep-errored-race", "Race body")]),
    ]);
    expect(first.acked + second.acked).toBe(2);
    expect(first.deduplicated + second.deduplicated).toBe(1);
    expect(wf.calls).toHaveLength(1);
    expect(wf.restarts).toEqual([]);
    const recoveryWfId = wf.calls[0]?.id;
    expect(recoveryWfId).toBeDefined();
    expect(recoveryWfId).not.toBe(erroredWfId);

    // A later retry while the recovery instance runs is a no-op.
    const repeat = await run([mkMsg("m-race-3", "ep-errored-race", "Race body")]);
    expect(repeat.deduplicated).toBe(1);
    expect(wf.calls).toHaveLength(1);
    expect(wf.restarts).toEqual([]);

    // If the deterministic recovery instance itself errors, a retry restarts that same
    // recovery ID (params hash matches by construction), never a random ID.
    if (!recoveryWfId) {
      throw new Error("Expected deterministic recovery workflow ID");
    }
    statusMap.set(recoveryWfId, "errored");
    const restartSummary = await run([mkMsg("m-race-4", "ep-errored-race", "Race body")]);
    expect(restartSummary.deduplicated).toBe(0);
    expect(wf.calls).toHaveLength(1);
    expect(wf.restarts).toEqual([recoveryWfId]);
  });
});
