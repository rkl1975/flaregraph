import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import {
  claimDlqEntryForReplay,
  getIngestionDlqById,
  listIngestionDlq,
  releaseDlqEntryClaim,
} from "../db/dlq";
import { resolveTargetTenantId } from "../db/tenants";
import type { IngestionDlqRecord } from "../db/types";
import { ListDlqSchema, ReplayDlqSchema } from "../schemas/admin";
import { AddMemorySchema } from "../schemas/core";
import {
  BoundedTypeHintRecordSchema,
  canonicalizeIsoTimestamp,
  RecordIdSchema,
} from "../schemas/primitives";
import { normalizeEpisodeContent } from "../security/ingest-hygiene";
import type { AddEpisodeParams } from "../types/workflows";
import { assertNoEpisodeConflict, parseInput, ServiceError } from "./errors";
import { requireWorkflowBinding, type ServiceRuntimeDeps } from "./runtime";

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
  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);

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

interface AuthoritativeEpisodeRow {
  group_id: string;
  name: string;
  source: string;
  source_description: string | null;
  created_by_key_id: string | null;
  agent_id: string | null;
  content: string;
  reference_time: string;
  saga: string | null;
  saga_previous_episode_uuid: string | null;
}

function containsRedactionMarker(value: unknown, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") {
    return value.includes("[REDACTED]") || value.includes("[REDACTED_PRIVATE_KEY]");
  }
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsRedactionMarker(item, seen));
  }
  for (const [key, entryVal] of Object.entries(value)) {
    if (containsRedactionMarker(key, seen) || containsRedactionMarker(entryVal, seen)) {
      return true;
    }
  }
  return false;
}

function validateDlqTypeHints(
  rawValue: unknown,
  fieldName: string,
): Record<string, string | number | boolean> | undefined {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }
  if (containsRedactionMarker(rawValue)) {
    throw new ServiceError(
      409,
      "dlq_payload_redacted",
      `Cannot replay DLQ entry: stored ${fieldName} was redacted. Resubmit the episode via POST /v1/episodes.`,
    );
  }
  const parsed = BoundedTypeHintRecordSchema.safeParse(rawValue);
  if (!parsed.success) {
    throw new ServiceError(
      409,
      "dlq_payload_invalid",
      `Cannot replay DLQ entry: stored ${fieldName} failed schema validation`,
    );
  }
  return parsed.data;
}

