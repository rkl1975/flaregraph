import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { createJwksCache } from "../../src/auth/cloudflare-access";
import { generateApiKey } from "../../src/auth/keys";
import {
  assertCanMintKey,
  assertGroupAllowed,
  requireBootstrapAdmin,
  requireScope,
  requireScopes,
  resolveReadableGroupIds,
} from "../../src/auth/scopes";
import { AuthError, type Scope } from "../../src/auth/types";
import { getApiKeyById, insertApiKey, revokeApiKey } from "../../src/db/api-keys";
import { getEdgeWithGroupCheck, getEpisodeWithGroupCheck } from "../../src/db/scoped-records";
import { createTenant, resolveTargetTenantId } from "../../src/db/tenants";
import { sha256Hex } from "../../src/lib/crypto";
import { authMiddleware, type HonoAppEnv } from "../../src/middleware/auth";
import { securityHeadersMiddleware } from "../../src/middleware/security-headers";
import {
  consumeConfirmToken,
  issueConfirmToken,
  resolveConfirmTokenFromRequest,
} from "../../src/security/confirm-token";
import type { AppEnv } from "../../src/types/env";
import { DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_MS } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

export const baseEnv = env as unknown as TestAppEnv;

export interface HarnessOptions {
  envOverrides?: Partial<AppEnv>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function makeTestEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    ...baseEnv,
    ...overrides,
  };
}

export function createSecurityHarness(options: HarnessOptions = {}) {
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

  const jwksCache = createJwksCache();
  app.use(
    "/v1/*",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
      jwksCache,
    }),
  );
  app.use(
    "/mcp",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
      jwksCache,
    }),
  );
  app.use(
    "/mcp/*",
    authMiddleware({
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
      jwksCache,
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
    const createdAt = options.nowMs?.() ?? DEFAULT_TEST_NOW_MS;
    const requestedExpiresAt = body.expires_at ?? null;
    if (requestedExpiresAt !== null && requestedExpiresAt <= createdAt) {
      throw new AuthError(400, "invalid_input", "expires_at must be in the future");
    }
    assertCanMintKey(
      auth,
      targetTenantId,
      body.scopes,
      body.allowed_group_ids ?? null,
      requestedExpiresAt,
    );

    const generated = await generateApiKey(c.env.API_KEY_PEPPER);
    const record = await insertApiKey(c.env.DB, {
      id: generated.keyId,
      tenantId: targetTenantId,
      keyHash: generated.keyHash,
      scopes: body.scopes,
      allowedGroupIds: body.allowed_group_ids,
      createdAt,
      expiresAt: requestedExpiresAt,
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

export async function generateRsaSigningPair(kid = "test-kid-1") {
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

export async function signJwt(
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

export async function seedApiKey(params: {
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

export async function seedEpisodeAndEdge(params: {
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
