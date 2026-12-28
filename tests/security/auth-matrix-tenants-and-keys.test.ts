import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateApiKey, verifyApiKey } from "../../src/auth/keys";
import type { AuthContext } from "../../src/auth/types";
import { getEdgeWithGroupCheck, getEpisodeWithGroupCheck } from "../../src/db/scoped-records";
import { createKeyService } from "../../src/services/admin";
import type { ServiceRuntimeDeps } from "../../src/services/runtime";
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

describe("src/auth + src/middleware/auth: security matrix (cross-tenant isolation, scopes, API key lifecycle)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Cross-tenant isolation", () => {
    it("prevents Tenant A from querying, mutating, overwriting, or minting keys for Tenant B", async () => {
      await seedTenant(baseEnv.DB, {
        id: "tenant-a",
        name: "Tenant A",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      await seedTenant(baseEnv.DB, {
        id: "tenant-b",
        name: "Tenant B",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });

      const tenantAAdmin = await seedApiKey({
        tenantId: "tenant-a",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      });
      const tenantBAdmin = await seedApiKey({
        tenantId: "tenant-b",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      });

      await seedEpisodeAndEdge({
        tenantId: "tenant-a",
        groupId: "g1",
        episodeUuid: "ep-a-1",
        entitySourceUuid: "ent-a-1",
        entityTargetUuid: "ent-a-2",
        edgeUuid: "edge-a-1",
      });
      await seedEpisodeAndEdge({
        tenantId: "tenant-b",
        groupId: "g1",
        episodeUuid: "ep-b-1",
        entitySourceUuid: "ent-b-1",
        entityTargetUuid: "ent-b-2",
        edgeUuid: "edge-b-1",
        content: "Tenant B confidential secret content",
      });

      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      // 1a. Tenant A listing episodes returns only Tenant A's records
      const listRes = await request("/v1/episodes", {
        headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        episodes: Array<{ tenant_id: string; uuid: string }>;
      };
      expect(listJson.episodes).toHaveLength(1);
      expect(listJson.episodes[0]?.uuid).toBe("ep-a-1");
      expect(listJson.episodes[0]?.tenant_id).toBe("tenant-a");

      // 1b. Tenant A specifying tenant_id=tenant-b on read/write/delete is rejected with 403
      const crossListRes = await request("/v1/episodes?tenant_id=tenant-b", {
        headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
      });
      expect(crossListRes.status).toBe(403);

      // 1c. UUID-only lookup for Tenant B's episode/edge returns 404 (zero Tenant B leakage)
      const uuidEpRes = await request("/v1/episodes/ep-b-1", {
        headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
      });
      expect(uuidEpRes.status).toBe(404);

      const uuidEdgeRes = await request("/v1/edges/edge-b-1", {
        headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
      });
      expect(uuidEdgeRes.status).toBe(404);

      // 1d. Direct repository UUID-only checks also return null / 403
      const authA: AuthContext = {
        kind: "api_key",
        tenantId: "tenant-a",
        keyId: tenantAAdmin.keyId,
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      };
      expect(await getEpisodeWithGroupCheck(baseEnv.DB, authA, "ep-b-1")).toBeNull();
      expect(await getEdgeWithGroupCheck(baseEnv.DB, authA, "edge-b-1")).toBeNull();
      await expect(
        getEpisodeWithGroupCheck(baseEnv.DB, authA, "ep-b-1", "tenant-b"),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        getEdgeWithGroupCheck(baseEnv.DB, authA, "edge-b-1", "tenant-b"),
      ).rejects.toMatchObject({ status: 403 });

      // 1e. Tenant A attempting to delete Tenant B's episode (UUID-only or explicit tenant_id) fails
      const crossDelDry = await request("/v1/episodes/ep-b-1?dry_run=true", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
      });
      expect(crossDelDry.status).toBe(404);

      const crossDelExplicit = await request(
        "/v1/episodes/ep-b-1?tenant_id=tenant-b&dry_run=true",
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tenantAAdmin.rawKey}` },
        },
      );
      expect(crossDelExplicit.status).toBe(403);

      // 1f. Tenant A writing with Tenant B's UUID writes only into (tenant-a, ep-b-1); Tenant B's row is untouched
      const overwriteAttempt = await request("/v1/episodes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantAAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          uuid: "ep-b-1",
          group_id: "g1",
          name: "Tenant A Overwrite Attempt",
          content: "Tenant A data",
        }),
      });
      expect(overwriteAttempt.status).toBe(201);

      const tenantBEpisode = await baseEnv.DB.prepare(
        "SELECT content FROM episodes WHERE tenant_id = ? AND uuid = ?",
      )
        .bind("tenant-b", "ep-b-1")
        .first<{ content: string }>();
      expect(tenantBEpisode?.content).toBe("Tenant B confidential secret content");

      // 1g. Tenant A attempting to write into Tenant B via tenant_id param gets 403
      const crossWrite = await request("/v1/episodes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantAAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenant_id: "tenant-b",
          uuid: "ep-b-1",
          group_id: "g1",
          name: "Blocked",
          content: "Should fail",
        }),
      });
      expect(crossWrite.status).toBe(403);

      // 1h. Tenant A admin attempting to mint a key or revoke a key for Tenant B gets 403/404
      const crossMint = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantAAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenant_id: "tenant-b",
          scopes: ["read"],
        }),
      });
      expect(crossMint.status).toBe(403);

      const crossRevoke = await request(`/v1/admin/keys/${tenantBAdmin.keyId}/revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantAAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ dry_run: true }),
      });
      expect(crossRevoke.status).toBe(404);
    });
  });

  describe("2. Platform admin vs. tenant admin & scope matrix", () => {
    it("enforces BOOTSTRAP_ADMIN_TOKEN vs tenant admin vs write/read scopes and fails closed when unset", async () => {
      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      // Platform admin creates tenants
      const createA = await request("/v1/admin/tenants", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: "t-alpha", name: "Alpha" }),
      });
      expect(createA.status).toBe(201);

      const createB = await request("/v1/admin/tenants", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: "t-beta", name: "Beta" }),
      });
      expect(createB.status).toBe(201);

      // Platform admin mints tenant-scoped keys across tenants
      const mintAlphaAdmin = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-alpha", scopes: ["admin"] }),
      });
      expect(mintAlphaAdmin.status).toBe(201);
      const { key: alphaAdminKey } = (await mintAlphaAdmin.json()) as { key: string };

      const mintBetaRead = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${baseEnv.BOOTSTRAP_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-beta", scopes: ["read"] }),
      });
      expect(mintBetaRead.status).toBe(201);
      const { key: betaReadKey } = (await mintBetaRead.json()) as { key: string };

      // Tenant admin can mint keys strictly for its own tenant_id
      const selfMint = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${alphaAdminKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-alpha", scopes: ["write"] }),
      });
      expect(selfMint.status).toBe(201);
      const { key: alphaWriteKey } = (await selfMint.json()) as { key: string };

      // Tenant admin cannot create tenants or mint for another tenant
      const tenantCreateAttempt = await request("/v1/admin/tenants", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${alphaAdminKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: "t-gamma", name: "Gamma" }),
      });
      expect(tenantCreateAttempt.status).toBe(403);

      const crossMintAttempt = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${alphaAdminKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-beta", scopes: ["read"] }),
      });
      expect(crossMintAttempt.status).toBe(403);

      // read-only key cannot write or perform admin ops
      expect(
        (
          await request("/v1/episodes", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${betaReadKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "E1", content: "denied" }),
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await request("/v1/admin/keys", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${betaReadKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tenant_id: "t-beta", scopes: ["read"] }),
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await request("/v1/graph/clear", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${betaReadKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dry_run: true }),
          })
        ).status,
      ).toBe(403);

      // write key succeeds on write, fails on admin ops and read-only ops (when read not granted)
      expect(
        (
          await request("/v1/episodes", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${alphaWriteKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "E2", content: "allowed write" }),
          })
        ).status,
      ).toBe(201);

      expect(
        (
          await request("/v1/episodes", {
            headers: { Authorization: `Bearer ${alphaWriteKey}` },
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await request("/v1/admin/keys", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${alphaWriteKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tenant_id: "t-alpha", scopes: ["read"] }),
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await request("/v1/graph/clear", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${alphaWriteKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dry_run: true }),
          })
        ).status,
      ).toBe(403);

      // Unset BOOTSTRAP_ADMIN_TOKEN fails closed (503)
      const unsetHarness = createSecurityHarness({
        envOverrides: { BOOTSTRAP_ADMIN_TOKEN: "" },
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      const unsetRes = await unsetHarness.request("/v1/admin/tenants", {
        method: "POST",
        headers: {
          Authorization: "Bearer any-non-gcf-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: "t-fail", name: "Fail" }),
      });
      expect(unsetRes.status).toBe(503);
    });
  });

  describe("3. API key lifecycle & allowed_group_ids enforcement", () => {
    it("enforces [], [g1], null group ACLs, expired/revoked lifecycle, and missing API_KEY_PEPPER", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-acl",
        name: "ACL Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      await seedEpisodeAndEdge({
        tenantId: "t-acl",
        groupId: "g1",
        episodeUuid: "ep-g1",
        entitySourceUuid: "ent-g1-s",
        entityTargetUuid: "ent-g1-t",
        edgeUuid: "edge-g1",
      });
      await seedEpisodeAndEdge({
        tenantId: "t-acl",
        groupId: "g2",
        episodeUuid: "ep-g2",
        entitySourceUuid: "ent-g2-s",
        entityTargetUuid: "ent-g2-t",
        edgeUuid: "edge-g2",
      });

      const emptyGroupKey = await seedApiKey({
        tenantId: "t-acl",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: [],
      });
      const g1OnlyKey = await seedApiKey({
        tenantId: "t-acl",
        scopes: ["read", "write"],
        allowedGroupIds: ["g1"],
      });
      const allGroupKey = await seedApiKey({
        tenantId: "t-acl",
        scopes: ["read", "write"],
        allowedGroupIds: null,
      });
      const expiredKey = await seedApiKey({
        tenantId: "t-acl",
        scopes: ["read"],
        allowedGroupIds: null,
        expiresAt: DEFAULT_TEST_NOW_MS, // expires_at <= nowMs must be rejected
      });
      const revokedKey = await seedApiKey({
        tenantId: "t-acl",
        scopes: ["read"],
        allowedGroupIds: null,
        revokedAt: DEFAULT_TEST_NOW_MS - 1000,
      });

      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      // allowed_group_ids: [] denies ALL groups even when group_id is omitted
      expect(
        (
          await request("/v1/episodes", {
            headers: { Authorization: `Bearer ${emptyGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/episodes?group_id=g1", {
            headers: { Authorization: `Bearer ${emptyGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/episodes", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${emptyGroupKey.rawKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "Denied", content: "No groups allowed" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/episodes/ep-g1", {
            headers: { Authorization: `Bearer ${emptyGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/edges/edge-g1", {
            headers: { Authorization: `Bearer ${emptyGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/graph/clear", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${emptyGroupKey.rawKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ dry_run: true }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/mcp", {
            method: "POST",
            headers: { Authorization: `Bearer ${emptyGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(403);

      // allowed_group_ids: ["g1"] allows g1, denies g2 (UUID-only lookup on g2 looks missing)
      const g1List = await request("/v1/episodes", {
        headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
      });
      expect(g1List.status).toBe(200);
      const g1ListBody = (await g1List.json()) as { episodes: Array<{ uuid: string }> };
      expect(g1ListBody.episodes.map((e) => e.uuid)).toEqual(["ep-g1"]);

      expect(
        (
          await request("/v1/episodes?group_id=g1", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request("/v1/episodes?group_id=g2", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/episodes/ep-g1", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(200);
      // SEC-014: an unauthorized-group UUID returns the same 404 as a missing UUID
      expect(
        (
          await request("/v1/episodes/ep-g2", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request("/v1/episodes/ep-missing", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(404);
      // SEC-014: an unauthorized-group UUID returns the same 404 as a missing UUID
      expect(
        (
          await request("/v1/edges/edge-g2", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request("/v1/edges/edge-missing", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request("/v1/episodes", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${g1OnlyKey.rawKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ group_id: "g2", name: "Denied", content: "Blocked g2 write" }),
          })
        ).status,
      ).toBe(403);

      // allowed_group_ids: null allows any group within tenant
      const allList = await request("/v1/episodes", {
        headers: { Authorization: `Bearer ${allGroupKey.rawKey}` },
      });
      expect(allList.status).toBe(200);
      const allListBody = (await allList.json()) as { episodes: Array<{ uuid: string }> };
      expect(allListBody.episodes.map((e) => e.uuid).sort()).toEqual(["ep-g1", "ep-g2"]);
      expect(
        (
          await request("/v1/episodes/ep-g2", {
            headers: { Authorization: `Bearer ${allGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(200);

      // Expired and revoked keys return 401
      expect(
        (
          await request("/v1/status", {
            headers: { Authorization: `Bearer ${expiredKey.rawKey}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await request("/v1/status", {
            headers: { Authorization: `Bearer ${revokedKey.rawKey}` },
          })
        ).status,
      ).toBe(401);

      // Tampered secret returns 401
      const tamperedKey = `${allGroupKey.rawKey.slice(0, -1)}Z`;
      expect(
        (
          await request("/v1/status", {
            headers: { Authorization: `Bearer ${tamperedKey}` },
          })
        ).status,
      ).toBe(401);

      // Missing D1 binding fails closed (503) before checking pepper or key format
      await expect(
        verifyApiKey(undefined, undefined, "not-even-a-key", DEFAULT_TEST_NOW_MS),
      ).rejects.toMatchObject({
        status: 503,
        code: "server_misconfigured",
        message: "DB binding is not configured",
      });

      const noDbHarness = createSecurityHarness({
        envOverrides: { DB: undefined as unknown as D1Database },
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      const noDbRes = await noDbHarness.request("/v1/status", {
        headers: { Authorization: `Bearer ${allGroupKey.rawKey}` },
      });
      expect(noDbRes.status).toBe(503);
      expect(await noDbRes.json()).toMatchObject({
        error: "server_misconfigured",
        message: "DB binding is not configured",
      });

      // Unset/empty API_KEY_PEPPER fails closed (503)
      await expect(generateApiKey("")).rejects.toMatchObject({ status: 503 });
      await expect(
        verifyApiKey(baseEnv.DB, undefined, allGroupKey.rawKey, DEFAULT_TEST_NOW_MS),
      ).rejects.toMatchObject({
        status: 503,
      });

      const noPepperHarness = createSecurityHarness({
        envOverrides: { API_KEY_PEPPER: "" },
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await noPepperHarness.request("/v1/status", {
            headers: { Authorization: `Bearer ${allGroupKey.rawKey}` },
          })
        ).status,
      ).toBe(503);
    });

    it("prevents expiring tenant admin keys from minting non-expiring or longer-lived keys", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-exp-mint",
        name: "Expiry Mint Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const parentExpiry = DEFAULT_TEST_NOW_MS + 3_600_000;
      const expiringAdmin = await seedApiKey({
        tenantId: "t-exp-mint",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
        expiresAt: parentExpiry,
      });
      const permanentAdmin = await seedApiKey({
        tenantId: "t-exp-mint",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
        expiresAt: null,
      });

      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      // Denied: omitted expires_at, explicit null, parent + 1, and past timestamp
      for (const body of [
        { tenant_id: "t-exp-mint", scopes: ["admin"] },
        { tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: null },
        { tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: parentExpiry + 1 },
      ]) {
        const res = await request("/v1/admin/keys", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${expiringAdmin.rawKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        expect(res.status, JSON.stringify(body)).toBe(403);
        expect(await res.json()).toMatchObject({ error: "expiry_exceeded" });
      }

      const pastRes = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${permanentAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenant_id: "t-exp-mint",
          scopes: ["read"],
          expires_at: DEFAULT_TEST_NOW_MS,
        }),
      });
      expect(pastRes.status).toBe(400);

      // Allowed: expiring admin minting <= parentExpiry; permanent admin minting null
      for (const exp of [parentExpiry, parentExpiry - 1000]) {
        const res = await request("/v1/admin/keys", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${expiringAdmin.rawKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: exp }),
        });
        expect(res.status).toBe(201);
      }
      const permOk = await request("/v1/admin/keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${permanentAdmin.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: null }),
      });
      expect(permOk.status).toBe(201);

      // Verify production createKeyService directly against the same boundary
      const serviceDeps = {
        db: baseEnv.DB,
        env: baseEnv,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      } as unknown as ServiceRuntimeDeps;
      const expiringAuth = await verifyApiKey(
        baseEnv.DB,
        baseEnv.API_KEY_PEPPER,
        expiringAdmin.rawKey,
        DEFAULT_TEST_NOW_MS,
      );
      const permanentAuth = await verifyApiKey(
        baseEnv.DB,
        baseEnv.API_KEY_PEPPER,
        permanentAdmin.rawKey,
        DEFAULT_TEST_NOW_MS,
      );
      if (!expiringAuth || !permanentAuth) {
        throw new Error("Expected seeded admin keys to verify");
      }
      for (const input of [
        { tenant_id: "t-exp-mint", scopes: ["admin"] },
        { tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: null },
        { tenant_id: "t-exp-mint", scopes: ["admin"], expires_at: parentExpiry + 1 },
      ]) {
        await expect(createKeyService(serviceDeps, expiringAuth, input)).rejects.toMatchObject({
          status: 403,
          code: "expiry_exceeded",
        });
      }
      await expect(
        createKeyService(serviceDeps, permanentAuth, {
          tenant_id: "t-exp-mint",
          scopes: ["read"],
          expires_at: DEFAULT_TEST_NOW_MS,
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: "invalid_input",
      });
      const minted = await createKeyService(serviceDeps, expiringAuth, {
        tenant_id: "t-exp-mint",
        scopes: ["admin"],
        expires_at: parentExpiry,
      });
      expect(minted.key.expires_at).toBe(parentExpiry);
    });
  });
});
