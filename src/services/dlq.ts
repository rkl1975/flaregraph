import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import {
  claimDlqEntryForReplay,
  getIngestionDlqById,
  listIngestionDlq,
  releaseDlqEntryClaim,
} from "../db/dlq";
import type { IngestionDlqRecord } from "../db/types";
import { ListDlqSchema, ReplayDlqSchema } from "../schemas/admin";
import type { AddEpisodeParams } from "../types/workflows";
import { parseInput, ServiceError } from "./errors";
import { requireWorkflowBinding, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

export interface ListDlqResult {
  tenant_id: string;
  entries: IngestionDlqRecord[];
  count: number;
}

export async function listDlqService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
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

function buildReplayParamsFromDlq(
  entry: IngestionDlqRecord,
  nowMs: number,
  authorizedByKeyId: string,
): AddEpisodeParams {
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
    authorizedByKeyId,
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
  input: unknown,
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

  const replayParams = buildReplayParamsFromDlq(claimed, nowMs, auth.keyId);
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
