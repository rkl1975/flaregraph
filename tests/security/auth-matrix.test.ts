import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AuthContext,
  AuthError,
  assertGroupAllowed,
  generateApiKey,
  resolveReadableGroupIds,
  type Scope,
  sha256Hex,
  verifyApiKey,
} from "../../src/auth/keys";
import {
  createTenant,
  getApiKeyById,
  getEdgeWithGroupCheck,
  getEpisodeWithGroupCheck,
  insertApiKey,
  resolveTargetTenantId,
  revokeApiKey,
} from "../../src/db/tenants";
import {
  assertCanMintKey,
  authMiddleware,
  clearJwksCache,
  type HonoAppEnv,
  requireBootstrapAdmin,
  requireScope,
  requireScopes,
  securityHeadersMiddleware,
  verifyCloudflareAccessJwt,
} from "../../src/middleware/auth";
import { createLogger, redactObject, redactText } from "../../src/observability/logger";
import {
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
  resolveConfirmTokenFromRequest,
} from "../../src/security/confirm-token";
import type { AppEnv } from "../../src/types/env";

import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";

const baseEnv = env as unknown as AppEnv;

interface HarnessOptions {
  envOverrides?: Partial<AppEnv>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

function makeTestEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    ...baseEnv,
    ...overrides,
  };
}

