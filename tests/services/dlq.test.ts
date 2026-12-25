import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordIngestionDlq } from "../../src/db/dlq";
import { createTestHarness, restRequest, type TestHarness } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { createStubAddEpisodeWorkflow } from "../helpers/pure";

const baseEnv = env as unknown as TestAppEnv;

describe("src/services/dlq: replay authorization hardening", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({ baseEnv });
    await seedTenant(baseEnv.DB, { id: "t-queue", name: "Queue Tenant" });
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

    const addEpisode = createStubAddEpisodeWorkflow({ idPrefix: "wf-replay" });
    const { res } = await restRequest(
      harness.app,
      {
        ...harness.env,
        FEATURE_INGEST_QUEUE: "true",
        ADD_EPISODE_WORKFLOW: addEpisode.workflow,
      },
      `/v1/admin/dlq/${dlqEntry.id}/replay`,
      {
        method: "POST",
        token: adminKey.rawKey,
      },
    );

    expect(res.status).toBe(202);
    expect(addEpisode.calls).toHaveLength(1);
    expect(addEpisode.calls[0]?.params?.createdByKeyId).toBe("original-revoked-key");
    expect(addEpisode.calls[0]?.params?.authorizedByKeyId).toBe(adminKey.keyId);
  });
});
