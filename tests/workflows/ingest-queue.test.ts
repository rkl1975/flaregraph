import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { revokeApiKey } from "../../src/db/api-keys";
import { recordIngestionDlq } from "../../src/db/dlq";
import { createApp } from "../../src/index";
import { addMemoryService } from "../../src/services/episodes";
import { resolveServiceDeps } from "../../src/services/runtime";
import type { AppEnv } from "../../src/types/env";
import type { AddEpisodeParams } from "../../src/types/workflows";
import {
  CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES,
  computeRetryDelaySeconds,
  deriveIngestWorkflowId,
  fitsCloudflareQueueMessage,
  handleIngestQueueBatch,
  QUEUE_MESSAGE_METADATA_RESERVE_BYTES,
  serializedQueueMessageBytes,
} from "../../src/workflows/ingest-queue";
import { createTestAIProviders } from "../helpers/ai";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { seedEpisodeRow } from "./fixtures";

const baseEnv = env as unknown as TestAppEnv;

describe("src/workflows/ingest-queue: Cloudflare Ingest Queue (250-message burst, batch endpoint, idempotency, backoff)", () => {
  let vectorize = new MockVectorize();
  const mockAi = createTestAIProviders();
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

  const app = createApp({
    depsFactory: () => ({
      vectorizeBinding: vectorize,
      ai: mockAi,
    }),
  });

  function testEnv(): AppEnv {
    return {
      ...baseEnv,
      FEATURE_INGEST_QUEUE: "true",
      INGEST_QUEUE: mockQueue,
    };
  }

  async function req(path: string, init?: RequestInit): Promise<Response> {
    return await app.fetch(
      new Request(`https://brain.example.com${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${writeKey}`,
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      }),
      testEnv(),
      {} as ExecutionContext,
    );
  }

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    vectorize = new MockVectorize();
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

  it("computes exponential backoff with jitter capped at 300 seconds", () => {
    expect(computeRetryDelaySeconds(1, () => 0)).toBe(10);
    expect(computeRetryDelaySeconds(2, () => 0)).toBe(20);
    expect(computeRetryDelaySeconds(3, () => 0)).toBe(40);
    expect(computeRetryDelaySeconds(4, () => 0)).toBe(80);
    expect(computeRetryDelaySeconds(5, () => 0)).toBe(160);
    expect(computeRetryDelaySeconds(6, () => 0)).toBe(300);
    expect(computeRetryDelaySeconds(1, () => 1)).toBe(12);
    expect(computeRetryDelaySeconds(10, () => 1)).toBe(300);
  });

  it("enqueues 250 episodes via POST /v1/episodes/batch and drains all 25 batches cleanly", async () => {
    const makeChunk = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        group_id: "personal",
        name: `Burst episode ${start + idx}`,
        episode_body: `FlareGraph queued episode number ${start + idx}.`,
        agent_id: `antigravity:worker-${(start + idx) % 4}`,
      }));

    const r1 = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({ episodes: makeChunk(0, 100) }),
    });
    const r2 = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({ episodes: makeChunk(100, 100) }),
    });
    const r3 = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({ episodes: makeChunk(200, 50) }),
    });

    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect(r3.status).toBe(202);
    expect(queuedMessages).toHaveLength(250);

    // Drain in 25 batches of 10 via handleIngestQueueBatch
    const createdIds = new Set<string>();
    const consumerEnv = {
      ...baseEnv,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          const id = opts.id ?? opts.params.episodeUuid;
          if (createdIds.has(id)) {
            throw new Error(`Workflow instance ${id} already exists`);
          }
          createdIds.add(id);
          return { id };
        },
      },
    } as unknown as AppEnv;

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

  it("handles duplicate redeliveries idempotently and retries transient failures with backoff", async () => {
    const acked: string[] = [];
    const retried: Array<{ id: string; delaySeconds?: number }> = [];
    const dupWorkflowId = await deriveIngestWorkflowId("t-queue", "ep-dup");
    const failWorkflowId = await deriveIngestWorkflowId("t-queue", "ep-fail");
    const seen = new Set<string>([dupWorkflowId]);

    const consumerEnv = {
      ...baseEnv,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          if (opts.id === dupWorkflowId && seen.has(dupWorkflowId)) {
            throw new Error("instance_already_exists");
          }
          if (opts.id === failWorkflowId) {
            throw new Error("429 upstream busy");
          }
          return { id: opts.id ?? "ok" };
        },
      },
    } as unknown as AppEnv;

    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-dup",
          attempts: 2,
          body: {
            tenantId: "t-queue",
            groupId: "personal",
            episodeUuid: "ep-dup",
            createdByKeyId: "bootstrap",
          },
          ack() {
            acked.push("m-dup");
          },
          retry() {},
        },
        {
          id: "m-fail",
          attempts: 3,
          body: {
            tenantId: "t-queue",
            groupId: "personal",
            episodeUuid: "ep-fail",
            createdByKeyId: "bootstrap",
          },
          ack() {},
          retry(opts?: { delaySeconds?: number }) {
            retried.push({ id: "m-fail", delaySeconds: opts?.delaySeconds });
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv, { jitterFn: () => 0 });
    expect(summary).toEqual({ total: 2, acked: 1, deduplicated: 1, rejected: 0, retried: 1 });
    expect(acked).toEqual(["m-dup"]);
    expect(retried).toEqual([{ id: "m-fail", delaySeconds: 40 }]);
  });

  it("rejects the entire batch before enqueueing if any episode contains a secret", async () => {
    const res = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({
        episodes: [
          { group_id: "personal", name: "Clean", episode_body: "Safe note." },
          {
            group_id: "personal",
            name: "Leaked",
            episode_body: `Secret AIzaSy${"A".repeat(35)}`,
          },
        ],
      }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("secret_detected");
    expect(queuedMessages).toHaveLength(0);
  });

  it("isolates Workflow IDs across tenants using identical caller-supplied UUIDs and unsafe chars", async () => {
    const wfA = await deriveIngestWorkflowId("tenant-a", "ep:shared/1");
    const wfB = await deriveIngestWorkflowId("tenant-b", "ep:shared/1");

    expect(wfA).not.toBe(wfB);
    expect(wfA).toMatch(/^ep_[0-9a-f]{32}$/);
    expect(wfB).toMatch(/^ep_[0-9a-f]{32}$/);

    const createdIds = new Set<string>();
    const consumerEnv = {
      ...baseEnv,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          const id = opts.id ?? "";
          if (createdIds.has(id)) {
            throw new Error("instance_already_exists");
          }
          createdIds.add(id);
          return { id };
        },
      },
    } as unknown as AppEnv;

    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-a",
          attempts: 1,
          body: {
            tenantId: "tenant-a",
            groupId: "personal",
            episodeUuid: "ep:shared/1",
            createdByKeyId: "bootstrap",
          },
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        },
        {
          id: "m-b",
          attempts: 1,
          body: {
            tenantId: "tenant-b",
            groupId: "personal",
            episodeUuid: "ep:shared/1",
            createdByKeyId: "bootstrap",
          },
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv);
    expect(summary).toEqual({ total: 2, acked: 2, deduplicated: 0, rejected: 0, retried: 0 });
    expect(createdIds.size).toBe(2);
  });

  it("chunks large batches across multiple sendBatch() calls to stay under the 256 KB Queue cap", async () => {
    // 12 episodes * ~25 KB each = ~300 KB (fits under 512 KB HTTP cap, exceeds 200 KB chunk cap)
    const episodes = Array.from({ length: 12 }, (_, idx) => ({
      group_id: "personal",
      name: `Large episode ${idx}`,
      episode_body: `Episode ${idx}: ${"x".repeat(25_000)}`,
    }));

    const res = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({ episodes }),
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

    const directWorkflowCreates: Array<{ id?: string; params: AddEpisodeParams }> = [];
    const strictEnv = {
      ...testEnv(),
      INGEST_QUEUE: strictQueue,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          directWorkflowCreates.push(opts);
          return { id: opts.id ?? `wf-direct-${directWorkflowCreates.length}` };
        },
      } as unknown as Workflow<AddEpisodeParams>,
    } as unknown as AppEnv;

    const oversizedUuid = "ep-batch-oversized-1";
    const controlCharacterContent = "\u0000".repeat(24_000);
    const res = await app.fetch(
      new Request("https://brain.example.com/v1/episodes/batch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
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
        }),
      }),
      strictEnv,
      {} as ExecutionContext,
    );

    expect(res.status).toBe(202);
    expect(strictQueuedMessages).toHaveLength(1);
    expect(strictQueuedMessages[0]?.content).toBe("Small safe body");
    expect(directWorkflowCreates).toHaveLength(1);
    expect(directWorkflowCreates[0]?.params.content).toBe(controlCharacterContent);
    expect(directWorkflowCreates[0]?.id).toBe(
      await deriveIngestWorkflowId("t-queue", oversizedUuid),
    );
  });

  it("direct-dispatches oversized addMemoryService calls with deterministic id and handles duplicate create idempotently", async () => {
    const oversizedUuid = "ep-single-oversized-1";
    const expectedWorkflowId = await deriveIngestWorkflowId("t-queue", oversizedUuid);
    const controlCharacterContent = "\u0000".repeat(24_000);
    const directCalls: Array<{ id?: string; params: AddEpisodeParams }> = [];
    let shouldThrowDuplicate = false;

    const singleEnv = {
      ...testEnv(),
      INGEST_QUEUE: {
        async send() {
          throw new Error("Queue.send should not be called for oversized single episode");
        },
      } as unknown as Queue<AddEpisodeParams>,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          directCalls.push(opts);
          if (shouldThrowDuplicate) {
            throw new Error(`Workflow instance ${opts.id} already exists`);
          }
          return { id: opts.id ?? "unexpected-random-id" };
        },
      } as unknown as Workflow<AddEpisodeParams>,
    } as unknown as AppEnv;

    const payload = {
      uuid: oversizedUuid,
      group_id: "personal",
      name: "Oversized single episode",
      episode_body: controlCharacterContent,
    };

    // HTTP POST /v1/episodes enforces BODY_LIMIT_64KB before reaching addMemoryService.
    const httpRes = await app.fetch(
      new Request("https://brain.example.com/v1/episodes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      singleEnv,
      {} as ExecutionContext,
    );
    expect(httpRes.status).toBe(413);

    const deps = resolveServiceDeps(singleEnv, { vectorizeBinding: vectorize, ai: mockAi });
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
    expect(directCalls[0]?.params.content).toBe(controlCharacterContent);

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

  it("enforces the exact 128000 - 512 byte metadata-reserve boundary for Queue vs direct dispatch", async () => {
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

    expect(
      fitsCloudflareQueueMessage({
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: atUuid,
        name: "Boundary check",
        source: "text",
        createdByKeyId: writeKeyId,
        content: atBody,
        referenceTime,
      }),
    ).toBe(true);
    expect(
      fitsCloudflareQueueMessage({
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: overUuid,
        name: "Boundary check",
        source: "text",
        createdByKeyId: writeKeyId,
        content: overBody,
        referenceTime,
      }),
    ).toBe(false);

    const sentToQueue: AddEpisodeParams[] = [];
    const sentDirect: Array<{ id?: string; params: AddEpisodeParams }> = [];
    const boundaryEnv = {
      ...testEnv(),
      INGEST_QUEUE: {
        async sendBatch(messages: Iterable<{ body: AddEpisodeParams }>) {
          for (const msg of messages) {
            sentToQueue.push(msg.body);
          }
        },
      } as unknown as Queue<AddEpisodeParams>,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          sentDirect.push(opts);
          return { id: opts.id ?? "wf-boundary" };
        },
      } as unknown as Workflow<AddEpisodeParams>,
    } as unknown as AppEnv;

    const res = await app.fetch(
      new Request("https://brain.example.com/v1/episodes/batch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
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
        }),
      }),
      boundaryEnv,
      {} as ExecutionContext,
    );

    expect(res.status).toBe(202);
    expect(sentToQueue).toHaveLength(1);
    expect(sentToQueue[0]?.episodeUuid).toBe(atUuid);
    expect(sentDirect).toHaveLength(1);
    expect(sentDirect[0]?.params.episodeUuid).toBe(overUuid);
    expect(sentDirect[0]?.id).toBe(await deriveIngestWorkflowId("t-queue", overUuid));
  });

  it("fails with 503 before calling sendBatch when a mixed batch needs direct dispatch without ADD_EPISODE_WORKFLOW", async () => {
    let sendBatchCalls = 0;
    const missingWorkflowEnv = {
      ...testEnv(),
      ADD_EPISODE_WORKFLOW: undefined,
      INGEST_QUEUE: {
        async sendBatch() {
          sendBatchCalls += 1;
        },
      } as unknown as Queue<AddEpisodeParams>,
    } as unknown as AppEnv;

    const res = await app.fetch(
      new Request("https://brain.example.com/v1/episodes/batch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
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
        }),
      }),
      missingWorkflowEnv,
      {} as ExecutionContext,
    );

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("server_misconfigured");
    expect(sendBatchCalls).toBe(0);
  });

  it("rejects secrets across all episode fields on POST /v1/episodes", async () => {
    const fgKey = `fg_0123456789abcdef_${"a".repeat(24)}`;
    const googleKey = `AIzaSy${"B".repeat(33)}`;
    const ghToken = `ghp_${"c".repeat(24)}`;
    const openaiKey = `sk-proj-${"d".repeat(24)}`;

    const cases: Array<Record<string, unknown>> = [
      { group_id: fgKey, name: "Clean", episode_body: "Safe body" },
      { uuid: ghToken, name: "Clean", episode_body: "Safe body" },
      { saga: openaiKey, name: "Clean", episode_body: "Safe body" },
      { saga_previous_episode_uuid: googleKey, name: "Clean", episode_body: "Safe body" },
      {
        reference_time: `Mon, 01 Jan 2026 00:00:00 GMT (${googleKey})`,
        name: "Clean",
        episode_body: "Safe body",
      },
      { entity_types: { [ghToken]: "desc" }, name: "Clean", episode_body: "Safe body" },
      { entity_types: { Secret: `token ${openaiKey}` }, name: "Clean", episode_body: "Safe body" },
      { edge_types: { [fgKey]: "desc" }, name: "Clean", episode_body: "Safe body" },
      { edge_types: { AUTH: `key ${googleKey}` }, name: "Clean", episode_body: "Safe body" },
    ];

    for (const payload of cases) {
      const res = await req("/v1/episodes", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("secret_detected");
    }
    expect(queuedMessages).toHaveLength(0);
  });

  it("rejects same-UUID different-content writes with 409 across single and batch endpoints while allowing idempotent retries and multi-tenant isolation", async () => {
    await seedTenant(baseEnv.DB, { id: "t-other", name: "Other Tenant" });
    const existingUuid = "dddd0000-0000-4000-8000-000000000001";
    await seedEpisodeRow(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      episodeUuid: existingUuid,
      content: "Line 1\n\nLine 2",
    });

    // 1. Identical normalized content succeeds as idempotent retry
    const retryRes = await req("/v1/episodes", {
      method: "POST",
      body: JSON.stringify({
        uuid: existingUuid,
        group_id: "personal",
        name: "Retry",
        episode_body: "  Line 1  \r\n\r\n\r\nLine 2  ",
      }),
    });
    expect(retryRes.status).toBe(202);
    expect(queuedMessages).toHaveLength(1);
    queuedMessages = [];

    // 2. Different normalized content returns 409 episode_conflict
    const conflictRes = await req("/v1/episodes", {
      method: "POST",
      body: JSON.stringify({
        uuid: existingUuid,
        group_id: "personal",
        name: "Conflict",
        episode_body: "Different content",
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as { error: string }).error).toBe("episode_conflict");

    // 3. Different group returns 409 episode_group_conflict
    const groupConflictRes = await req("/v1/episodes", {
      method: "POST",
      body: JSON.stringify({
        uuid: existingUuid,
        group_id: "work",
        name: "Group Conflict",
        episode_body: "Line 1\n\nLine 2",
      }),
    });
    expect(groupConflictRes.status).toBe(409);
    expect(((await groupConflictRes.json()) as { error: string }).error).toBe(
      "episode_group_conflict",
    );

    // 4. Intra-batch conflict (different content) -> 409 episode_conflict, nothing enqueued
    const batchContentConflict = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({
        episodes: [
          {
            uuid: "batch-dup-1",
            group_id: "personal",
            name: "First",
            episode_body: "Alpha",
          },
          {
            uuid: "batch-dup-1",
            group_id: "personal",
            name: "Second",
            episode_body: "Beta",
          },
        ],
      }),
    });
    expect(batchContentConflict.status).toBe(409);
    expect(((await batchContentConflict.json()) as { error: string }).error).toBe(
      "episode_conflict",
    );

    // 5. Intra-batch conflict (different group) -> 409 episode_group_conflict
    const batchGroupConflict = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({
        episodes: [
          { uuid: "batch-dup-2", group_id: "personal", name: "First", episode_body: "Same" },
          { uuid: "batch-dup-2", group_id: "work", name: "Second", episode_body: "Same" },
        ],
      }),
    });
    expect(batchGroupConflict.status).toBe(409);
    expect(((await batchGroupConflict.json()) as { error: string }).error).toBe(
      "episode_group_conflict",
    );

    // 6. Intra-batch identical normalized content -> 202 allowed
    const batchIdempotent = await req("/v1/episodes/batch", {
      method: "POST",
      body: JSON.stringify({
        episodes: [
          { uuid: "batch-same-1", group_id: "personal", name: "First", episode_body: "Hello" },
          { uuid: "batch-same-1", group_id: "personal", name: "Second", episode_body: "  Hello " },
        ],
      }),
    });
    expect(batchIdempotent.status).toBe(202);
    queuedMessages = [];

    // 7. Multi-tenant bootstrap batch: same UUID across different tenants is allowed
    const multiTenantOk = await req("/v1/episodes/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}` },
      body: JSON.stringify({
        episodes: [
          {
            tenant_id: "t-queue",
            uuid: "shared-uuid-mt",
            group_id: "personal",
            name: "T1",
            episode_body: "Tenant 1 content",
          },
          {
            tenant_id: "t-other",
            uuid: "shared-uuid-mt",
            group_id: "personal",
            name: "T2",
            episode_body: "Tenant 2 different content",
          },
        ],
      }),
    });
    expect(multiTenantOk.status).toBe(202);
    expect(queuedMessages).toHaveLength(2);
    queuedMessages = [];

    // 8. Multi-tenant bootstrap batch: same UUID + same tenant + different content -> 409
    const multiTenantConflict = await req("/v1/episodes/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}` },
      body: JSON.stringify({
        episodes: [
          {
            tenant_id: "t-other",
            uuid: "shared-uuid-mt-2",
            group_id: "personal",
            name: "T2a",
            episode_body: "Content A",
          },
          {
            tenant_id: "t-other",
            uuid: "shared-uuid-mt-2",
            group_id: "personal",
            name: "T2b",
            episode_body: "Content B",
          },
        ],
      }),
    });
    expect(multiTenantConflict.status).toBe(409);
    expect(((await multiTenantConflict.json()) as { error: string }).error).toBe(
      "episode_conflict",
    );
    expect(queuedMessages).toHaveLength(0);
  });

  it("revalidates key status, expiry, scope, and groups in handleIngestQueueBatch and retries transient D1 failures", async () => {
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

    const createdWorkflows: string[] = [];
    const acked: string[] = [];
    const retried: string[] = [];

    const consumerEnv = {
      ...baseEnv,
      ADD_EPISODE_WORKFLOW: {
        async create(opts: { id?: string; params: AddEpisodeParams }) {
          createdWorkflows.push(opts.params.episodeUuid);
          return { id: opts.id ?? opts.params.episodeUuid };
        },
      },
    } as unknown as AppEnv;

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
    expect(createdWorkflows).toEqual(["ep-valid", "ep-bootstrap", "ep-admin-replay"]);
    expect(retried).toEqual([]);

    // Transient D1 error during key lookup MUST retry, never silently ack/drop
    const transientRetried: string[] = [];
    const transientAcked: string[] = [];
    const failingDbEnv = {
      ...consumerEnv,
      DB: {
        prepare() {
          throw new Error("D1_ERROR: transient network outage");
        },
      } as unknown as D1Database,
    } as unknown as AppEnv;

    const transientBatch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-d1-down",
          attempts: 1,
          body: {
            tenantId: "t-queue",
            groupId: "personal",
            episodeUuid: "ep-d1-down",
            createdByKeyId: validKey.keyId,
          },
          ack() {
            transientAcked.push("m-d1-down");
          },
          retry() {
            transientRetried.push("m-d1-down");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const transientSummary = await handleIngestQueueBatch(transientBatch, failingDbEnv, {
      jitterFn: () => 0,
    });
    expect(transientSummary).toEqual({
      total: 1,
      acked: 0,
      deduplicated: 0,
      rejected: 0,
      retried: 1,
    });
    expect(transientAcked).toEqual([]);
    expect(transientRetried).toEqual(["m-d1-down"]);

    // AuthError(503) during key lookup MUST also retry, never silently drop
    const auth503Retried: string[] = [];
    const auth503Env = {
      ...consumerEnv,
      DB: {
        prepare() {
          throw new AuthError(503, "server_misconfigured", "Temporary unavailable");
        },
      } as unknown as D1Database,
    } as unknown as AppEnv;

    const auth503Batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-503",
          attempts: 1,
          body: {
            tenantId: "t-queue",
            groupId: "personal",
            episodeUuid: "ep-503",
            createdByKeyId: validKey.keyId,
          },
          ack() {
            throw new Error("Should not ack 503");
          },
          retry() {
            auth503Retried.push("m-503");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const auth503Summary = await handleIngestQueueBatch(auth503Batch, auth503Env, {
      jitterFn: () => 0,
    });
    expect(auth503Summary).toEqual({
      total: 1,
      acked: 0,
      deduplicated: 0,
      rejected: 0,
      retried: 1,
    });
    expect(auth503Retried).toEqual(["m-503"]);

    // Missing env.DB MUST also retry
    const missingDbSummary = await handleIngestQueueBatch(transientBatch, {
      ...consumerEnv,
      DB: undefined as unknown as D1Database,
    });
    expect(missingDbSummary).toEqual({
      total: 1,
      acked: 0,
      deduplicated: 0,
      rejected: 0,
      retried: 1,
    });
  });

  it("overwrites any serialized authorizedByKeyId in DLQ payload with the replaying admin key", async () => {
    const adminKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });

    const dlqEntry = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-spoofed",
      episodeUuid: "ep-dlq-spoof",
      stepName: "extract-entities-and-facts",
      error: new Error("Transient failure"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: "ep-dlq-spoof",
        name: "Spoofed DLQ",
        source: "text",
        content: "Body",
        referenceTime: "2026-01-01T00:00:00.000Z",
        createdByKeyId: "original-revoked-key",
        authorizedByKeyId: "bootstrap",
      },
    });

    const capturedParams: AddEpisodeParams[] = [];
    const replayRes = await app.fetch(
      new Request(`https://brain.example.com/v1/admin/dlq/${dlqEntry.id}/replay`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey.rawKey}` },
      }),
      {
        ...testEnv(),
        ADD_EPISODE_WORKFLOW: {
          async create(opts: { params: AddEpisodeParams }) {
            capturedParams.push(opts.params);
            return { id: "wf-replay-1" };
          },
        } as unknown as Workflow<AddEpisodeParams>,
      },
      {} as ExecutionContext,
    );

    expect(replayRes.status).toBe(202);
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]?.createdByKeyId).toBe("original-revoked-key");
    expect(capturedParams[0]?.authorizedByKeyId).toBe(adminKey.keyId);
  });
});