function createSecurityHarness(options: HarnessOptions = {}) {
  const app = new Hono<HonoAppEnv>();

  app.onError((err, c) => {
    if (err instanceof AuthError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    return c.json({ error: "internal_error", message: err.message }, 500);
  });

  app.get("/health", (c) => c.json({ status: "ok" }, 200));

  app.use("/v1/*", securityHeadersMiddleware());
  app.use("/mcp", securityHeadersMiddleware());
  app.use("/mcp/*", securityHeadersMiddleware());

  app.use(
    "/v1/*",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
    }),
  );
  app.use(
    "/mcp",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
    }),
  );
  app.use(
    "/mcp/*",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
    }),
  );

  app.get("/v1/status", (c) => {
    const auth = c.get("auth");
    requireScopes(auth, "read", "admin");
    return c.json({ ok: true, tenant_id: auth.tenantId, key_id: auth.keyId }, 200);
  });

  app.post("/v1/admin/tenants", async (c) => {
    const auth = c.get("auth");
    requireBootstrapAdmin(auth);
    const body = await c.req.json<{ id: string; name: string }>();
    const tenant = await createTenant(c.env.DB, {
      id: body.id,
      name: body.name,
      createdAt: DEFAULT_TEST_NOW_ISO,
    });
    return c.json({ tenant }, 201);
  });

  app.post("/v1/admin/keys", async (c) => {
    const auth = c.get("auth");
    const body = await c.req.json<{
      tenant_id?: string;
      scopes: Scope[];
      allowed_group_ids?: string[] | null;
      expires_at?: number | null;
    }>();

    const targetTenantId = await resolveTargetTenantId(c.env.DB, auth, body.tenant_id);
    assertCanMintKey(auth, targetTenantId, body.scopes);

    const generated = await generateApiKey(c.env.API_KEY_PEPPER);
    const record = await insertApiKey(c.env.DB, {
      id: generated.keyId,
      tenantId: targetTenantId,
      keyHash: generated.keyHash,
      scopes: body.scopes,
      allowedGroupIds: body.allowed_group_ids,
      createdAt: options.nowMs?.() ?? DEFAULT_TEST_NOW_MS,
      expiresAt: body.expires_at ?? null,
    });

    return c.json({ key: generated.rawKey, record }, 201);
  });

  app.post("/v1/admin/keys/:id/revoke", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "admin");
    const targetKeyId = c.req.param("id");
    const body = await c.req.json<{ dry_run?: boolean; confirm_token?: string }>();

    const existing = await getApiKeyById(
      c.env.DB,
      targetKeyId,
      auth.kind === "api_key" ? auth.tenantId : undefined,
    );
    if (!existing) {
      throw new AuthError(404, "key_not_found", "API key not found");
    }

    const targetTenantId = await resolveTargetTenantId(c.env.DB, auth, existing.tenant_id);
    const nowMs = options.nowMs?.() ?? DEFAULT_TEST_NOW_MS;
    const params = { target_key_id: targetKeyId };
    const confirmToken = resolveConfirmTokenFromRequest(
      body.confirm_token,
      c.req.header("X-Confirm-Token"),
    );

    if (body.dry_run === true) {
      const issued = await issueConfirmToken({
        db: c.env.DB,
        secret: c.env.CONFIRM_TOKEN_SECRET,
        tenantId: targetTenantId,
        keyId: auth.keyId,
        action: "revoke_key",
        params,
        impact: { keys: 1, target_key_id: targetKeyId },
        nowMs,
      });
      return c.json(issued, 200);
    }

    await consumeConfirmToken({
      db: c.env.DB,
      secret: c.env.CONFIRM_TOKEN_SECRET,
      tenantId: targetTenantId,
      keyId: auth.keyId,
      action: "revoke_key",
      params,
      confirmToken,
      nowMs,
    });

    const revoked = await revokeApiKey(c.env.DB, targetTenantId, targetKeyId, nowMs);
    return c.json({ revoked, key_id: targetKeyId, tenant_id: targetTenantId }, 200);
  });

  app.get("/v1/episodes", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "read");
    const requestedGroup = c.req.query("group_id");
    const scopedGroups = resolveReadableGroupIds(
      auth,
      requestedGroup ? [requestedGroup] : undefined,
    );
    const tenantId = await resolveTargetTenantId(c.env.DB, auth, c.req.query("tenant_id"));

    if (scopedGroups === null) {
      const rows = await c.env.DB.prepare(
        "SELECT tenant_id, uuid, group_id, name, content FROM episodes WHERE tenant_id = ? ORDER BY created_at DESC",
      )
        .bind(tenantId)
        .all<{
          tenant_id: string;
          uuid: string;
          group_id: string;
          name: string;
          content: string;
        }>();
      return c.json({ episodes: rows.results }, 200);
    }

    const placeholders = scopedGroups.map(() => "?").join(", ");
    const rows = await c.env.DB.prepare(
      `SELECT tenant_id, uuid, group_id, name, content FROM episodes WHERE tenant_id = ? AND group_id IN (${placeholders}) ORDER BY created_at DESC`,
    )
      .bind(tenantId, ...scopedGroups)
      .all<{ tenant_id: string; uuid: string; group_id: string; name: string; content: string }>();
    return c.json({ episodes: rows.results }, 200);
  });

  app.post("/v1/episodes", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "write");
    const body = await c.req.json<{
      uuid?: string;
      group_id?: string;
      name: string;
      content: string;
      tenant_id?: string;
    }>();

    const targetGroupId = body.group_id ?? "main";
    assertGroupAllowed(auth, targetGroupId);
    const tenantId = await resolveTargetTenantId(c.env.DB, auth, body.tenant_id);
    const episodeUuid = body.uuid ?? crypto.randomUUID();
    const contentHash = await sha256Hex(body.content);

    await c.env.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        name = excluded.name,
        content = excluded.content,
        content_sha256 = excluded.content_sha256`,
    )
      .bind(
        tenantId,
        episodeUuid,
        targetGroupId,
        body.name,
        body.content,
        contentHash,
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      )
      .run();

    return c.json({ uuid: episodeUuid, tenant_id: tenantId, group_id: targetGroupId }, 201);
  });

  app.get("/v1/episodes/:uuid", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "read");
    const episode = await getEpisodeWithGroupCheck(
      c.env.DB,
      auth,
      c.req.param("uuid"),
      c.req.query("tenant_id"),
    );
    if (!episode) {
      throw new AuthError(404, "not_found", "Episode not found");
    }
    return c.json({ episode }, 200);
  });

  app.delete("/v1/episodes/:uuid", async (c) => {
    const auth = c.get("auth");
    requireScopes(auth, "write", "admin");
    const episodeUuid = c.req.param("uuid");
    const dryRunQuery = c.req.query("dry_run") === "true";
    const rawBody = await c.req.text();
    const parsedBody = rawBody
      ? (JSON.parse(rawBody) as {
          dry_run?: boolean;
          confirm_token?: string;
          tenant_id?: string;
        })
      : {};

    const requestedTenantId = parsedBody.tenant_id ?? c.req.query("tenant_id");
    const episode = await getEpisodeWithGroupCheck(c.env.DB, auth, episodeUuid, requestedTenantId);
    if (!episode) {
      throw new AuthError(404, "not_found", "Episode not found");
    }

    const nowMs = options.nowMs?.() ?? DEFAULT_TEST_NOW_MS;
    const params = { uuid: episodeUuid };
    const confirmToken = resolveConfirmTokenFromRequest(
      parsedBody.confirm_token,
      c.req.header("X-Confirm-Token"),
    );

    if (dryRunQuery || parsedBody.dry_run === true) {
      const issued = await issueConfirmToken({
        db: c.env.DB,
        secret: c.env.CONFIRM_TOKEN_SECRET,
        tenantId: episode.tenant_id,
        keyId: auth.keyId,
        action: "delete_episode",
        params,
        impact: { episodes: 1 },
        nowMs,
      });
      return c.json(issued, 200);
    }

    await consumeConfirmToken({
      db: c.env.DB,
      secret: c.env.CONFIRM_TOKEN_SECRET,
      tenantId: episode.tenant_id,
      keyId: auth.keyId,
      action: "delete_episode",
      params,
      confirmToken,
      nowMs,
    });

    await c.env.DB.prepare("DELETE FROM episodes WHERE tenant_id = ? AND uuid = ?")
      .bind(episode.tenant_id, episodeUuid)
      .run();

    return c.json({ deleted: true, uuid: episodeUuid, tenant_id: episode.tenant_id }, 200);
  });

  app.get("/v1/edges/:uuid", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "read");
    const edge = await getEdgeWithGroupCheck(
      c.env.DB,
      auth,
      c.req.param("uuid"),
      c.req.query("tenant_id"),
    );
    if (!edge) {
      throw new AuthError(404, "not_found", "Edge not found");
    }
    return c.json({ edge }, 200);
  });

  app.post("/v1/graph/clear", async (c) => {
    const auth = c.get("auth");
    requireScope(auth, "admin");
    const body = await c.req.json<{
      tenant_id?: string;
      group_id?: string;
      dry_run?: boolean;
      confirm_token?: string;
      extra?: string;
    }>();

    const targetTenantId = await resolveTargetTenantId(c.env.DB, auth, body.tenant_id);
    if (body.group_id !== undefined) {
      assertGroupAllowed(auth, body.group_id);
    } else if (
      auth.kind !== "bootstrap" &&
      auth.allowedGroupIds !== null &&
      auth.allowedGroupIds.length === 0
    ) {
      throw new AuthError(403, "group_forbidden", "API key denies all groups");
    }

    const nowMs = options.nowMs?.() ?? DEFAULT_TEST_NOW_MS;
    const params: Record<string, unknown> = {
      group_id: body.group_id ?? null,
    };
    if (body.extra !== undefined) {
      params.extra = body.extra;
    }

    const confirmToken = resolveConfirmTokenFromRequest(
      body.confirm_token,
      c.req.header("X-Confirm-Token"),
    );

    if (body.dry_run === true) {
      const countRow = body.group_id
        ? await c.env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM episodes WHERE tenant_id = ? AND group_id = ?",
          )
            .bind(targetTenantId, body.group_id)
            .first<{ cnt: number }>()
        : await c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM episodes WHERE tenant_id = ?")
            .bind(targetTenantId)
            .first<{ cnt: number }>();

      const issued = await issueConfirmToken({
        db: c.env.DB,
        secret: c.env.CONFIRM_TOKEN_SECRET,
        tenantId: targetTenantId,
        keyId: auth.keyId,
        action: "clear_graph",
        params,
        impact: { episodes: countRow?.cnt ?? 0 },
        nowMs,
      });
      return c.json(issued, 200);
    }

    await consumeConfirmToken({
      db: c.env.DB,
      secret: c.env.CONFIRM_TOKEN_SECRET,
      tenantId: targetTenantId,
      keyId: auth.keyId,
      action: "clear_graph",
      params,
      confirmToken,
      nowMs,
    });

    if (body.group_id) {
      await c.env.DB.prepare("DELETE FROM episodes WHERE tenant_id = ? AND group_id = ?")
        .bind(targetTenantId, body.group_id)
        .run();
    } else {
      await c.env.DB.prepare("DELETE FROM episodes WHERE tenant_id = ?").bind(targetTenantId).run();
    }

    return c.json(
      { cleared: true, tenant_id: targetTenantId, group_id: body.group_id ?? null },
      200,
    );
  });

  app.post("/mcp", (c) => {
    const auth = c.get("auth");
    requireScope(auth, "read");
    resolveReadableGroupIds(auth);
    return c.json({ jsonrpc: "2.0", result: { ok: true, tenantId: auth.tenantId } }, 200);
  });

  const testEnv = makeTestEnv(options.envOverrides);
  const request = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`https://example.test${path}`, init), testEnv);

  return { app, request, testEnv };
}

