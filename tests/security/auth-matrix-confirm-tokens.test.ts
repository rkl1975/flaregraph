import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiKeyById } from "../../src/db/api-keys";
import { bytesToBase64Url } from "../../src/lib/crypto";
import {
  CONFIRM_TOKEN_TTL_MS,
  computeParamsHash,
  consumeConfirmToken,
  issueConfirmToken,
  stripConfirmControlFields,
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

function encodeConfirmPayload(payload: unknown): string {
  return `fgct_${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
}

function decodeConfirmPayload(token: string): { e: number; n: string; h: string } {
  const encoded = token.slice("fgct_".length).replace(/-/g, "+").replace(/_/g, "/");
  const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as { e: number; n: string; h: string };
}

describe("src/security/confirm-token: security matrix (two-phase confirm_token)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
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

    it("allows exactly one consumer when the same confirm_token is executed concurrently", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-ct-race",
        name: "Confirm Token Race Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });

      const issued = await issueConfirmToken({
        db: baseEnv.DB,
        secret: baseEnv.CONFIRM_TOKEN_SECRET,
        tenantId: "t-ct-race",
        keyId: "key-race",
        action: "clear_graph",
        params: { group_id: "g1" },
        impact: { episodes: 1 },
        nowMs: DEFAULT_TEST_NOW_MS,
      });

      const consume = () =>
        consumeConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "t-ct-race",
          keyId: "key-race",
          action: "clear_graph",
          params: { group_id: "g1" },
          confirmToken: issued.confirm_token,
          nowMs: DEFAULT_TEST_NOW_MS,
        });

      const results = await Promise.allSettled([consume(), consume()]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 403,
        code: "confirm_token_rejected",
      });

      const usedRow = await baseEnv.DB.prepare(
        "SELECT COUNT(*) AS count FROM confirm_tokens WHERE tenant_id = ? AND used_at = ?",
      )
        .bind("t-ct-race", DEFAULT_TEST_NOW_MS)
        .first<{ count: number }>();
      expect(usedRow?.count).toBe(1);
    });

    it("accepts a confirm_token one millisecond before expiry and rejects it at the expiry boundary", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-ct-boundary",
        name: "Confirm Token Boundary Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });

      const issue = () =>
        issueConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "t-ct-boundary",
          keyId: "key-boundary",
          action: "clear_graph",
          params: { group_id: "g1" },
          impact: { episodes: 1 },
          nowMs: DEFAULT_TEST_NOW_MS,
        });
      const consume = (confirmToken: string, nowMs: number) =>
        consumeConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "t-ct-boundary",
          keyId: "key-boundary",
          action: "clear_graph",
          params: { group_id: "g1" },
          confirmToken,
          nowMs,
        });

      const beforeBoundary = await issue();
      await expect(
        consume(beforeBoundary.confirm_token, beforeBoundary.expires_at - 1),
      ).resolves.toMatchObject({
        expiresAt: beforeBoundary.expires_at,
        usedAt: beforeBoundary.expires_at - 1,
      });

      const atBoundary = await issue();
      await expect(consume(atBoundary.confirm_token, atBoundary.expires_at)).rejects.toMatchObject({
        status: 403,
        code: "confirm_token_expired",
      });
    });

    it("fails closed on malformed or tampered serialized confirm tokens", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-ct-parse",
        name: "Confirm Token Parse Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });

      const consume = (confirmToken: string) =>
        consumeConfirmToken({
          db: baseEnv.DB,
          secret: baseEnv.CONFIRM_TOKEN_SECRET,
          tenantId: "t-ct-parse",
          keyId: "key-parse",
          action: "clear_graph",
          params: { group_id: "g1" },
          confirmToken,
          nowMs: DEFAULT_TEST_NOW_MS,
        });

      const validNonce = "00".repeat(16);
      const validHmacShape = "a".repeat(64);
      const malformedTokens = [
        "not-a-confirm-token",
        "fgct_",
        "fgct_A",
        encodeConfirmPayload(null),
        encodeConfirmPayload([]),
        encodeConfirmPayload({
          e: String(DEFAULT_TEST_NOW_MS + 1000),
          n: validNonce,
          h: validHmacShape,
        }),
        encodeConfirmPayload({ e: DEFAULT_TEST_NOW_MS + 1000, n: "not-hex", h: validHmacShape }),
        encodeConfirmPayload({
          e: DEFAULT_TEST_NOW_MS + 1000,
          n: validNonce,
          h: validHmacShape.toUpperCase(),
        }),
      ];

      for (const malformedToken of malformedTokens) {
        await expect(consume(malformedToken)).rejects.toMatchObject({
          status: 403,
          code: "confirm_token_invalid",
        });
      }

      const issued = await issueConfirmToken({
        db: baseEnv.DB,
        secret: baseEnv.CONFIRM_TOKEN_SECRET,
        tenantId: "t-ct-parse",
        keyId: "key-parse",
        action: "clear_graph",
        params: { group_id: "g1" },
        impact: { episodes: 1 },
        nowMs: DEFAULT_TEST_NOW_MS,
      });
      const payload = decodeConfirmPayload(issued.confirm_token);
      const lastHmacDigit = payload.h.slice(-1);
      const tamperedSignatureToken = encodeConfirmPayload({
        ...payload,
        h: `${payload.h.slice(0, -1)}${lastHmacDigit === "0" ? "1" : "0"}`,
      });
      const extendedExpiryToken = encodeConfirmPayload({
        ...payload,
        e: payload.e + 60_000,
      });

      await expect(consume(tamperedSignatureToken)).rejects.toMatchObject({
        status: 403,
        code: "confirm_token_invalid",
      });
      await expect(consume(extendedExpiryToken)).rejects.toMatchObject({
        status: 403,
        code: "confirm_token_invalid",
      });
    });

    it("preserves own __proto__ keys in stripConfirmControlFields and computeParamsHash", async () => {
      const withProtoA = JSON.parse(
        '{"group_id":"g1","dry_run":true,"confirm_token":"fgct_x","__proto__":{"role":"admin"}}',
      ) as Record<string, unknown>;
      const withProtoB = JSON.parse('{"group_id":"g1","__proto__":{"role":"user"}}') as Record<
        string,
        unknown
      >;
      const withoutProto = { group_id: "g1" };

      const stripped = stripConfirmControlFields(withProtoA);
      expect(Object.getPrototypeOf(stripped)).toBeNull();
      expect(Object.hasOwn(stripped, "__proto__")).toBe(true);
      expect(Object.hasOwn(stripped, "dry_run")).toBe(false);
      expect(Object.hasOwn(stripped, "confirm_token")).toBe(false);
      expect(Object.getOwnPropertyDescriptor(stripped, "__proto__")?.value).toEqual({
        role: "admin",
      });

      const hashA = await computeParamsHash(withProtoA);
      const hashB = await computeParamsHash(withProtoB);
      const hashPlain = await computeParamsHash(withoutProto);
      expect(hashA).not.toBe(hashPlain);
      expect(hashA).not.toBe(hashB);
    });
  });
});
