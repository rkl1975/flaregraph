import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createMockAIProviders } from "../src/ai/provider";
import { generateApiKey } from "../src/auth/keys";
import { createTenant, insertApiKey } from "../src/db/tenants";
import { createApp } from "../src/index";
import type { AppEnv } from "../src/types/env";
import { MockVectorize } from "../src/vector/mock";
import type { AddEpisodeParams } from "../src/workflows/add-episode";
import {
  computeRetryDelaySeconds,
  deriveIngestWorkflowId,
  handleIngestQueueBatch,
} from "../src/workflows/ingest-queue";

const baseEnv = env as unknown as AppEnv;

describe("Cloudflare Ingest Queue (250-message burst, batch endpoint, idempotency, backoff)", () => {
  let vectorize = new MockVectorize();
  const mockAi = createMockAIProviders();
  let queuedMessages: AddEpisodeParams[] = [];
  let sendBatchCallSizes: number[] = [];
  let writeKey = "";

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

  beforeEach(async () => {
    await applyD1Migrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS ?? []);
    await baseEnv.DB.prepare("DELETE FROM tenants").run();
    vectorize = new MockVectorize();
    queuedMessages = [];
    sendBatchCallSizes = [];

    await createTenant(baseEnv.DB, { id: "t-queue", name: "Queue Tenant" });
    const generated = await generateApiKey(baseEnv.API_KEY_PEPPER);
    await insertApiKey(baseEnv.DB, {
      id: generated.keyId,
      tenantId: "t-queue",
      keyHash: generated.keyHash,
      label: "queue-test",
      scopes: ["read", "write"],
      allowedGroupIds: null,
      createdAt: Date.now(),
      expiresAt: null,
    });
    writeKey = generated.rawKey;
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
          body: { tenantId: "t-queue", groupId: "personal", episodeUuid: "ep-dup" },
          ack() {
            acked.push("m-dup");
          },
          retry() {},
        },
        {
          id: "m-fail",
          attempts: 3,
          body: { tenantId: "t-queue", groupId: "personal", episodeUuid: "ep-fail" },
          ack() {},
          retry(opts?: { delaySeconds?: number }) {
            retried.push({ id: "m-fail", delaySeconds: opts?.delaySeconds });
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv, { jitterFn: () => 0 });
    expect(summary).toEqual({ total: 2, acked: 1, deduplicated: 1, retried: 1 });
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
          body: { tenantId: "tenant-a", groupId: "personal", episodeUuid: "ep:shared/1" },
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        },
        {
          id: "m-b",
          attempts: 1,
          body: { tenantId: "tenant-b", groupId: "personal", episodeUuid: "ep:shared/1" },
          ack() {},
          retry() {
            throw new Error("Unexpected retry");
          },
        },
      ],
    } as unknown as MessageBatch<AddEpisodeParams>;

    const summary = await handleIngestQueueBatch(batch, consumerEnv);
    expect(summary).toEqual({ total: 2, acked: 2, deduplicated: 0, retried: 0 });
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
});