function encodeBase64UrlJson(obj: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generateRsaSigningPair(kid = "test-kid-1") {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  return {
    kid,
    privateKey: keyPair.privateKey,
    publicJwk,
  };
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const headerB64 = encodeBase64UrlJson(header);
  const payloadB64 = encodeBase64UrlJson(payload);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
  return `${headerB64}.${payloadB64}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function seedApiKey(params: {
  tenantId: string;
  scopes: Scope[];
  allowedGroupIds: string[] | null;
  expiresAt?: number | null;
  revokedAt?: number | null;
  pepper?: string;
}) {
  const pepper = params.pepper ?? baseEnv.API_KEY_PEPPER;
  const generated = await generateApiKey(pepper);
  await insertApiKey(baseEnv.DB, {
    id: generated.keyId,
    tenantId: params.tenantId,
    keyHash: generated.keyHash,
    scopes: params.scopes,
    allowedGroupIds: params.allowedGroupIds,
    createdAt: DEFAULT_TEST_NOW_MS,
    expiresAt: params.expiresAt ?? null,
  });
  if (params.revokedAt !== undefined && params.revokedAt !== null) {
    await revokeApiKey(baseEnv.DB, params.tenantId, generated.keyId, params.revokedAt);
  }
  return generated;
}

async function seedEpisodeAndEdge(params: {
  tenantId: string;
  groupId: string;
  episodeUuid: string;
  entitySourceUuid: string;
  entityTargetUuid: string;
  edgeUuid: string;
  content?: string;
}) {
  const content = params.content ?? `Content for ${params.tenantId}/${params.episodeUuid}`;
  await baseEnv.DB.batch([
    baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
      ) VALUES (?, ?, ?, ?, 'text', ?, ?, ?, ?)`,
    ).bind(
      params.tenantId,
      params.episodeUuid,
      params.groupId,
      `Episode ${params.episodeUuid}`,
      content,
      await sha256Hex(content),
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '["Person"]', ?, ?, ?, ?)`,
    ).bind(
      params.tenantId,
      params.entitySourceUuid,
      params.groupId,
      "Source Node",
      "source node",
      "Source summary",
      "sha-src",
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '["Person"]', ?, ?, ?, ?)`,
    ).bind(
      params.tenantId,
      params.entityTargetUuid,
      params.groupId,
      "Target Node",
      "target node",
      "Target summary",
      "sha-tgt",
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
    baseEnv.DB.prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at
      ) VALUES (?, ?, ?, ?, ?, 'KNOWS', ?, ?, ?, ?, ?)`,
    ).bind(
      params.tenantId,
      params.edgeUuid,
      params.groupId,
      params.entitySourceUuid,
      params.entityTargetUuid,
      `Fact for ${params.tenantId}/${params.edgeUuid}`,
      "sha-edge",
      JSON.stringify([params.episodeUuid]),
      DEFAULT_TEST_NOW_ISO,
      DEFAULT_TEST_NOW_ISO,
    ),
  ]);
}

describe("src/auth + src/middleware/auth + src/security: security matrix (cross-tenant, scopes, JWKS, confirm_token, redaction, headers)", () => {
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

      // allowed_group_ids: ["g1"] allows g1, denies g2 (including UUID-only lookup on g2)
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
      expect(
        (
          await request("/v1/episodes/ep-g2", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request("/v1/edges/edge-g2", {
            headers: { Authorization: `Bearer ${g1OnlyKey.rawKey}` },
          })
        ).status,
      ).toBe(403);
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
  });

  describe("4. Cloudflare Access RS256 JWKS verification", () => {
    it("verifies valid RS256 JWTs and fails closed on every invalid or unavailable condition", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-cf",
        name: "CF Access Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const key = await seedApiKey({
        tenantId: "t-cf",
        scopes: ["read"],
        allowedGroupIds: null,
      });

      const { kid, privateKey, publicJwk } = await generateRsaSigningPair("cf-kid-1");
      const nowSec = Math.floor(DEFAULT_TEST_NOW_MS / 1000);
      const teamDomain = "my-team.cloudflareaccess.com";
      const expectedAud = "cf-access-aud-123";

      const fetchStub = vi.fn<typeof fetch>(async (input) => {
        expect(String(input)).toBe(`https://${teamDomain}/cdn-cgi/access/certs`);
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const accessEnv = makeTestEnv({
        CF_ACCESS_ENABLED: "true",
        CF_ACCESS_TEAM_DOMAIN: `https://${teamDomain}/`,
        CF_ACCESS_AUD: expectedAud,
      });

      const validJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid, typ: "JWT" },
        {
          iss: `https://${teamDomain}`,
          aud: [expectedAud],
          exp: nowSec + 300,
          nbf: nowSec - 10,
          sub: "user-123",
          email: "user@example.com",
        },
      );

      // Direct verification succeeds
      const verified = await verifyCloudflareAccessJwt(validJwt, accessEnv, {
        fetchImpl: fetchStub,
        nowSec,
      });
      expect(verified.iss).toBe(`https://${teamDomain}`);
      expect(verified.sub).toBe("user-123");

      // Middleware passes with valid Cf-Access-Jwt-Assertion + Bearer API key
      const accessHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });

      const okRes = await accessHarness.request("/v1/status", {
        headers: {
          "Cf-Access-Jwt-Assertion": validJwt,
          Authorization: `Bearer ${key.rawKey}`,
        },
      });
      expect(okRes.status).toBe(200);

      // Missing JWT -> 401
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: { Authorization: `Bearer ${key.rawKey}` },
          })
        ).status,
      ).toBe(401);

      // Wrong aud -> 401
      const wrongAudJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: "wrong-aud", exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": wrongAudJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Wrong iss -> 401
      const wrongIssJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: "https://evil.cloudflareaccess.com", aud: expectedAud, exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": wrongIssJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Expired exp (<= nowSec) -> 401
      const expiredJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": expiredJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Future nbf (> nowSec) -> 401
      const futureNbfJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec + 300, nbf: nowSec + 60 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": futureNbfJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Tampered signature -> 401
      const jwtParts = validJwt.split(".");
      const tamperedSigJwt = `${jwtParts[0]}.${jwtParts[1]}.${jwtParts[2]?.slice(0, -2)}AA`;
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": tamperedSigJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Unknown kid -> 401
      const unknownKidJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid: "unknown-kid" },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": unknownKidJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Missing CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD -> 503
      const misconfiguredDomainHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: "",
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await misconfiguredDomainHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      const misconfiguredAudHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: "",
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await misconfiguredAudHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      // JWKS fetch error (network rejection and HTTP 500) -> 503
      clearJwksCache();
      const failingFetchHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new Error("network down");
        }),
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await failingFetchHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      clearJwksCache();
      const httpErrorFetchHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("upstream error", { status: 502 })),
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await httpErrorFetchHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);
    });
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

  describe("6. Secret redaction & response security headers", () => {
    it("sets Cache-Control: no-store and X-Content-Type-Options: nosniff on /v1/* and /mcp for 200 and error responses", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-hdr",
        name: "Header Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const readKey = await seedApiKey({
        tenantId: "t-hdr",
        scopes: ["read"],
        allowedGroupIds: ["g1"],
      });
      const deniedGroupKey = await seedApiKey({
        tenantId: "t-hdr",
        scopes: ["read"],
        allowedGroupIds: [],
      });

      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      const cases: Array<{ path: string; init?: RequestInit; expectedStatus: number }> = [
        {
          path: "/v1/status",
          init: { headers: { Authorization: `Bearer ${readKey.rawKey}` } },
          expectedStatus: 200,
        },
        {
          path: "/v1/status",
          expectedStatus: 401,
        },
        {
          path: "/v1/episodes?group_id=g2",
          init: { headers: { Authorization: `Bearer ${readKey.rawKey}` } },
          expectedStatus: 403,
        },
        {
          path: "/mcp",
          init: {
            method: "POST",
            headers: { Authorization: `Bearer ${readKey.rawKey}` },
          },
          expectedStatus: 200,
        },
        {
          path: "/mcp",
          init: { method: "POST" },
          expectedStatus: 401,
        },
        {
          path: "/mcp",
          init: {
            method: "POST",
            headers: { Authorization: `Bearer ${deniedGroupKey.rawKey}` },
          },
          expectedStatus: 403,
        },
      ];

      for (const testCase of cases) {
        const res = await request(testCase.path, testCase.init);
        expect(res.status).toBe(testCase.expectedStatus);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
    });

    it("strips all secret fields and tokens in redactText, redactObject, and createLogger while preserving keyId", () => {
      const sampleKeyId = "0123456789abcdef";
      const sampleGcfKey = `fg_${sampleKeyId}_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm01234`;
      const sampleConfirmToken = ["gcfct", "eyJlIjoxNzk2NjAwNjAwMDAwfQ"].join("_");
      const sampleJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature";

      const rawText = [
        `Authorization: Bearer ${sampleGcfKey}`,
        `CF-Access-Client-Secret=cf-secret-value`,
        `Cf-Access-Jwt-Assertion=${sampleJwt}`,
        `Cookie: session=abc123; csrf=xyz`,
        `x-api-key: openai-secret-123`,
        `x-goog-api-key: gemini-secret-456`,
        `confirm_token=${sampleConfirmToken}`,
        `https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyDummySecretValue`,
        `inline token ${sampleGcfKey}`,
        `keyId=${sampleKeyId}`,
      ].join(" | ");

      const redactedText = redactText(rawText);
      expect(redactedText).not.toContain(sampleGcfKey);
      expect(redactedText).not.toContain("cf-secret-value");
      expect(redactedText).not.toContain(sampleJwt);
      expect(redactedText).not.toContain("session=abc123");
      expect(redactedText).not.toContain("openai-secret-123");
      expect(redactedText).not.toContain("gemini-secret-456");
      expect(redactedText).not.toContain(sampleConfirmToken);
      expect(redactedText).not.toContain("AIzaSyDummySecretValue");
      expect(redactedText).toContain("[REDACTED]");
      expect(redactedText).toContain(`keyId=${sampleKeyId}`);

      const redactedObj = redactObject({
        keyId: sampleKeyId,
        tenantId: "tenant-1",
        headers: {
          Authorization: `Bearer ${sampleGcfKey}`,
          "CF-Access-Client-Secret": "cf-secret-value",
          "Cf-Access-Jwt-Assertion": sampleJwt,
          Cookie: "session=abc123",
          "x-api-key": "openai-secret-123",
          "x-goog-api-key": "gemini-secret-456",
        },
        body: {
          confirm_token: sampleConfirmToken,
          endpoint: "https://api.example.test/embed?key=secretQueryKey",
        },
        nestedError: new Error(`Failed with ${sampleGcfKey}`),
      });

      expect(redactedObj.keyId).toBe(sampleKeyId);
      expect(redactedObj.tenantId).toBe("tenant-1");
      expect(redactedObj.headers.Authorization).toBe("[REDACTED]");
      expect(redactedObj.headers["CF-Access-Client-Secret"]).toBe("[REDACTED]");
      expect(redactedObj.headers["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
      expect(redactedObj.headers.Cookie).toBe("[REDACTED]");
      expect(redactedObj.headers["x-api-key"]).toBe("[REDACTED]");
      expect(redactedObj.headers["x-goog-api-key"]).toBe("[REDACTED]");
      expect(redactedObj.body.confirm_token).toBe("[REDACTED]");
      expect(redactedObj.body.endpoint).toBe("https://api.example.test/embed?key=[REDACTED]");
      expect((redactedObj.nestedError as unknown as { message: string }).message).not.toContain(
        sampleGcfKey,
      );

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const logger = createLogger({ keyId: sampleKeyId, tenantId: "tenant-1" });
      logger.info(`Auth check with ${sampleGcfKey}`, {
        Authorization: `Bearer ${sampleGcfKey}`,
        confirm_token: sampleConfirmToken,
        "x-goog-api-key": "gemini-secret-456",
      });
      logger.error("Failed request", {
        "CF-Access-Client-Secret": "cf-secret-value",
        "Cf-Access-Jwt-Assertion": sampleJwt,
        Cookie: "session=abc123",
        "x-api-key": "openai-secret-123",
        url: "https://example.test/?key=querySecretVal",
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledTimes(1);

      const infoLine = logSpy.mock.calls[0]?.[0] as string;
      const errLine = errSpy.mock.calls[0]?.[0] as string;

      const parsedInfo = JSON.parse(infoLine) as Record<string, unknown>;
      expect(parsedInfo.keyId).toBe(sampleKeyId);
      expect(parsedInfo.Authorization).toBe("[REDACTED]");
      expect(parsedInfo.confirm_token).toBe("[REDACTED]");
      expect(parsedInfo["x-goog-api-key"]).toBe("[REDACTED]");
      expect(infoLine).not.toContain(sampleGcfKey);
      expect(infoLine).not.toContain(sampleConfirmToken);
      expect(infoLine).not.toContain("gemini-secret-456");

      const parsedErr = JSON.parse(errLine) as Record<string, unknown>;
      expect(parsedErr.keyId).toBe(sampleKeyId);
      expect(parsedErr["CF-Access-Client-Secret"]).toBe("[REDACTED]");
      expect(parsedErr["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
      expect(parsedErr.Cookie).toBe("[REDACTED]");
      expect(parsedErr["x-api-key"]).toBe("[REDACTED]");
      expect(parsedErr.url).toBe("https://example.test/?key=[REDACTED]");
      expect(errLine).not.toContain("cf-secret-value");
      expect(errLine).not.toContain(sampleJwt);
      expect(errLine).not.toContain("session=abc123");
      expect(errLine).not.toContain("openai-secret-123");
      expect(errLine).not.toContain("querySecretVal");
    });
  });
});
