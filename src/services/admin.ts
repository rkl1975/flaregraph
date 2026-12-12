import {
  assertGroupAllowed,
  assertUtf8MaxBytes,
  generateApiKey,
  MAX_IDENTIFIER_BYTES,
  resolveReadableGroupIds,
} from "../auth/keys";
import {
  type AuthContext,
  AuthError,
  assertCanMintKey,
  requireBootstrapAdmin,
  requireScope,
  type Scope,
} from "../auth/scopes";
import {
  claimDlqEntryForReplay,
  getIngestionDlqById,
  listIngestionDlq,
  releaseDlqEntryClaim,
} from "../db/dlq";
import {
  createTenant,
  getApiKeyById,
  getTenantById,
  insertApiKey,
  revokeApiKey,
} from "../db/tenants";
import type { ApiKeyRecord, IngestionDlqRecord, TenantRecord } from "../db/types";
import {
  CreateKeySchema,
  type CreateKeySchemaInput,
  CreateTenantSchema,
  type CreateTenantSchemaInput,
  type GetStatusInput,
  GetStatusSchema,
  type ListDlqInput,
  ListDlqSchema,
  type ReplayDlqInput,
  ReplayDlqSchema,
  RevokeKeySchema,
  type RevokeKeySchemaInput,
} from "../schemas/graphiti";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { AddEpisodeParams } from "../types/workflows";
import { parseInput, ServiceError } from "./errors";
import { listTenantRegisteredGroupIds } from "./groups";
import {
  requireWorkflowBinding,
  resolveAiForTenant,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export const FREE_TIER_VECTOR_LIMIT = 6510;
export const VECTOR_CAPACITY_WARNING_RATIO = 0.8;
export const VECTOR_CAPACITY_WARNING_THRESHOLD = Math.ceil(
  FREE_TIER_VECTOR_LIMIT * VECTOR_CAPACITY_WARNING_RATIO,
); // 5208

export interface StatusCounts {
  episodes: number;
  entities: number;
  edges: number;
  communities: number;
  sagas: number;
  dlq_pending: number;
}

export interface StatusProviderSummary {
  extraction: { provider: string; model: string };
  embedding: { provider: string; model: string };
  decision: { provider: string; model: string };
}

export interface GetStatusResult {
  status: "ok";
  tenant_id: string;
  counts: StatusCounts;
  registered_groups: string[];
  providers: StatusProviderSummary;
  vector_capacity_warning: boolean;
  vector_count?: number;
}

export async function getStatusService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: GetStatusInput,
): Promise<GetStatusResult> {
  requireScope(auth, "read");
  const parsed = parseInput(GetStatusSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(auth);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const groupClause =
    allowedGroups !== null ? ` AND group_id IN (${allowedGroups.map(() => "?").join(", ")})` : "";
  const countBindings: unknown[] =
    allowedGroups !== null ? [tenantId, ...allowedGroups] : [tenantId];

  const [
    episodesRow,
    entitiesRow,
    edgesRow,
    communitiesRow,
    sagasRow,
    dlqRow,
    registeredGroups,
    vecDescribe,
  ] = await Promise.all([
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ingestion_dlq WHERE tenant_id = ? AND replayed_at IS NULL${groupClause}`,
      )
      .bind(...countBindings)
      .first<{ count: number }>(),
    listTenantRegisteredGroupIds(deps.db, tenantId, allowedGroups),
    deps.vectorize.describe(),
  ]);

  const tenantAi = resolveAiForTenant(deps, tenant);
  const vectorCount = Number(vecDescribe.vectorCount ?? 0);
  const vectorCapacityWarning = vectorCount >= VECTOR_CAPACITY_WARNING_THRESHOLD;
  const isAdmin = auth.kind === "bootstrap" || auth.scopes.includes("admin");

  return {
    status: "ok",
    tenant_id: tenantId,
    counts: {
      episodes: Number(episodesRow?.count ?? 0),
      entities: Number(entitiesRow?.count ?? 0),
      edges: Number(edgesRow?.count ?? 0),
      communities: Number(communitiesRow?.count ?? 0),
      sagas: Number(sagasRow?.count ?? 0),
      dlq_pending: Number(dlqRow?.count ?? 0),
    },
    registered_groups: registeredGroups,
    providers: {
      extraction: {
        provider: tenantAi.extraction.providerName,
        model: tenantAi.extraction.model,
      },
      embedding: {
        provider: tenantAi.embedding.providerName,
        model: tenantAi.embedding.model,
      },
      decision: {
        provider: tenantAi.decision.providerName,
        model: tenantAi.decision.model,
      },
    },
    vector_capacity_warning: vectorCapacityWarning,
    ...(isAdmin ? { vector_count: vectorCount } : {}),
  };
}

export async function createTenantService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: CreateTenantSchemaInput,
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
  input: CreateKeySchemaInput,
): Promise<CreateKeyResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(CreateKeySchema, input);
  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const requestedAllowedGroupIds = parsed.allowed_group_ids ?? null;
  (
    assertCanMintKey as (
      auth: AuthContext,
      targetTenantId: string,
      requestedScopes: Scope[],
      requestedAllowedGroupIds?: string[] | null,
    ) => void
  )(auth, targetTenantId, parsed.scopes, requestedAllowedGroupIds);

  if (auth.kind !== "bootstrap" && auth.allowedGroupIds !== null) {
    if (auth.allowedGroupIds.length === 0) {
      throw new AuthError(403, "group_forbidden", "API key denies all groups");
    }
    if (requestedAllowedGroupIds === null) {
      throw new AuthError(
        403,
        "group_forbidden",
        "Group-restricted admin key cannot mint unrestricted keys",
      );
    }
    for (const gid of requestedAllowedGroupIds) {
      if (!auth.allowedGroupIds.includes(gid)) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key cannot mint keys for unauthorized groups",
        );
      }
    }
  }

  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const generated = await generateApiKey(deps.env.API_KEY_PEPPER);
  const createdAt = deps.nowMs?.() ?? Date.now();
  const record = await insertApiKey(deps.db, {
    id: generated.keyId,
    tenantId: targetTenantId,
    keyHash: generated.keyHash,
    label: parsed.label ?? null,
    scopes: parsed.scopes,
    allowedGroupIds: parsed.allowed_group_ids ?? null,
    createdAt,
    expiresAt: parsed.expires_at ?? null,
  });

  return {
    key: record,
    api_key: generated.rawKey,
  };
}

export interface RevokeKeyServiceInput {
  id: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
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
  input: RevokeKeyServiceInput,
): Promise<IssueConfirmTokenResult | RevokeKeyResult> {
  requireScope(auth, "admin");
  const parsed: RevokeKeySchemaInput = parseInput(RevokeKeySchema, {
    id: input?.id,
    tenant_id: input?.tenant_id ?? input?.tenantId,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });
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
  const impact = {
    key_id: keyRecord.id,
    tenant_id: targetTenantId,
    already_revoked: keyRecord.revoked_at !== null,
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

export interface ListDlqResult {
  tenant_id: string;
  entries: IngestionDlqRecord[];
  count: number;
}

export async function listDlqService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: ListDlqInput,
): Promise<ListDlqResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ListDlqSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(
    auth,
    parsed.group_id !== undefined ? [parsed.group_id] : undefined,
  );
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const entries = await listIngestionDlq(deps.db, tenantId, {
    groupIds: allowedGroups,
    includeReplayed: parsed.include_replayed,
    limit: parsed.limit,
  });

  return {
    tenant_id: tenantId,
    entries,
    count: entries.length,
  };
}

export interface ReplayDlqResult {
  workflow_id: string;
  dlq_id: string;
  tenant_id: string;
  group_id: string;
  episode_uuid: string;
  status: "queued";
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function buildReplayParamsFromDlq(entry: IngestionDlqRecord, nowMs: number): AddEpisodeParams {
  let rawPayload: Record<string, unknown> = {};
  try {
    rawPayload = asRecord(JSON.parse(entry.payload)) ?? {};
  } catch {
    rawPayload = {};
  }

  const episodeUuid =
    entry.episode_uuid ?? asNonEmptyString(rawPayload.episodeUuid)?.trim() ?? crypto.randomUUID();
  const sourceDescription = asString(rawPayload.sourceDescription);
  const createdByKeyId = asString(rawPayload.createdByKeyId);
  const agentId = asString(rawPayload.agentId);
  const saga = asString(rawPayload.saga);
  const sagaPreviousEpisodeUuid = asString(rawPayload.sagaPreviousEpisodeUuid);
  const entityTypes = asRecord(rawPayload.entityTypes);
  const edgeTypes = asRecord(rawPayload.edgeTypes);

  return {
    tenantId: entry.tenant_id,
    groupId: entry.group_id,
    episodeUuid,
    name: asNonEmptyString(rawPayload.name) ?? `dlq-replay-${episodeUuid}`,
    source: asNonEmptyString(rawPayload.source) ?? "text",
    ...(sourceDescription !== undefined ? { sourceDescription } : {}),
    ...(createdByKeyId !== undefined ? { createdByKeyId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    content: asString(rawPayload.content) ?? "",
    referenceTime: asNonEmptyString(rawPayload.referenceTime) ?? new Date(nowMs).toISOString(),
    ...(saga !== undefined ? { saga } : {}),
    ...(sagaPreviousEpisodeUuid !== undefined ? { sagaPreviousEpisodeUuid } : {}),
    ...(entityTypes !== undefined ? { entityTypes } : {}),
    ...(edgeTypes !== undefined ? { edgeTypes } : {}),
    replay: true,
  };
}

export async function replayDlqService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: ReplayDlqInput,
): Promise<ReplayDlqResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ReplayDlqSchema, input);
  const workflowBinding = requireWorkflowBinding<AddEpisodeParams>(
    deps.env.ADD_EPISODE_WORKFLOW,
    "ADD_EPISODE_WORKFLOW",
  );

  let targetTenantId: string;
  let existing: IngestionDlqRecord | null;

  if (auth.kind === "bootstrap") {
    const requestedTenantId =
      parsed.tenant_id ?? (auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
    existing = await getIngestionDlqById(deps.db, parsed.id, requestedTenantId);
    if (!existing) {
      throw new AuthError(404, "dlq_not_found", `DLQ entry '${parsed.id}' not found`);
    }
    targetTenantId = existing.tenant_id;
  } else {
    targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
    existing = await getIngestionDlqById(deps.db, parsed.id, targetTenantId);
    if (!existing) {
      throw new AuthError(404, "dlq_not_found", `DLQ entry '${parsed.id}' not found`);
    }
    assertGroupAllowed(auth, existing.group_id);
  }

  if (existing.replayed_at !== null) {
    throw new ServiceError(
      409,
      "dlq_already_replayed",
      `DLQ entry '${parsed.id}' has already been replayed`,
    );
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const claimed = await claimDlqEntryForReplay(deps.db, targetTenantId, parsed.id, nowMs);
  if (!claimed) {
    throw new ServiceError(
      409,
      "dlq_already_replayed",
      `DLQ entry '${parsed.id}' has already been replayed`,
    );
  }

  const replayParams = buildReplayParamsFromDlq(claimed, nowMs);
  let instance: WorkflowInstance;
  try {
    instance = await workflowBinding.create({ params: replayParams });
  } catch (err) {
    await releaseDlqEntryClaim(deps.db, targetTenantId, parsed.id, nowMs);
    throw err;
  }

  return {
    workflow_id: instance.id,
    dlq_id: claimed.id,
    tenant_id: claimed.tenant_id,
    group_id: claimed.group_id,
    episode_uuid: replayParams.episodeUuid,
    status: "queued",
  };
}