function parseRawDlqPayload(raw: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function buildReplayParamsFromDlq(
  entry: IngestionDlqRecord,
  rawPayload: Record<string, unknown>,
  episodeRow: AuthoritativeEpisodeRow | null,
  nowMs: number,
  authorizedByKeyId: string,
): AddEpisodeParams {
  const episodeUuid =
    entry.episode_uuid ?? asNonEmptyString(rawPayload.episodeUuid)?.trim() ?? crypto.randomUUID();
  const sourceDescription = episodeRow
    ? (episodeRow.source_description ?? undefined)
    : asString(rawPayload.sourceDescription);
  const createdByKeyId = episodeRow
    ? (episodeRow.created_by_key_id ?? undefined)
    : asString(rawPayload.createdByKeyId);
  const agentId = episodeRow ? (episodeRow.agent_id ?? undefined) : asString(rawPayload.agentId);
  const saga = episodeRow ? (episodeRow.saga ?? undefined) : asString(rawPayload.saga);
  const sagaPreviousEpisodeUuid = episodeRow
    ? (episodeRow.saga_previous_episode_uuid ?? undefined)
    : asString(rawPayload.sagaPreviousEpisodeUuid);
  const entityTypes = validateDlqTypeHints(rawPayload.entityTypes, "entityTypes");
  const edgeTypes = validateDlqTypeHints(rawPayload.edgeTypes, "edgeTypes");

  return {
    tenantId: entry.tenant_id,
    groupId: entry.group_id,
    episodeUuid,
    name: episodeRow?.name ?? asNonEmptyString(rawPayload.name) ?? `dlq-replay-${episodeUuid}`,
    source: episodeRow?.source ?? asNonEmptyString(rawPayload.source) ?? "text",
    ...(sourceDescription !== undefined ? { sourceDescription } : {}),
    ...(createdByKeyId !== undefined ? { createdByKeyId } : {}),
    authorizedByKeyId,
    ...(agentId !== undefined ? { agentId } : {}),
    content: episodeRow?.content ?? asString(rawPayload.content) ?? "",
    referenceTime:
      episodeRow?.reference_time ??
      asNonEmptyString(rawPayload.referenceTime) ??
      new Date(nowMs).toISOString(),
    ...(saga !== undefined ? { saga } : {}),
    ...(sagaPreviousEpisodeUuid !== undefined ? { sagaPreviousEpisodeUuid } : {}),
    ...(entityTypes !== undefined ? { entityTypes } : {}),
    ...(edgeTypes !== undefined ? { edgeTypes } : {}),
    replay: true,
  };
}

function dlqPayloadInvalid(): ServiceError {
  return new ServiceError(
    409,
    "dlq_payload_invalid",
    "Cannot replay DLQ entry: stored payload failed episode schema validation. Resubmit the episode via POST /v1/episodes.",
  );
}

/**
 * Re-runs the shared add_memory episode rules on params reconstructed from a raw DLQ payload
 * (no authoritative episode row), so malformed payloads never reach the workflow.
 */
function validateReconstructedReplayParams(params: AddEpisodeParams): AddEpisodeParams {
  const parsed = AddMemorySchema.safeParse({
    name: params.name,
    content: params.content,
    group_id: params.groupId,
    source: params.source,
    source_description: params.sourceDescription,
    agent_id: params.agentId,
    reference_time: params.referenceTime,
    uuid: params.episodeUuid,
    saga: params.saga,
    saga_previous_episode_uuid: params.sagaPreviousEpisodeUuid,
    entity_types: params.entityTypes,
    edge_types: params.edgeTypes,
  });
  if (
    !parsed.success ||
    parsed.data.group_id !== params.groupId ||
    parsed.data.uuid !== params.episodeUuid ||
    (params.createdByKeyId !== undefined &&
      !RecordIdSchema.safeParse(params.createdByKeyId).success)
  ) {
    throw dlqPayloadInvalid();
  }
  const normalized = normalizeEpisodeContent(params.content, parsed.data.source);
  if (!normalized.ok) {
    throw dlqPayloadInvalid();
  }
  return {
    ...params,
    source: parsed.data.source,
    content: normalized.content,
    referenceTime: canonicalizeIsoTimestamp(params.referenceTime),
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
    targetTenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);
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

  const rawPayload = parseRawDlqPayload(existing.payload);
  const candidateEpisodeUuid =
    existing.episode_uuid ?? asNonEmptyString(rawPayload.episodeUuid)?.trim();
  let episodeRow: AuthoritativeEpisodeRow | null = null;
  if (candidateEpisodeUuid) {
    // Only readable groups are consulted so an episode in an unauthorized group is treated
    // exactly like a missing one (no cross-group existence oracle).
    const readableGroups = resolveReadableGroupIds(auth);
    const readableGroupsJson = readableGroups === null ? null : JSON.stringify(readableGroups);
    episodeRow = await deps.db
      .prepare(
        `SELECT group_id, name, source, source_description, created_by_key_id, agent_id,
                content, reference_time, saga, saga_previous_episode_uuid
           FROM episodes
          WHERE tenant_id = ? AND uuid = ?
            AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?)))
          LIMIT 1`,
      )
      .bind(targetTenantId, candidateEpisodeUuid, readableGroupsJson, readableGroupsJson)
      .first<AuthoritativeEpisodeRow>();
    if (episodeRow && episodeRow.group_id !== existing.group_id) {
      assertNoEpisodeConflict(candidateEpisodeUuid, episodeRow.group_id, existing.group_id, true);
    }
  }

  if (!episodeRow) {
    const rawContent = asString(rawPayload.content);
    if (
      !rawContent ||
      rawContent.trim().length === 0 ||
      containsRedactionMarker(rawContent) ||
      containsRedactionMarker(rawPayload.name) ||
      containsRedactionMarker(rawPayload.sourceDescription) ||
      containsRedactionMarker(rawPayload.agentId) ||
      containsRedactionMarker(rawPayload.saga) ||
      containsRedactionMarker(rawPayload.sagaPreviousEpisodeUuid) ||
      containsRedactionMarker(rawPayload.source) ||
      containsRedactionMarker(rawPayload.referenceTime) ||
      containsRedactionMarker(rawPayload.createdByKeyId) ||
      (!existing.episode_uuid && containsRedactionMarker(rawPayload.episodeUuid))
    ) {
      throw new ServiceError(
        409,
        "dlq_payload_redacted",
        "Cannot replay DLQ entry: source episode does not exist and stored DLQ payload was redacted. Resubmit the episode via POST /v1/episodes.",
      );
    }
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const builtParams = buildReplayParamsFromDlq(existing, rawPayload, episodeRow, nowMs, auth.keyId);
  const replayParams = episodeRow ? builtParams : validateReconstructedReplayParams(builtParams);

  const claimed = await claimDlqEntryForReplay(deps.db, targetTenantId, parsed.id, nowMs);
  if (!claimed) {
    throw new ServiceError(
      409,
      "dlq_already_replayed",
      `DLQ entry '${parsed.id}' has already been replayed`,
    );
  }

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
