import { assertUtf8MaxBytes, parseAllowedGroupIdsJson, parseScopesJson } from "../auth/scopes";
import { AuthError, isScope, MAX_IDENTIFIER_BYTES, type Scope } from "../auth/types";
import type { ApiKeyRecord, ApiKeyRow } from "./types";

export interface InsertApiKeyInput {
  id: string;
  tenantId: string;
  keyHash: string;
  label?: string | null;
  scopes: Scope[];
  allowedGroupIds?: string[] | null;
  createdAt?: number;
  expiresAt?: number | null;
  createdByKeyId?: string | null;
}

function mapApiKeyRow(row: ApiKeyRow): ApiKeyRecord {
  const scopes = parseScopesJson(row.scopes) ?? [];
  const allowedGroupIds = parseAllowedGroupIdsJson(row.allowed_group_ids);
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    label: row.label ?? null,
    scopes,
    allowed_group_ids: allowedGroupIds === undefined ? [] : allowedGroupIds,
    created_at: row.created_at,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    created_by_key_id: row.created_by_key_id ?? null,
  };
}

export async function insertApiKey(
  db: D1Database,
  input: InsertApiKeyInput,
): Promise<ApiKeyRecord> {
  assertUtf8MaxBytes(input.id, "key_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(input.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  if (typeof input.keyHash !== "string" || input.keyHash.length === 0) {
    throw new AuthError(400, "invalid_input", "key_hash must be a non-empty string");
  }

  if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
    throw new AuthError(400, "invalid_input", "scopes must be a non-empty array");
  }
  const normalizedScopes: Scope[] = [];
  for (const scope of input.scopes) {
    if (!isScope(scope)) {
      throw new AuthError(400, "invalid_input", `Invalid scope: ${String(scope)}`);
    }
    if (!normalizedScopes.includes(scope)) {
      normalizedScopes.push(scope);
    }
  }

  let normalizedAllowedGroupIds: string[] | null = null;
  if (input.allowedGroupIds !== undefined && input.allowedGroupIds !== null) {
    normalizedAllowedGroupIds = [];
    for (const groupId of input.allowedGroupIds) {
      assertUtf8MaxBytes(groupId, "allowed_group_ids", MAX_IDENTIFIER_BYTES);
      if (!normalizedAllowedGroupIds.includes(groupId)) {
        normalizedAllowedGroupIds.push(groupId);
      }
    }
  }

  const createdAt = input.createdAt ?? Date.now();
  const expiresAt = input.expiresAt ?? null;
  const createdByKeyId = input.createdByKeyId ?? null;
  const label = input.label?.trim() || null;
  const scopesJson = JSON.stringify(normalizedScopes);
  const allowedGroupIdsJson =
    normalizedAllowedGroupIds === null ? null : JSON.stringify(normalizedAllowedGroupIds);

  if (createdByKeyId !== null && createdByKeyId !== "bootstrap") {
    const insertResult = await db
      .prepare(
        `INSERT INTO api_keys (id, tenant_id, key_hash, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at, created_by_key_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
          WHERE EXISTS (
            SELECT 1 FROM api_keys
             WHERE id = ?
               AND tenant_id = ?
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
          )`,
      )
      .bind(
        input.id,
        input.tenantId,
        input.keyHash,
        label,
        scopesJson,
        allowedGroupIdsJson,
        createdAt,
        expiresAt,
        createdByKeyId,
        createdByKeyId,
        input.tenantId,
        createdAt,
      )
      .run();
    if ((insertResult.meta.changes ?? 0) !== 1) {
      throw new AuthError(401, "unauthorized", "Minting API key is revoked or expired");
    }
  } else {
    await db
      .prepare(
        "INSERT INTO api_keys (id, tenant_id, key_hash, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at, created_by_key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
      )
      .bind(
        input.id,
        input.tenantId,
        input.keyHash,
        label,
        scopesJson,
        allowedGroupIdsJson,
        createdAt,
        expiresAt,
        createdByKeyId,
      )
      .run();
  }

  return {
    id: input.id,
    tenant_id: input.tenantId,
    label,
    scopes: normalizedScopes,
    allowed_group_ids: normalizedAllowedGroupIds,
    created_at: createdAt,
    expires_at: expiresAt,
    revoked_at: null,
    created_by_key_id: createdByKeyId,
  };
}

export async function getApiKeyById(
  db: D1Database,
  keyId: string,
  tenantId?: string,
): Promise<ApiKeyRecord | null> {
  assertUtf8MaxBytes(keyId, "key_id", MAX_IDENTIFIER_BYTES);

  let row: ApiKeyRow | null;
  if (tenantId !== undefined) {
    assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    row = await db
      .prepare(
        "SELECT id, tenant_id, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at, created_by_key_id FROM api_keys WHERE id = ? AND tenant_id = ? LIMIT 1",
      )
      .bind(keyId, tenantId)
      .first<ApiKeyRow>();
  } else {
    row = await db
      .prepare(
        "SELECT id, tenant_id, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at, created_by_key_id FROM api_keys WHERE id = ? LIMIT 1",
      )
      .bind(keyId)
      .first<ApiKeyRow>();
  }

  if (!row) {
    return null;
  }
  return mapApiKeyRow(row);
}

export async function revokeApiKey(
  db: D1Database,
  tenantId: string,
  keyId: string,
  revokedAtMs = Date.now(),
): Promise<boolean> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(keyId, "key_id", MAX_IDENTIFIER_BYTES);

  const result = await db
    .prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL",
    )
    .bind(revokedAtMs, keyId, tenantId)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

export async function listChildApiKeyIds(
  db: D1Database,
  tenantId: string,
  parentKeyId: string,
): Promise<string[]> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(parentKeyId, "key_id", MAX_IDENTIFIER_BYTES);

  const result = await db
    .prepare(
      "SELECT id FROM api_keys WHERE tenant_id = ? AND created_by_key_id = ? AND revoked_at IS NULL ORDER BY id ASC",
    )
    .bind(tenantId, parentKeyId)
    .all<{ id: string }>();

  return (result.results ?? []).map((row) => row.id);
}
