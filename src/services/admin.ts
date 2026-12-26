import { generateApiKey } from "../auth/keys";
import {
  assertCanMintKey,
  assertUtf8MaxBytes,
  requireBootstrapAdmin,
  requireScope,
} from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { getApiKeyById, insertApiKey, listChildApiKeyIds, revokeApiKey } from "../db/api-keys";
import { createTenant, getTenantById } from "../db/tenants";
import type { ApiKeyRecord, TenantRecord } from "../db/types";
import {
  CreateKeySchema,
  CreateTenantSchema,
  RevokeKeySchema,
  type RevokeKeySchemaInput,
} from "../schemas/admin";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { parseInput, ServiceError } from "./errors";
import {
  normalizeCamelAliases,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export async function createTenantService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<{ tenant: TenantRecord }> {
  requireBootstrapAdmin(auth);
  const parsed = parseInput(CreateTenantSchema, input);
  assertUtf8MaxBytes(parsed.id, "tenant_id", MAX_IDENTIFIER_BYTES);

  const existing = await getTenantById(deps.db, parsed.id);
  if (existing) {
    throw new ServiceError(409, "tenant_exists", `Tenant '${parsed.id}' already exists`);
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const tenant = await createTenant(deps.db, {
    id: parsed.id,
    name: parsed.name,
    llmProvider: parsed.llm_provider ?? null,
    embeddingProvider: parsed.embedding_provider ?? null,
    decisionProvider: parsed.decision_provider ?? null,
    createdAt: new Date(nowMs).toISOString(),
  });

  return { tenant };
}

export interface CreateKeyResult {
  key: ApiKeyRecord;
  api_key: string;
}

export async function createKeyService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<CreateKeyResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(CreateKeySchema, input);
  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const requestedAllowedGroupIds = parsed.allowed_group_ids ?? null;
  const requestedExpiresAt = parsed.expires_at ?? null;
  const createdAt = deps.nowMs?.() ?? Date.now();
  if (requestedExpiresAt !== null && requestedExpiresAt <= createdAt) {
    throw new AuthError(400, "invalid_input", "expires_at must be in the future");
  }
  assertCanMintKey(
    auth,
    targetTenantId,
    parsed.scopes,
    requestedAllowedGroupIds,
    requestedExpiresAt,
  );

  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const generated = await generateApiKey(deps.env.API_KEY_PEPPER);
  const createdByKeyId = auth.kind === "bootstrap" ? "bootstrap" : auth.keyId;
  const record = await insertApiKey(deps.db, {
    id: generated.keyId,
    tenantId: targetTenantId,
    keyHash: generated.keyHash,
    label: parsed.label ?? null,
    scopes: parsed.scopes,
    allowedGroupIds: parsed.allowed_group_ids ?? null,
    createdAt,
    expiresAt: requestedExpiresAt,
    createdByKeyId,
  });

  deps.logger?.info("key_minted", {
    key_id: record.id,
    tenant_id: targetTenantId,
    created_by_key_id: createdByKeyId,
    scopes: record.scopes,
    allowed_group_ids: record.allowed_group_ids,
    expires_at: record.expires_at,
  });

  return {
    key: record,
    api_key: generated.rawKey,
  };
}

export interface RevokeKeyResult {
  revoked: boolean;
  key_id: string;
  tenant_id: string;
  revoked_at: number;
}

export async function revokeKeyService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<IssueConfirmTokenResult | RevokeKeyResult> {
  requireScope(auth, "admin");
  const parsed: RevokeKeySchemaInput = parseInput(
    RevokeKeySchema,
    normalizeCamelAliases(input, {
      tenantId: "tenant_id",
      dryRun: "dry_run",
      confirmToken: "confirm_token",
    }),
  );
  if (!parsed.id) {
    throw new AuthError(400, "invalid_input", "key id is required");
  }

  let targetTenantId: string;
  let keyRecord: ApiKeyRecord | null;

  if (auth.kind === "bootstrap") {
    const requestedTenantId =
      parsed.tenant_id ?? (auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
    keyRecord = await getApiKeyById(deps.db, parsed.id, requestedTenantId);
    if (!keyRecord) {
      throw new AuthError(404, "key_not_found", `API key '${parsed.id}' not found`);
    }
    targetTenantId = keyRecord.tenant_id;
  } else {
    targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
    keyRecord = await getApiKeyById(deps.db, parsed.id, targetTenantId);
    if (!keyRecord) {
      throw new AuthError(404, "key_not_found", `API key '${parsed.id}' not found`);
    }
    if (auth.allowedGroupIds !== null) {
      if (auth.allowedGroupIds.length === 0) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key with no allowed groups cannot revoke API keys",
        );
      }
      if (keyRecord.allowed_group_ids === null) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key cannot revoke an unrestricted tenant API key",
        );
      }
      const targetGroups = keyRecord.allowed_group_ids;
      const allowedSet = new Set(auth.allowedGroupIds);
      if (targetGroups.length === 0 || targetGroups.some((g) => !allowedSet.has(g))) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key can only revoke keys scoped within its allowed groups",
        );
      }
    }
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const childKeyIds = await listChildApiKeyIds(deps.db, targetTenantId, keyRecord.id);
  const impact = {
    key_id: keyRecord.id,
    tenant_id: targetTenantId,
    already_revoked: keyRecord.revoked_at !== null,
    child_key_count: childKeyIds.length,
    child_key_ids: childKeyIds,
  };
  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId: targetTenantId,
    action: "revoke_key",
    params: { tenant_id: targetTenantId, key_id: keyRecord.id },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs,
    getImpact: () => impact,
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const revoked = await revokeApiKey(deps.db, targetTenantId, keyRecord.id, nowMs);
  return {
    revoked,
    key_id: keyRecord.id,
    tenant_id: targetTenantId,
    revoked_at: nowMs,
  };
}
