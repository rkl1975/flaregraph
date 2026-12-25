import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimDlqEntryForReplay, listIngestionDlq, recordIngestionDlq } from "../../src/db/dlq";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const testEnv = env as unknown as TestAppEnv;

describe("src/db/dlq: recordIngestionDlq, listIngestionDlq, and claimDlqEntryForReplay", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: "tenant-a", name: "Tenant A" });
    await seedTenant(testEnv.DB, { id: "tenant-b", name: "Tenant B" });
  });

  it("redacts object keys and bearer strings in recordIngestionDlq", async () => {
    const rawApiKey = ["fg", "0123456789abcdef", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abc"].join(
      "_",
    );
    const rawBearer = `${"Bear" + "er"} ${"super-secret-jwt-token.12345"}`;
    const rawGoogleKey = `AIza${"SySecretGoogleApiKey1234567890"}`;

    const entry = await recordIngestionDlq(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "dlq-group",
      workflowId: "wf-direct-002",
      stepName: "resolve-and-invalidate-edges-batch-0",
      error: new Error(`Failed auth: ${rawBearer}`),
      payload: {
        headers: {
          "x-goog-api-key": rawGoogleKey,
          authorization: rawBearer,
        },
        nested: {
          token: rawApiKey,
        },
      },
      nowMs: 1700000000100,
    });

    expect(entry.error_message).not.toContain("super-secret-jwt-token");
    expect(entry.error_message).toContain(`${"Bear" + "er"} [REDACTED]`);

    const parsedPayload = JSON.parse(entry.payload) as {
      headers: Record<string, string>;
      nested: Record<string, string>;
    };
    expect(parsedPayload.headers["x-goog-api-key"]).toBe("[REDACTED]");
    expect(parsedPayload.headers.authorization).toBe("[REDACTED]");
    expect(parsedPayload.nested.token).toBe("[REDACTED]");
  });

  it("prevents cross-tenant and concurrent double-replay in claimDlqEntryForReplay and filters listIngestionDlq", async () => {
    const firstEntry = await recordIngestionDlq(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "dlq-group",
      workflowId: "wf-claim-001",
      episodeUuid: "60000000-0000-0000-0000-000000000001",
      stepName: "extract-entities-and-facts",
      error: new Error("Transient extraction timeout"),
      payload: { episodeUuid: "60000000-0000-0000-0000-000000000001" },
      nowMs: 1700000000050,
    });
    const secondEntry = await recordIngestionDlq(testEnv.DB, {
      tenantId: "tenant-a",
      groupId: "dlq-group",
      workflowId: "wf-claim-002",
      stepName: "resolve-and-invalidate-edges-batch-0",
      error: new Error("Upstream rate limit"),
      payload: { step: "edges" },
      nowMs: 1700000000100,
    });

    // Cross-tenant claim MUST fail (return null)
    const wrongTenantClaim = await claimDlqEntryForReplay(
      testEnv.DB,
      "tenant-b",
      firstEntry.id,
      1700000000200,
    );
    expect(wrongTenantClaim).toBeNull();

    // Concurrent replay claims: only ONE wins atomically
    const [claim1, claim2] = await Promise.all([
      claimDlqEntryForReplay(testEnv.DB, "tenant-a", firstEntry.id, 1700000000300),
      claimDlqEntryForReplay(testEnv.DB, "tenant-a", firstEntry.id, 1700000000400),
    ]);
    const winners = [claim1, claim2].filter((c) => c !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.replayed_at).not.toBeNull();

    // Subsequent claim after already replayed MUST return null
    const thirdClaim = await claimDlqEntryForReplay(
      testEnv.DB,
      "tenant-a",
      firstEntry.id,
      1700000000500,
    );
    expect(thirdClaim).toBeNull();

    // Replayed item is excluded by default from listIngestionDlq, included when includeReplayed=true
    const pendingAfterReplay = await listIngestionDlq(testEnv.DB, "tenant-a", {
      groupIds: ["dlq-group"],
    });
    expect(pendingAfterReplay.map((e) => e.id)).toEqual([secondEntry.id]);

    const allAfterReplay = await listIngestionDlq(testEnv.DB, "tenant-a", {
      groupIds: ["dlq-group"],
      includeReplayed: true,
    });
    expect(allAfterReplay).toHaveLength(2);
    expect(allAfterReplay.map((e) => e.id)).toEqual([secondEntry.id, firstEntry.id]);

    // Empty group filter returns empty array; tenant-b sees none of tenant-a's rows
    expect(await listIngestionDlq(testEnv.DB, "tenant-a", { groupIds: [] })).toEqual([]);
    expect(await listIngestionDlq(testEnv.DB, "tenant-b", { includeReplayed: true })).toEqual([]);
  });

  it("rejects cross-tenant and cross-group DLQ id collisions and resets replayed_at on same-owner upsert", async () => {
    const initial = await recordIngestionDlq(testEnv.DB, {
      id: "dlq-shared-id",
      tenantId: "tenant-a",
      groupId: "group-a",
      workflowId: "wf-1",
      stepName: "step-1",
      error: new Error("first failure"),
      payload: { attempt: 1 },
      nowMs: 1700000001000,
    });
    expect(initial.replayed_at).toBeNull();

    // Cross-tenant collision with the same id must fail with 409 dlq_id_conflict
    await expect(
      recordIngestionDlq(testEnv.DB, {
        id: "dlq-shared-id",
        tenantId: "tenant-b",
        groupId: "group-b",
        workflowId: "wf-2",
        stepName: "step-2",
        error: new Error("attacker overwrite"),
        payload: { attempt: 2 },
        nowMs: 1700000002000,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dlq_id_conflict" });

    // Same-tenant cross-group collision with the same id must also fail with 409 dlq_id_conflict
    await expect(
      recordIngestionDlq(testEnv.DB, {
        id: "dlq-shared-id",
        tenantId: "tenant-a",
        groupId: "group-b",
        workflowId: "wf-2b",
        stepName: "step-2b",
        error: new Error("cross-group overwrite"),
        payload: { attempt: 2 },
        nowMs: 1700000002500,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dlq_id_conflict" });

    // Confirm tenant-a's row was untouched
    const [afterConflict] = await listIngestionDlq(testEnv.DB, "tenant-a", {
      includeReplayed: true,
    });
    expect(afterConflict?.tenant_id).toBe("tenant-a");
    expect(afterConflict?.group_id).toBe("group-a");
    expect(afterConflict?.step_name).toBe("step-1");
    expect(afterConflict?.error_message).toBe("first failure");

    // Claim for replay, then upsert again for the same tenant+group: replayed_at resets to NULL
    const claimed = await claimDlqEntryForReplay(
      testEnv.DB,
      "tenant-a",
      "dlq-shared-id",
      1700000003000,
    );
    expect(claimed?.replayed_at).toBe(1700000003000);

    const updatedAfterReplay = await recordIngestionDlq(testEnv.DB, {
      id: "dlq-shared-id",
      tenantId: "tenant-a",
      groupId: "group-a",
      workflowId: "wf-1",
      stepName: "step-1-retry",
      error: new Error("second failure"),
      payload: { attempt: 2 },
      nowMs: 1700000004000,
    });
    expect(updatedAfterReplay.replayed_at).toBeNull();
    expect(updatedAfterReplay.created_at).toBe(1700000001000);
    expect(updatedAfterReplay.step_name).toBe("step-1-retry");
    expect(updatedAfterReplay.error_message).toBe("second failure");

    // Re-opened row appears in the default pending list and can be claimed again
    const pending = await listIngestionDlq(testEnv.DB, "tenant-a", { groupIds: ["group-a"] });
    expect(pending.map((row) => row.id)).toEqual(["dlq-shared-id"]);
  });
});
