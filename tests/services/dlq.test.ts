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

  it("hydrates authoritative episode content on replay when DLQ payload was redacted, and refuses replay if missing", async () => {
    const adminKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });

    const epUuid = "ep-dlq-hydrated";
    const rawContent = "Set password: hunter2 in staging";
    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES ('t-queue', ?, 'personal', 'Hydrated Ep', 'text', ?, 'sha-hydrated', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(epUuid, rawContent)
      .run();

    const dlqWithRow = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-redacted-1",
      episodeUuid: epUuid,
      stepName: "extract-entities-and-facts",
      error: new Error("Transient extraction error"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: epUuid,
        name: "Hydrated Ep",
        source: "text",
        content: rawContent,
        referenceTime: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(dlqWithRow.payload).toContain("[REDACTED]");

    const addEpisode = createStubAddEpisodeWorkflow({ idPrefix: "wf-replay" });
    const hydratedRes = await restRequest(
      harness.app,
      {
        ...harness.env,
        FEATURE_INGEST_QUEUE: "true",
        ADD_EPISODE_WORKFLOW: addEpisode.workflow,
      },
      `/v1/admin/dlq/${dlqWithRow.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(hydratedRes.res.status).toBe(202);
    expect(addEpisode.calls[0]?.params?.content).toBe(rawContent);

    // No episode row + redacted content -> 409 dlq_payload_redacted and row stays unclaimed
    const dlqNoRow = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-redacted-2",
      episodeUuid: "ep-missing-source",
      stepName: "persist-episode",
      error: new Error("Failed before persist"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: "ep-missing-source",
        name: "Missing Source Ep",
        source: "text",
        content: rawContent,
        referenceTime: "2026-01-01T00:00:00.000Z",
      },
    });
    const refusedRes = await restRequest<{ error: string }>(
      harness.app,
      {
        ...harness.env,
        FEATURE_INGEST_QUEUE: "true",
        ADD_EPISODE_WORKFLOW: addEpisode.workflow,
      },
      `/v1/admin/dlq/${dlqNoRow.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(refusedRes.res.status).toBe(409);
    expect(refusedRes.data.error).toBe("dlq_payload_redacted");
    expect(addEpisode.calls).toHaveLength(1);

    const stillPending = await baseEnv.DB.prepare(
      "SELECT replayed_at FROM ingestion_dlq WHERE tenant_id = 't-queue' AND id = ?",
    )
      .bind(dlqNoRow.id)
      .first<{ replayed_at: number | null }>();
    expect(stillPending?.replayed_at).toBeNull();
  });

  it("rejects redacted secondary fields (missing episode), redacted type hints (even with episode), and invalid type hints", async () => {
    const adminKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });
    const addEpisode = createStubAddEpisodeWorkflow({ idPrefix: "wf-replay" });
    const envWithWf = {
      ...harness.env,
      FEATURE_INGEST_QUEUE: "true",
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    };

    // 1. Missing episode row + redacted agentId -> 409 dlq_payload_redacted
    const dlqRedactedAgent = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-sec-agent",
      episodeUuid: "ep-missing-agent",
      stepName: "persist-episode",
      error: new Error("Failed before persist"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: "ep-missing-agent",
        name: "Clean Name",
        source: "text",
        content: "Clean body text",
        agentId: "bot password: secret",
        referenceTime: "2026-01-01T00:00:00.000Z",
      },
    });
    const agentRes = await restRequest<{ error: string }>(
      harness.app,
      envWithWf,
      `/v1/admin/dlq/${dlqRedactedAgent.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(agentRes.res.status).toBe(409);
    expect(agentRes.data.error).toBe("dlq_payload_redacted");

    // 1b. Missing episode row + redacted createdByKeyId -> 409 dlq_payload_redacted
    const dlqRedactedKeyId = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-sec-keyid",
      episodeUuid: "ep-missing-keyid",
      stepName: "persist-episode",
      error: new Error("Failed before persist"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: "ep-missing-keyid",
        name: "Clean Name",
        source: "text",
        content: "Clean body text",
        createdByKeyId: "token: secretval",
        referenceTime: "2026-01-01T00:00:00.000Z",
      },
    });
    const keyIdRes = await restRequest<{ error: string }>(
      harness.app,
      envWithWf,
      `/v1/admin/dlq/${dlqRedactedKeyId.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(keyIdRes.res.status).toBe(409);
    expect(keyIdRes.data.error).toBe("dlq_payload_redacted");

    // 2. Authoritative episode EXISTS, but entityTypes key "token" was redacted -> 409 dlq_payload_redacted
    const epUuid = "ep-with-redacted-hints";
    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES ('t-queue', ?, 'personal', 'Clean Ep', 'text', 'Clean content', 'sha-hints', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(epUuid)
      .run();
    const dlqRedactedHints = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-sec-hints",
      episodeUuid: epUuid,
      stepName: "extract-entities-and-facts",
      error: new Error("Transient extraction error"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: epUuid,
        name: "Clean Ep",
        source: "text",
        content: "Clean content",
        referenceTime: "2026-01-01T00:00:00.000Z",
        entityTypes: { token: "OAuth token" },
      },
    });
    const hintsRes = await restRequest<{ error: string }>(
      harness.app,
      envWithWf,
      `/v1/admin/dlq/${dlqRedactedHints.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(hintsRes.res.status).toBe(409);
    expect(hintsRes.data.error).toBe("dlq_payload_redacted");

    // 3. Invalid nested entityTypes in raw DLQ payload -> 409 dlq_payload_invalid
    const dlqInvalidHints = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-bad-hints",
      episodeUuid: epUuid,
      stepName: "extract-entities-and-facts",
      error: new Error("Transient extraction error"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: epUuid,
        name: "Clean Ep",
        source: "text",
        content: "Clean content",
        referenceTime: "2026-01-01T00:00:00.000Z",
        entityTypes: { Person: { nested: true } },
      },
    });
    const badHintsRes = await restRequest<{ error: string }>(
      harness.app,
      envWithWf,
      `/v1/admin/dlq/${dlqInvalidHints.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(badHintsRes.res.status).toBe(409);
    expect(badHintsRes.data.error).toBe("dlq_payload_invalid");
    expect(addEpisode.calls).toHaveLength(0);

    // 4. Clean secondary fields and valid entityTypes -> 202
    const dlqValid = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-valid-hints",
      episodeUuid: epUuid,
      stepName: "extract-entities-and-facts",
      error: new Error("Transient extraction error"),
      payload: {
        tenantId: "t-queue",
        groupId: "personal",
        episodeUuid: epUuid,
        name: "Clean Ep",
        source: "text",
        content: "Clean content",
        agentId: "agent-1",
        referenceTime: "2026-01-01T00:00:00.000Z",
        entityTypes: { Person: "Human individual", Active: true },
      },
    });
    const okRes = await restRequest(harness.app, envWithWf, `/v1/admin/dlq/${dlqValid.id}/replay`, {
      method: "POST",
      token: adminKey.rawKey,
    });
    expect(okRes.res.status).toBe(202);
    expect(addEpisode.calls).toHaveLength(1);
    expect(addEpisode.calls[0]?.params?.entityTypes).toEqual({
      Person: "Human individual",
      Active: true,
    });
  });

  it("treats an unauthorized-group episode like a missing one and keeps 409 for authorized cross-group conflicts (SEC-014, SEC-017)", async () => {
    const epUuid = "ep-cross-group-leak";
    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES ('t-queue', ?, 'secret-group-b', 'Existing', 'text', 'Body', 'sha-b', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
      .bind(epUuid)
      .run();

    const recordEntry = (workflowId: string, episodeUuid: string) =>
      recordIngestionDlq(baseEnv.DB, {
        tenantId: "t-queue",
        groupId: "group-a",
        workflowId,
        episodeUuid,
        stepName: "persist-episode",
        error: new Error("Conflict"),
        payload: {
          tenantId: "t-queue",
          groupId: "group-a",
          episodeUuid,
          name: "Replay",
          source: "text",
          content: "Body",
          referenceTime: "2026-01-01T00:00:00.000Z",
        },
      });
    const crossGroupEntry = await recordEntry("wf-cross-group", epUuid);
    const missingEntry = await recordEntry("wf-missing", "ep-does-not-exist");

    const restrictedAdmin = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: ["group-a"],
    });
    const unrestrictedAdmin = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });
    const addEpisode = createStubAddEpisodeWorkflow();
    const envWithWf = {
      ...baseEnv,
      ADD_EPISODE_WORKFLOW: addEpisode.workflow,
    };
    const replay = (id: string, token: string) =>
      restRequest<{ error?: string; status?: string; group_id?: string }>(
        harness.app,
        envWithWf,
        `/v1/admin/dlq/${id}/replay`,
        { method: "POST", token },
      );

    const unrestrictedRes = await replay(crossGroupEntry.id, unrestrictedAdmin.rawKey);
    expect(unrestrictedRes.res.status).toBe(409);
    expect(unrestrictedRes.data.error).toBe("episode_group_conflict");

    const restrictedRes = await replay(crossGroupEntry.id, restrictedAdmin.rawKey);
    const missingRes = await replay(missingEntry.id, restrictedAdmin.rawKey);
    expect(restrictedRes.res.status).toBe(missingRes.res.status);
    expect(restrictedRes.res.status).toBe(202);
    expect(Object.keys(restrictedRes.data).sort()).toEqual(Object.keys(missingRes.data).sort());
    expect(restrictedRes.data.group_id).toBe("group-a");
    expect(JSON.stringify(restrictedRes.data)).not.toContain("secret-group-b");
    expect(addEpisode.calls.map((call) => call.params?.groupId)).toEqual(["group-a", "group-a"]);
  });

  it("rejects reconstructed replay payloads that fail episode schema rules before claiming (SEC-011)", async () => {
    const adminKey = await mintTestKey(baseEnv, {
      tenantId: "t-queue",
      scopes: ["admin"],
      allowedGroupIds: null,
    });
    const addEpisode = createStubAddEpisodeWorkflow();
    const envWithWf = { ...baseEnv, ADD_EPISODE_WORKFLOW: addEpisode.workflow };
    const validPayload = {
      tenantId: "t-queue",
      groupId: "personal",
      name: "Replay",
      source: "text",
      content: "Body",
      referenceTime: "2026-01-01T00:00:00.000Z",
    };
    const invalidPayloads: Array<Record<string, unknown>> = [
      { source: "html" },
      { referenceTime: "not-a-timestamp" },
      { referenceTime: "2999-01-01T00:00:00.000Z" },
      { name: "n".repeat(513) },
      { content: "c".repeat(32_769) },
      { sourceDescription: "d".repeat(513) },
      { saga: "s".repeat(513) },
      { agentId: "a".repeat(129) },
      { sagaPreviousEpisodeUuid: "p".repeat(129) },
      { createdByKeyId: "k".repeat(129) },
      { source: "json", content: "{not json" },
    ];

    for (const [index, override] of invalidPayloads.entries()) {
      const episodeUuid = `ep-invalid-${index}`;
      const entry = await recordIngestionDlq(baseEnv.DB, {
        tenantId: "t-queue",
        groupId: "personal",
        workflowId: `wf-invalid-${index}`,
        episodeUuid,
        stepName: "persist-episode",
        error: new Error("failure"),
        payload: { ...validPayload, episodeUuid, ...override },
      });
      const { res, data } = await restRequest<{ error: string; message: string }>(
        harness.app,
        envWithWf,
        `/v1/admin/dlq/${entry.id}/replay`,
        { method: "POST", token: adminKey.rawKey },
      );
      expect(res.status, JSON.stringify(override).slice(0, 80)).toBe(409);
      expect(data.error).toBe("dlq_payload_invalid");
      expect(data.message.length).toBeLessThan(200);

      const row = await baseEnv.DB.prepare(
        "SELECT replayed_at FROM ingestion_dlq WHERE tenant_id = ? AND id = ?",
      )
        .bind("t-queue", entry.id)
        .first<{ replayed_at: number | null }>();
      expect(row?.replayed_at).toBeNull();
    }
    expect(addEpisode.calls).toHaveLength(0);

    const validEntry = await recordIngestionDlq(baseEnv.DB, {
      tenantId: "t-queue",
      groupId: "personal",
      workflowId: "wf-valid",
      episodeUuid: "ep-valid",
      stepName: "persist-episode",
      error: new Error("failure"),
      payload: { ...validPayload, episodeUuid: "ep-valid", referenceTime: "2026-01-01T00:00:00Z" },
    });
    const okRes = await restRequest(
      harness.app,
      envWithWf,
      `/v1/admin/dlq/${validEntry.id}/replay`,
      { method: "POST", token: adminKey.rawKey },
    );
    expect(okRes.res.status).toBe(202);
    expect(addEpisode.calls).toHaveLength(1);
    expect(addEpisode.calls[0]?.params?.referenceTime).toBe("2026-01-01T00:00:00.000Z");
  });
});
