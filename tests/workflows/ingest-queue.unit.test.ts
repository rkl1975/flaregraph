import { describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { sha256Hex } from "../../src/lib/crypto";
import type { AppEnv } from "../../src/types/env";
import type { AddEpisodeParams } from "../../src/types/workflows";
import * as ingestQueueModule from "../../src/workflows/ingest-queue";
import {
  CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES,
  computeRetryDelaySeconds,
  deriveIngestWorkflowId,
  fitsCloudflareQueueMessage,
  handleIngestQueueBatch,
  MAX_SEND_BATCH_BYTES,
  partitionIngestQueueBatch,
  QUEUE_MESSAGE_METADATA_RESERVE_BYTES,
  serializedQueueMessageBytes,
} from "../../src/workflows/ingest-queue";
import { createStubAddEpisodeWorkflow, DEFAULT_TEST_NOW_ISO } from "../helpers/pure";

function makeQueueParams(overrides: Partial<AddEpisodeParams> = {}): AddEpisodeParams {
  return {
    tenantId: "t-queue",
    groupId: "personal",
    episodeUuid: "ep-1",
    name: "Queue unit test",
    source: "text",
    createdByKeyId: "bootstrap",
    content: "Body",
    referenceTime: DEFAULT_TEST_NOW_ISO,
    ...overrides,
  };
}

function makeBodyForSerializedBytes(episodeUuid: string, targetBytes: number): string {
  const baseParams = makeQueueParams({ episodeUuid, name: "Boundary check", content: "" });
  const delta = targetBytes - serializedQueueMessageBytes(baseParams);
  expect(delta).toBeGreaterThan(0);
  const nulCount = Math.floor(delta / 6);
  const padCount = delta % 6;
  const content = `${"\u0000".repeat(nulCount)}${"a".repeat(padCount)}`;
  expect(serializedQueueMessageBytes({ ...baseParams, content })).toBe(targetBytes);
  return content;
}

describe("src/workflows/ingest-queue (pure Node): queue math, partitioning, and pure batch handling", () => {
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

  it("enforces the exact 128000 - 512 byte metadata-reserve boundary in fitsCloudflareQueueMessage", () => {
    const limit = CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES - QUEUE_MESSAGE_METADATA_RESERVE_BYTES;
    const atBody = makeBodyForSerializedBytes("ep-boundary-at", limit);
    const overBody = makeBodyForSerializedBytes("ep-boundary-over", limit + 1);

    expect(
      fitsCloudflareQueueMessage(
        makeQueueParams({
          episodeUuid: "ep-boundary-at",
          name: "Boundary check",
          content: atBody,
        }),
      ),
    ).toBe(true);
    expect(
      fitsCloudflareQueueMessage(
        makeQueueParams({
          episodeUuid: "ep-boundary-over",
          name: "Boundary check",
          content: overBody,
        }),
      ),
    ).toBe(false);
  });

  it("partitions messages into <=200 KB sendBatch chunks and flags oversized messages for direct dispatch", () => {
    const limit = CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES - QUEUE_MESSAGE_METADATA_RESERVE_BYTES;
    const small = Array.from({ length: 12 }, (_, idx) =>
      makeQueueParams({
        episodeUuid: `ep-large-${idx}`,
        name: `Large episode ${idx}`,
        content: `Episode ${idx}: ${"x".repeat(25_000)}`,
      }),
    );
    const oversized = makeQueueParams({
      episodeUuid: "ep-oversized",
      name: "Oversized boundary",
      content: makeBodyForSerializedBytes("ep-oversized", limit + 1),
    });

    const partitioned = partitionIngestQueueBatch([
      ...small.slice(0, 1),
      oversized,
      ...small.slice(1),
    ]);

    expect(partitioned.directParams.size).toBe(1);
    expect(partitioned.directParams.has(oversized)).toBe(true);
    expect(partitioned.chunks.length).toBeGreaterThan(1);

    const chunkedBodies = partitioned.chunks.flatMap((chunk) => chunk.map((entry) => entry.body));
    expect(chunkedBodies).toHaveLength(12);
    expect(chunkedBodies).not.toContain(oversized);

    for (const chunk of partitioned.chunks) {
      const chunkBytes = chunk.reduce(
        (total, entry) =>
          total + serializedQueueMessageBytes(entry.body) + QUEUE_MESSAGE_METADATA_RESERVE_BYTES,
        0,
      );
      expect(chunkBytes).toBeLessThanOrEqual(MAX_SEND_BATCH_BYTES);
    }
  });

  it("handles duplicate redeliveries idempotently and retries transient failures with backoff", async () => {
    const acked: string[] = [];
    const retried: Array<{ id: string; delaySeconds?: number }> = [];
    const bodySha = await sha256Hex("Body");
    const dupWorkflowId = await deriveIngestWorkflowId("t-queue", "personal", "ep-dup", bodySha);
    const failWorkflowId = await deriveIngestWorkflowId("t-queue", "personal", "ep-fail", bodySha);
    const seen = new Set<string>([dupWorkflowId]);

    const addEpisode = createStubAddEpisodeWorkflow({
      onCreate: async (opts) => {
        if (opts?.id === dupWorkflowId && seen.has(dupWorkflowId)) {
          throw new Error("instance_already_exists");
        }
        if (opts?.id === failWorkflowId) {
          throw new Error("429 upstream busy");
        }
      },
    });

    const mockDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
        }),
      }),
    } as unknown as D1Database;

    const consumerEnv = {
      DB: mockDb,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    } as unknown as AppEnv;

    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-dup",
          attempts: 2,
          body: makeQueueParams({ episodeUuid: "ep-dup" }),
          ack() {
            acked.push("m-dup");
          },
          retry() {},
        },
        {
          id: "m-fail",
          attempts: 3,
          body: makeQueueParams({ episodeUuid: "ep-fail" }),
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

  it("isolates Workflow IDs across tenants, groups, and content hashes (SEC-016)", async () => {
    const bodySha = await sha256Hex("Body");
    const otherBodySha = await sha256Hex("Different body");
    const wfA = await deriveIngestWorkflowId("tenant-a", "personal", "ep:shared/1", bodySha);
    const wfB = await deriveIngestWorkflowId("tenant-b", "personal", "ep:shared/1", bodySha);
    const wfGroupB = await deriveIngestWorkflowId("tenant-a", "work", "ep:shared/1", bodySha);
    const wfDiffBody = await deriveIngestWorkflowId(
      "tenant-a",
      "personal",
      "ep:shared/1",
      otherBodySha,
    );

    expect(wfA).not.toBe(wfB);
    expect(wfA).not.toBe(wfGroupB);
    expect(wfA).not.toBe(wfDiffBody);
    expect(wfA).toMatch(/^ep_[0-9a-f]{32}$/);
    expect(wfB).toMatch(/^ep_[0-9a-f]{32}$/);

    const createdIds = new Set<string>();
    const addEpisode = createStubAddEpisodeWorkflow({
      onCreate: async (opts) => {
        const id = opts?.id ?? "";
        if (createdIds.has(id)) {
          throw new Error("instance_already_exists");
        }
        createdIds.add(id);
      },
    });

    const mockDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
        }),
      }),
    } as unknown as D1Database;

    const consumerEnv = {
      DB: mockDb,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    } as unknown as AppEnv;

    const batch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-a",
          attempts: 1,
          body: makeQueueParams({ tenantId: "tenant-a", episodeUuid: "ep:shared/1" }),
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        },
        {
          id: "m-b",
          attempts: 1,
          body: makeQueueParams({ tenantId: "tenant-b", episodeUuid: "ep:shared/1" }),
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

  it("acks invalid messages and retries when bindings are missing or D1 key lookup fails transiently", async () => {
    const addEpisode = createStubAddEpisodeWorkflow();
    const mockDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
        }),
      }),
    } as unknown as D1Database;

    const consumerEnv = {
      DB: mockDb,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    } as unknown as AppEnv;

    // Invalid message payload (missing episodeUuid) acks immediately without invoking workflow
    const invalidAcked: string[] = [];
    const invalidBatch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-invalid",
          attempts: 1,
          body: makeQueueParams({ episodeUuid: "" }),
          ack() {
            invalidAcked.push("m-invalid");
          },
          retry() {
            throw new Error("Should not retry invalid message");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const invalidSummary = await handleIngestQueueBatch(invalidBatch, consumerEnv);
    expect(invalidSummary).toEqual({
      total: 1,
      acked: 1,
      deduplicated: 0,
      rejected: 0,
      retried: 0,
    });
    expect(invalidAcked).toEqual(["m-invalid"]);
    expect(addEpisode.calls).toHaveLength(0);

    // Missing ADD_EPISODE_WORKFLOW binding retries with backoff
    const missingWfRetried: string[] = [];
    const validBatch = {
      queue: "flaregraph-ingest",
      messages: [
        {
          id: "m-missing-wf",
          attempts: 1,
          body: makeQueueParams({ episodeUuid: "ep-missing-wf", createdByKeyId: "fg-key-1" }),
          ack() {
            throw new Error("Should not ack missing workflow");
          },
          retry() {
            missingWfRetried.push("m-missing-wf");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const missingWfSummary = await handleIngestQueueBatch(validBatch, {
      ...consumerEnv,
      ADD_EPISODE_WORKFLOW: undefined as unknown as Workflow<AddEpisodeParams>,
    });
    expect(missingWfSummary).toEqual({
      total: 1,
      acked: 0,
      deduplicated: 0,
      rejected: 0,
      retried: 1,
    });
    expect(missingWfRetried).toEqual(["m-missing-wf"]);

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
          body: makeQueueParams({ episodeUuid: "ep-d1-down", createdByKeyId: "fg-key-1" }),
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
          body: makeQueueParams({ episodeUuid: "ep-503", createdByKeyId: "fg-key-1" }),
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

  it("acks messages missing tenantId or groupId without touching D1 or Workflows and keeps retry constants internal", async () => {
    const exportedKeys = new Set(Object.keys(ingestQueueModule));
    expect(exportedKeys.has("QUEUE_RETRY_BASE_DELAY_SECONDS")).toBe(false);
    expect(exportedKeys.has("QUEUE_RETRY_MAX_DELAY_SECONDS")).toBe(false);
    expect(exportedKeys.has("QUEUE_RETRY_JITTER_RATIO")).toBe(false);

    let dbPrepareCalls = 0;
    const addEpisode = createStubAddEpisodeWorkflow();
    const consumerEnv = {
      DB: {
        prepare() {
          dbPrepareCalls += 1;
          throw new Error("DB.prepare must not be called for invalid messages");
        },
      } as unknown as D1Database,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    } as unknown as AppEnv;

    const invalidCases = [
      { id: "m-empty-tenant", body: makeQueueParams({ tenantId: "" }) },
      { id: "m-ws-tenant", body: makeQueueParams({ tenantId: "   " }) },
      { id: "m-empty-group", body: makeQueueParams({ groupId: "" }) },
      { id: "m-ws-group", body: makeQueueParams({ groupId: "  " }) },
      {
        id: "m-missing-tenant",
        body: makeQueueParams({ tenantId: undefined as unknown as string }),
      },
      {
        id: "m-missing-group",
        body: makeQueueParams({ groupId: undefined as unknown as string }),
      },
    ];
    const acked: string[] = [];
    const batch = {
      queue: "flaregraph-ingest",
      messages: invalidCases.map(({ id, body }) => ({
        id,
        attempts: 1,
        body,
        ack() {
          acked.push(id);
        },
        retry() {
          throw new Error(`Should not retry invalid message ${id}`);
        },
      })),
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv);
    expect(summary).toEqual({
      total: invalidCases.length,
      acked: invalidCases.length,
      deduplicated: 0,
      rejected: 0,
      retried: 0,
    });
    expect(acked).toEqual(invalidCases.map((c) => c.id));
    expect(dbPrepareCalls).toBe(0);
    expect(addEpisode.calls).toHaveLength(0);
  });
});
