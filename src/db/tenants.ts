import {
  type AuthContext,
  AuthError,
  assertGroupAllowed,
  assertUtf8MaxBytes,
  isScope,
  MAX_IDENTIFIER_BYTES,
  parseAllowedGroupIdsJson,
  parseScopesJson,
  type Scope,
} from "../auth/keys";

export interface TenantRecord {
  id: string;
  name: string;
  llm_provider: string | null;
  embedding_provider: string | null;
  decision_provider: string | null;
  created_at: string;
}

export interface CreateTenantInput {
  id: string;
  name: string;
  llmProvider?: string | null;
  embeddingProvider?: string | null;
  decisionProvider?: string | null;
  createdAt?: string;
}

export interface ApiKeyRecord {
  id: string;
  tenant_id: string;
  label: string | null;
  scopes: Scope[];
  allowed_group_ids: string[] | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  label: string | null;
  scopes: string;
  allowed_group_ids: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface InsertApiKeyInput {
  id: string;
  tenantId: string;
  keyHash: string;
  label?: string | null;
  scopes: Scope[];
  allowedGroupIds?: string[] | null;
  createdAt?: number;
  expiresAt?: number | null;
}

export interface EpisodeRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  source: string;
  source_description: string | null;
  created_by_key_id?: string | null;
  agent_id?: string | null;
  content: string;
  content_sha256: string;
  reference_time: string;
  saga: string | null;
  saga_previous_episode_uuid: string | null;
  created_at: string;
}

export interface EdgeRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  text_sha256: string;
  episodes: string;
  created_at: string;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  attributes: string | null;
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
  };
}

export async function createTenant(
  db: D1Database,
  input: CreateTenantInput,
): Promise<TenantRecord> {
  assertUtf8MaxBytes(input.id, "tenant_id", MAX_IDENTIFIER_BYTES);
  if (typeof input.name !== "string" || input.name.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "tenant name must be a non-empty string");
  }

  const createdAt = input.createdAt ?? new Date().toISOString();
  const llmProvider = input.llmProvider ?? null;
  const embeddingProvider = input.embeddingProvider ?? null;
  const decisionProvider = input.decisionProvider ?? null;

  await db
    .prepare(
      "INSERT INTO tenants (id, name, llm_provider, embedding_provider, decision_provider, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(input.id, input.name, llmProvider, embeddingProvider, decisionProvider, createdAt)
    .run();

  return {
    id: input.id,
    name: input.name,
    llm_provider: llmProvider,
    embedding_provider: embeddingProvider,
    decision_provider: decisionProvider,
    created_at: createdAt,
  };
}

export async function getTenantById(
  db: D1Database,
  tenantId: string,
): Promise<TenantRecord | null> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  const row = await db
    .prepare(
      "SELECT id, name, llm_provider, embedding_provider, decision_provider, created_at FROM tenants WHERE id = ? LIMIT 1",
    )
    .bind(tenantId)
    .first<TenantRecord>();

  return row ?? null;
}

export async function ensureTenantExists(
  db: D1Database,
  tenantId: string,
  name?: string,
): Promise<TenantRecord> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  const tenantName = name && name.trim().length > 0 ? name : tenantId;
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      "INSERT INTO tenants (id, name, llm_provider, embedding_provider, decision_provider, created_at) VALUES (?, ?, NULL, NULL, NULL, ?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(tenantId, tenantName, createdAt)
    .run();

  const tenant = await getTenantById(db, tenantId);
  if (!tenant) {
    throw new Error(`Failed to load ensured tenant: ${tenantId}`);
  }
  return tenant;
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
  const label = input.label?.trim() || null;
  const scopesJson = JSON.stringify(normalizedScopes);
  const allowedGroupIdsJson =
    normalizedAllowedGroupIds === null ? null : JSON.stringify(normalizedAllowedGroupIds);

  await db
    .prepare(
      "INSERT INTO api_keys (id, tenant_id, key_hash, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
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
    )
    .run();

  return {
    id: input.id,
    tenant_id: input.tenantId,
    label,
    scopes: normalizedScopes,
    allowed_group_ids: normalizedAllowedGroupIds,
    created_at: createdAt,
    expires_at: expiresAt,
    revoked_at: null,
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
        "SELECT id, tenant_id, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at FROM api_keys WHERE id = ? AND tenant_id = ? LIMIT 1",
      )
      .bind(keyId, tenantId)
      .first<ApiKeyRow>();
  } else {
    row = await db
      .prepare(
        "SELECT id, tenant_id, label, scopes, allowed_group_ids, created_at, expires_at, revoked_at FROM api_keys WHERE id = ? LIMIT 1",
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

export async function resolveTargetTenantId(
  db: D1Database,
  auth: AuthContext,
  requestedTenantId?: string,
): Promise<string> {
  if (auth.kind === "api_key") {
    if (requestedTenantId !== undefined) {
      assertUtf8MaxBytes(requestedTenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
      if (requestedTenantId !== auth.tenantId) {
        throw new AuthError(403, "tenant_forbidden", "API key cannot operate on another tenant");
      }
    }
    return auth.tenantId;
  }

  if (requestedTenantId === undefined || requestedTenantId.length === 0) {
    throw new AuthError(
      400,
      "tenant_id_required",
      "tenant_id is required for platform admin operations",
    );
  }
  assertUtf8MaxBytes(requestedTenantId, "tenant_id", MAX_IDENTIFIER_BYTES);

  const tenant = await getTenantById(db, requestedTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }
  return tenant.id;
}

export function assertRecordGroupAccess(auth: AuthContext, rowGroupId: string): void {
  assertGroupAllowed(auth, rowGroupId);
}

export async function getEpisodeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EpisodeRecord | null> {
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new AuthError(400, "invalid_input", "uuid must be a non-empty string");
  }
  if (
    auth.kind !== "bootstrap" &&
    auth.allowedGroupIds !== null &&
    auth.allowedGroupIds.length === 0
  ) {
    throw new AuthError(403, "group_forbidden", "API key denies all groups");
  }

  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id, content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
    )
    .bind(tenantId, uuid)
    .first<EpisodeRecord>();

  if (!row) {
    return null;
  }

  assertRecordGroupAccess(auth, row.group_id);
  return row;
}

export async function getEdgeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EdgeRecord | null> {
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new AuthError(400, "invalid_input", "uuid must be a non-empty string");
  }
  if (
    auth.kind !== "bootstrap" &&
    auth.allowedGroupIds !== null &&
    auth.allowedGroupIds.length === 0
  ) {
    throw new AuthError(403, "group_forbidden", "API key denies all groups");
  }

  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes FROM edges WHERE tenant_id = ? AND uuid = ? LIMIT 1",
    )
    .bind(tenantId, uuid)
    .first<EdgeRecord>();

  if (!row) {
    return null;
  }

  assertRecordGroupAccess(auth, row.group_id);
  return row;
}
