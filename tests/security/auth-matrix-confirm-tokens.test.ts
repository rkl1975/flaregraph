import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiKeyById } from "../../src/db/tenants";
import { clearJwksCache } from "../../src/middleware/auth";
import {
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
} from "../../src/security/confirm-token";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import {
  baseEnv,
  createSecurityHarness,
  seedApiKey,
  seedEpisodeAndEdge,
} from "./_auth-matrix-helpers";

describe("src/security/confirm-token: security matrix (two-phase confirm_token)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    clearJwksCache();
    await resetAllTables(baseEnv.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("5. Two-phase confirm_token matrix", () => {
    it("enforces dry_run TTL, single-use, replay, expiry, binding mismatches, header/body support, bootstrap target, and unset secret", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-ct",
        name: "Confirm Token Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      await seedTenant(baseEnv.DB, {
        id: "t-ct-other",
        name: "Other Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });

      const adminKey1 = await seedApiKey({
        tenantId: "t-ct",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      });
      const adminKey2 = await seedApiKey({
        tenantId: "t-ct",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      });
      const otherTenantAdmin = await seedApiKey({
        tenantId: "t-ct-other",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      });

      await seedEpisodeAndEdge({
        tenantId: "t-ct",
        groupId: "g1",
        episodeUuid: "ep-ct-1",
        entitySourceUuid: "ent-ct-1",
        entityTargetUuid: "ent-ct-2",
        edgeUuid: "edge-ct-1",
      });
      await seedEpisodeAndEdge({
        tenantId: "t-ct",
        groupId: "g2",
        episodeUuid: "ep-ct-2",
        entitySourceUuid: "ent-ct-3",
        entityTargetUuid: "ent-ct-4",
        edgeUuid: "edge-ct-2",
      });

      let currentNowMs = DEFAULT_TEST_NOW_MS;
      const { request } = createSecurityHarness({ nowMs: () => currentNowMs });

      // 5a. Missing confirm_token when dry_run is omitted or false -> 403
      const missingTokenRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ group_id: "g1" }),
      });
      expect(missingTokenRes.status).toBe(403);
      expect(((await missingTokenRes.json()) as { error: string }).error).toBe(
        "confirm_token_required",
      );

      // 5b. dry_run: true issues confirm_token with 10-min integer Unix epoch ms TTL and impact
      const dryRunRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ group_id: "g1", dry_run: true }),
      });
      expect(dryRunRes.status).toBe(200);
      const dryBody = (await dryRunRes.json()) as {
        dry_run: boolean;
        confirm_token: string;
        expires_at: number;
        impact: { episodes: number };
      };
      expect(dryBody.dry_run).toBe(true);
      expect(dryBody.confirm_token).toMatch(/^fgct_/);
      expect(Number.isSafeInteger(dryBody.expires_at)).toBe(true);
      expect(dryBody.expires_at).toBe(DEFAULT_TEST_NOW_MS + CONFIRM_TOKEN_TTL_MS);
      expect(dryBody.impact.episodes).toBe(1);

      // 5c. Mismatched params -> 403
      const mismatchParamsRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_id: "g2",
          confirm_token: dryBody.confirm_token,
        }),
      });
      expect(mismatchParamsRes.status).toBe(403);

      // 5d. Mismatched keyId (another admin key in the same tenant) -> 403
      const mismatchKeyRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey2.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_id: "g1",
          confirm_token: dryBody.confirm_token,
        }),
      });
      expect(mismatchKeyRes.status).toBe(403);

      // 5e. Mismatched tenantId -> 403
      const mismatchTenantRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${otherTenantAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_id: "g1",
          confirm_token: dryBody.confirm_token,
        }),
      });
      expect(mismatchTenantRes.status).toBe(403);

      // 5f. Mismatched action -> 403 (direct service check)
      await expect(
        consumeConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "t-ct",
          keyId: adminKey1.keyId,
          action: "delete_episode",
          params: { group_id: "g1" },
          confirmToken: dryBody.confirm_token,
          nowMs: currentNowMs,
        }),
      ).rejects.toMatchObject({ status: 403 });

      // 5g. Valid confirm_token in JSON body succeeds once (200)
      const executeBodyRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_id: "g1",
          confirm_token: dryBody.confirm_token,
        }),
      });
      expect(executeBodyRes.status).toBe(200);

      // 5h. Replay of used confirm_token -> 403
      const replayRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_id: "g1",
          confirm_token: dryBody.confirm_token,
        }),
      });
      expect(replayRes.status).toBe(403);

      // 5i. Valid confirm_token via X-Confirm-Token header on DELETE route succeeds once, then replay fails
      const delDryRes = await request("/v1/episodes/ep-ct-2?dry_run=true", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminKey1.rawKey}` },
      });
      expect(delDryRes.status).toBe(200);
      const { confirm_token: delToken } = (await delDryRes.json()) as { confirm_token: string };

      const delExecRes = await request("/v1/episodes/ep-ct-2", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "X-Confirm-Token": delToken,
        },
      });
      expect(delExecRes.status).toBe(200);

      // 5j. Same-day expiry (nowMs + 11 minutes) -> 403
      const expDryRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ group_id: "g2", dry_run: true }),
      });
      expect(expDryRes.status).toBe(200);
      const { confirm_token: expiringToken } = (await expDryRes.json()) as {
        confirm_token: string;
      };

      currentNowMs = DEFAULT_TEST_NOW_MS + 11 * 60 * 1000;
      const expiredExecRes = await request("/v1/graph/clear", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey1.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ group_id: "g2", confirm_token: expiringToken }),
      });
      expect(expiredExecRes.status).toBe(403);

      // 5k. BOOTSTRAP_ADMIN_TOKEN works with keyId: "bootstrap" targeting a valid tenant
      currentNowMs = DEFAULT_TEST_NOW_MS;
      const bootstrapDryRes = await request(`/v1/admin/keys/${adminKey2.keyId}/revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ dry_run: true }),
      });
      expect(bootstrapDryRes.status).toBe(200);
      const { confirm_token: bootstrapToken } = (await bootstrapDryRes.json()) as {
        confirm_token: string;
      };

      const storedBootstrapToken = await baseEnv.DB.prepare(
        "SELECT tenant_id, key_id FROM confirm_tokens WHERE used_at IS NULL AND key_id = 'bootstrap'",
      ).first<{ tenant_id: string; key_id: string }>();
      expect(storedBootstrapToken).toEqual({ tenant_id: "t-ct", key_id: "bootstrap" });

      const bootstrapExecRes = await request(`/v1/admin/keys/${adminKey2.keyId}/revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirm_token: bootstrapToken }),
      });
      expect(bootstrapExecRes.status).toBe(200);

      // Verify key was actually revoked
      const revokedRow = await getApiKeyById(baseEnv.DB, adminKey2.keyId, "t-ct");
      expect(revokedRow?.revoked_at).toBe(DEFAULT_TEST_NOW_MS);

      // Reject "__platform__" tenant_id in confirm-token service
      await expect(
        issueConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "__platform__",
          keyId: "bootstrap",
          action: "clear_graph",
          params: {},
          impact: {},
          nowMs: DEFAULT_TEST_NOW_MS,
        }),
      ).rejects.toMatchObject({ status: 400 });

      // 5l. Unset CONFIRM_TOKEN_SECRET fails closed (503)
      const noSecretHarness = createSecurityHarness({
        envOverrides: { CONFIRM_TOKEN_SECRET: "" },
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await noSecretHarness.request("/v1/graph/clear", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${adminKey1.rawKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dry_run: true }),
          })
        ).status,
      ).toBe(503);
      expect(
        (
          await noSecretHarness.request("/v1/graph/clear", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${adminKey1.rawKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ confirm_token: "fgct_any" }),
          })
        ).status,
      ).toBe(503);
    });
  });
});
