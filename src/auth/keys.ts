import type { ApiKeyRow } from "../db/types";
import {
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  hmacSha256Bytes,
  hmacSha256Hex,
  timingSafeEqualBytes,
} from "../lib/crypto";
import { parseAllowedGroupIdsJson, parseScopesJson } from "./scopes";
import { type AuthContext, AuthError } from "./types";

export interface GeneratedApiKey {
  keyId: string;
  rawKey: string;
  keyHash: string;
}

export const API_KEY_PATTERN = /^fg_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

/** True when `token` has the full `fg_<16 hex>_<43 base64url>` API key shape. */
export function isApiKeyShaped(token: string): boolean {
  return API_KEY_PATTERN.test(token);
}

export async function generateApiKey(pepper: string | undefined): Promise<GeneratedApiKey> {
  if (!pepper) {
    throw new AuthError(503, "server_misconfigured", "API_KEY_PEPPER is not configured");
  }
  const keyIdBytes = new Uint8Array(8);
  crypto.getRandomValues(keyIdBytes);
  const keyId = bytesToHex(keyIdBytes);

  const secretBytes = new Uint8Array(32);
  crypto.getRandomValues(secretBytes);
  const secret = bytesToBase64Url(secretBytes);

  const rawKey = `fg_${keyId}_${secret}`;
  const keyHash = await hmacSha256Hex(pepper, rawKey);
  return { keyId, rawKey, keyHash };
}

export async function verifyApiKey(
  db: D1Database | undefined,
  pepper: string | undefined,
  rawKey: string,
  nowMs = Date.now(),
): Promise<AuthContext | null> {
  if (!db) {
    throw new AuthError(503, "server_misconfigured", "DB binding is not configured");
  }
  if (!pepper) {
    throw new AuthError(503, "server_misconfigured", "API_KEY_PEPPER is not configured");
  }
  const match = API_KEY_PATTERN.exec(rawKey);
  if (!match?.[1]) {
    return null;
  }
  const keyId = match[1];

  const row = await db
    .prepare(
      "SELECT id, tenant_id, key_hash, scopes, allowed_group_ids, expires_at, revoked_at FROM api_keys WHERE id = ? LIMIT 1",
    )
    .bind(keyId)
    .first<ApiKeyRow>();

  if (!row) {
    return null;
  }

  if (typeof row.key_hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(row.key_hash)) {
    return null;
  }

  const computedHashBytes = await hmacSha256Bytes(pepper, rawKey);
  const storedHashBytes = hexToBytes(row.key_hash);
  if (!timingSafeEqualBytes(computedHashBytes, storedHashBytes)) {
    return null;
  }

  if (row.revoked_at !== null) {
    return null;
  }
  if (row.expires_at !== null && row.expires_at <= nowMs) {
    return null;
  }

  const scopes = parseScopesJson(row.scopes);
  if (!scopes) {
    return null;
  }

  const allowedGroupIds = parseAllowedGroupIdsJson(row.allowed_group_ids);
  if (allowedGroupIds === undefined) {
    return null;
  }

  return {
    kind: "api_key",
    tenantId: row.tenant_id,
    keyId: row.id,
    scopes,
    allowedGroupIds,
    expiresAt: row.expires_at,
  };
}

/**
 * Revalidates that the authorizing API key for an asynchronous ingestion job
 * (queue delivery, workflow execution, or DLQ replay) is still active,
 * unexpired, holds `write` or `admin` scope, and permits access to `groupId`.
 *
 * `"bootstrap"` is the sole key-less principal (platform bootstrap admin token
 * has no `api_keys` row) and returns immediately. Missing or blank `keyId`
 * fails closed with `403 key_authorization_missing`.
 */
export async function assertIngestKeyAuthorized(
  db: D1Database,
  params: { tenantId: string; groupId: string; keyId: string | undefined; nowMs?: number },
): Promise<void> {
  if (!params.keyId || params.keyId.trim().length === 0) {
    throw new AuthError(
      403,
      "key_authorization_missing",
      "Ingestion job is missing authorizing key_id",
    );
  }
  if (params.keyId === "bootstrap") {
    return;
  }

  const nowMs = params.nowMs ?? Date.now();
  const row = await db
    .prepare(
      "SELECT id, tenant_id, scopes, allowed_group_ids, expires_at, revoked_at FROM api_keys WHERE id = ? AND tenant_id = ? LIMIT 1",
    )
    .bind(params.keyId, params.tenantId)
    .first<Omit<ApiKeyRow, "key_hash" | "label" | "created_at">>();

  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= nowMs)) {
    throw new AuthError(401, "unauthorized", "Authorizing API key is missing, revoked, or expired");
  }

  const scopes = parseScopesJson(row.scopes);
  const allowedGroupIds = parseAllowedGroupIdsJson(row.allowed_group_ids);
  if (!scopes || allowedGroupIds === undefined) {
    throw new AuthError(401, "unauthorized", "Authorizing API key metadata is invalid");
  }

  if (!scopes.includes("write") && !scopes.includes("admin")) {
    throw new AuthError(
      403,
      "insufficient_scope",
      "Authorizing API key lacks required 'write' or 'admin' scope",
    );
  }

  if (allowedGroupIds !== null && !allowedGroupIds.includes(params.groupId)) {
    throw new AuthError(
      403,
      "group_forbidden",
      "Authorizing API key does not permit access to this group",
    );
  }
}
