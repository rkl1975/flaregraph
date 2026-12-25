import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/types/env";
import type { AddEpisodeParams } from "../../src/types/workflows";
import { createTestHarness, restRequest, type TestHarness } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { seedEpisodeRow } from "../workflows/fixtures";

const baseEnv = env as unknown as TestAppEnv;

describe("src/services/episodes: single and batch secret scan and 409 conflict matrix", () => {
  let harness: TestHarness;
  let queuedMessages: AddEpisodeParams[] = [];
  let writeKey = "";

  const mockQueue = {
    async send(body: AddEpisodeParams): Promise<void> {
      queuedMessages.push(body);
    },
    async sendBatch(messages: Iterable<{ body: AddEpisodeParams }>): Promise<void> {
      for (const msg of messages) {
        queuedMessages.push(msg.body);
      }
    },
  } as unknown as Queue<AddEpisodeParams>;

  function testEnv(): AppEnv {
    return {
      ...harness.env,
      FEATURE_INGEST_QUEUE: "true",
      INGEST_QUEUE: mockQueue,
    };
  }

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({ baseEnv });
    queuedMessages = [];

    await seedTenant(baseEnv.DB, { id: "t-queue", name: "Queue Tenant" });
    const minted = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      label: "episodes-ingest-test",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });
    writeKey = minted.rawKey;
  });

  it("rejects the entire batch before enqueueing if any episode contains a secret", async () => {
    const { res, data } = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes/batch",
      {
        method: "POST",
        token: writeKey,
        body: {
          episodes: [
            { group_id: "personal", name: "Clean", episode_body: "Safe note." },
            {
              group_id: "personal",
              name: "Leaked",
              episode_body: `Secret AIzaSy${"A".repeat(35)}`,
            },
          ],
        },
      },
    );

    expect(res.status).toBe(400);
    expect(data.error).toBe("secret_detected");
    expect(queuedMessages).toHaveLength(0);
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
      const { res, data } = await restRequest<{ error: string }>(
        harness.app,
        testEnv(),
        "/v1/episodes",
        {
          method: "POST",
          token: writeKey,
          body: payload,
        },
      );
      expect(res.status).toBe(400);
      expect(data.error).toBe("secret_detected");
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
    const retryRes = await restRequest(harness.app, testEnv(), "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        uuid: existingUuid,
        group_id: "personal",
        name: "Retry",
        episode_body: "  Line 1  \r\n\r\n\r\nLine 2  ",
      },
    });
    expect(retryRes.res.status).toBe(202);
    expect(queuedMessages).toHaveLength(1);
    queuedMessages = [];

    // 2. Different normalized content returns 409 episode_conflict
    const conflictRes = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes",
      {
        method: "POST",
        token: writeKey,
        body: {
          uuid: existingUuid,
          group_id: "personal",
          name: "Conflict",
          episode_body: "Different content",
        },
      },
    );
    expect(conflictRes.res.status).toBe(409);
    expect(conflictRes.data.error).toBe("episode_conflict");

    // 3. Different group returns 409 episode_group_conflict
    const groupConflictRes = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes",
      {
        method: "POST",
        token: writeKey,
        body: {
          uuid: existingUuid,
          group_id: "work",
          name: "Group Conflict",
          episode_body: "Line 1\n\nLine 2",
        },
      },
    );
    expect(groupConflictRes.res.status).toBe(409);
    expect(groupConflictRes.data.error).toBe("episode_group_conflict");

    // 4. Intra-batch conflict (different content) -> 409 episode_conflict, nothing enqueued
    const batchContentConflict = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes/batch",
      {
        method: "POST",
        token: writeKey,
        body: {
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
        },
      },
    );
    expect(batchContentConflict.res.status).toBe(409);
    expect(batchContentConflict.data.error).toBe("episode_conflict");

    // 5. Intra-batch conflict (different group) -> 409 episode_group_conflict
    const batchGroupConflict = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes/batch",
      {
        method: "POST",
        token: writeKey,
        body: {
          episodes: [
            { uuid: "batch-dup-2", group_id: "personal", name: "First", episode_body: "Same" },
            { uuid: "batch-dup-2", group_id: "work", name: "Second", episode_body: "Same" },
          ],
        },
      },
    );
    expect(batchGroupConflict.res.status).toBe(409);
    expect(batchGroupConflict.data.error).toBe("episode_group_conflict");

    // 6. Intra-batch identical normalized content -> 202 allowed
    const batchIdempotent = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: writeKey,
      body: {
        episodes: [
          { uuid: "batch-same-1", group_id: "personal", name: "First", episode_body: "Hello" },
          { uuid: "batch-same-1", group_id: "personal", name: "Second", episode_body: "  Hello " },
        ],
      },
    });
    expect(batchIdempotent.res.status).toBe(202);
    queuedMessages = [];

    // 7. Multi-tenant bootstrap batch: same UUID across different tenants is allowed
    const multiTenantOk = await restRequest(harness.app, testEnv(), "/v1/episodes/batch", {
      method: "POST",
      token: baseEnv.BOOTSTRAP_ADMIN_TOKEN,
      body: {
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
      },
    });
    expect(multiTenantOk.res.status).toBe(202);
    expect(queuedMessages).toHaveLength(2);
    queuedMessages = [];

    // 8. Multi-tenant bootstrap batch: same UUID + same tenant + different content -> 409
    const multiTenantConflict = await restRequest<{ error: string }>(
      harness.app,
      testEnv(),
      "/v1/episodes/batch",
      {
        method: "POST",
        token: baseEnv.BOOTSTRAP_ADMIN_TOKEN,
        body: {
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
        },
      },
    );
    expect(multiTenantConflict.res.status).toBe(409);
    expect(multiTenantConflict.data.error).toBe("episode_conflict");
    expect(queuedMessages).toHaveLength(0);
  });
});
