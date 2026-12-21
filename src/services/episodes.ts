import { assertGroupAllowed, resolveReadableGroupIds, sha256Hex } from "../auth/keys";
import { type AuthContext, AuthError, requireScope, requireScopes } from "../auth/scopes";
import { isFeatureFlagEnabled } from "../config/flags";
import { chunkArray, D1_MAX_IN_PARAMS, runD1Batches } from "../db/batch";
import { getEpisodeWithGroupCheck } from "../db/tenants";
import type { EntityRecord, EpisodeRecord } from "../db/types";
import {
  AddMemoryBatchSchema,
  AddMemorySchema,
  type DeleteEpisodeInput,
  DeleteEpisodeSchema,
  GetEpisodeEntitiesSchema,
  GetEpisodesSchema,
} from "../schemas/graphiti";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { detectSecretInEpisodeFields, normalizeEpisodeContent } from "../security/ingest-hygiene";
import type { AddEpisodeParams } from "../types/workflows";
import type { VectorDeleteRecord } from "../vector/client";
import {
  deriveIngestWorkflowId,
  fitsCloudflareQueueMessage,
  serializedQueueMessageBytes,
} from "../workflows/ingest-queue";
import { parseInput, ServiceError } from "./errors";
import { assertGroupRegisteredIfStrict } from "./groups";
import {
  deleteVectorsIfPresent,
  normalizeCamelAliases,
  parseJsonStringArray,
  requireWorkflowBinding,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export interface AddMemoryResult {
  workflow_id: string;
  episode_uuid: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export interface AddMemoryBatchResult {
  queued: number;
  episodes: AddMemoryResult[];
}

function assertNoEpisodeConflict(
  uuid: string,
  existingGroupId: string,
  incomingGroupId: string,
  contentMatches: boolean,
): void {
  if (existingGroupId !== incomingGroupId) {
    throw new ServiceError(
      409,
      "episode_group_conflict",
      `Episode '${uuid}' already exists in group '${existingGroupId}'`,
    );
  }
  if (!contentMatches) {
    throw new ServiceError(
      409,
      "episode_conflict",
      `Episode '${uuid}' already exists with different content`,
    );
  }
}

async function prepareEpisodeParams(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<AddEpisodeParams> {
  const parsed = parseInput(AddMemorySchema, input);
  const groupId = parsed.group_id;
  assertGroupAllowed(auth, groupId);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  await assertGroupRegisteredIfStrict(deps.db, auth, tenantId, groupId);

  const episodeUuid = parsed.uuid ?? crypto.randomUUID();
  const rawContent = [parsed.episode_body, parsed.content].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (!rawContent) {
    throw new ServiceError(
      400,
      "invalid_input",
      "Either episode_body or content must be a non-empty non-whitespace string",
    );
  }

  const normalized = normalizeEpisodeContent(rawContent, parsed.source);
  if (!normalized.ok) {
    throw new ServiceError(400, normalized.code, normalized.message);
  }
  const content = normalized.content;
  const nowMs = deps.nowMs?.() ?? Date.now();
  const referenceTime = parsed.reference_time ?? new Date(nowMs).toISOString();

  const params: AddEpisodeParams = {
    tenantId,
    groupId,
    episodeUuid,
    name: parsed.name,
    source: parsed.source,
    ...(parsed.source_description !== undefined
      ? { sourceDescription: parsed.source_description }
      : {}),
    createdByKeyId: auth.keyId,
    ...(parsed.agent_id !== undefined ? { agentId: parsed.agent_id } : {}),
    content,
    referenceTime,
    ...(parsed.saga !== undefined ? { saga: parsed.saga } : {}),
    ...(parsed.saga_previous_episode_uuid !== undefined
      ? { sagaPreviousEpisodeUuid: parsed.saga_previous_episode_uuid }
      : {}),
    ...(parsed.entity_types !== undefined ? { entityTypes: parsed.entity_types } : {}),
    ...(parsed.edge_types !== undefined ? { edgeTypes: parsed.edge_types } : {}),
  };

  const secretMatch = detectSecretInEpisodeFields({ ...params, uuid: parsed.uuid });
  if (secretMatch) {
    throw new ServiceError(
      400,
      "secret_detected",
      `Episode rejected: detected potential secret or credential (${secretMatch.category}). Remove secrets before storing in memory.`,
    );
  }

  const contentSha256 = await sha256Hex(content);
  if (parsed.uuid !== undefined) {
    const existingEpisode = await deps.db
      .prepare(
        "SELECT group_id, content_sha256 FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
      )
      .bind(tenantId, parsed.uuid)
      .first<{ group_id: string; content_sha256: string }>();

    if (existingEpisode) {
      assertGroupAllowed(auth, existingEpisode.group_id);
      assertNoEpisodeConflict(
        parsed.uuid,
        existingEpisode.group_id,
        groupId,
        existingEpisode.content_sha256 === contentSha256,
      );
    }
  }

  return params;
}

function toQueuedEpisodeResult(workflowId: string, params: AddEpisodeParams): AddMemoryResult {
  return {
    workflow_id: workflowId,
    episode_uuid: params.episodeUuid,
    tenant_id: params.tenantId,
    group_id: params.groupId,
    status: "queued",
  };
}

async function dispatchEpisodeWorkflowDirectly(
  deps: ServiceRuntimeDeps,
  params: AddEpisodeParams,
): Promise<AddMemoryResult> {
  const workflowBinding = requireWorkflowBinding<AddEpisodeParams>(
    deps.env.ADD_EPISODE_WORKFLOW,
    "ADD_EPISODE_WORKFLOW",
  );
  const instance = await workflowBinding.create({ params });
  return toQueuedEpisodeResult(instance.id, params);
}

export async function addMemoryService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<AddMemoryResult> {
  requireScope(auth, "write");
  const params = await prepareEpisodeParams(deps, auth, input);

  const useQueue =
    isFeatureFlagEnabled(deps.env.FEATURE_INGEST_QUEUE) &&
    deps.env.INGEST_QUEUE !== undefined &&
    typeof deps.env.INGEST_QUEUE.send === "function";

  if (useQueue && deps.env.INGEST_QUEUE && fitsCloudflareQueueMessage(params)) {
    const workflowId = await deriveIngestWorkflowId(params.tenantId, params.episodeUuid);
    await deps.env.INGEST_QUEUE.send(params);
    return toQueuedEpisodeResult(workflowId, params);
  }

  return dispatchEpisodeWorkflowDirectly(deps, params);
}

export async function addMemoryBatchService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<AddMemoryBatchResult> {
  requireScope(auth, "write");
  const parsed = parseInput(AddMemoryBatchSchema, input);

  const prepared: AddEpisodeParams[] = [];
  const seen = new Map<string, { groupId: string; content: string }>();
  for (const episode of parsed.episodes) {
    const params = await prepareEpisodeParams(deps, auth, episode);
    const key = `${params.tenantId}\0${params.episodeUuid}`;
    const prev = seen.get(key);
    if (prev) {
      assertNoEpisodeConflict(
        params.episodeUuid,
        prev.groupId,
        params.groupId,
        prev.content === params.content,
      );
    } else {
      seen.set(key, { groupId: params.groupId, content: params.content });
    }
    prepared.push(params);
  }

  const useQueue =
    isFeatureFlagEnabled(deps.env.FEATURE_INGEST_QUEUE) &&
    deps.env.INGEST_QUEUE !== undefined &&
    typeof deps.env.INGEST_QUEUE.sendBatch === "function";

  if (useQueue && deps.env.INGEST_QUEUE) {
    // Cloudflare Queues caps sendBatch() at 256 KB total; chunk conservatively at 200 KB.
    const MAX_SEND_BATCH_BYTES = 200_000;
    const directParams = new Set<AddEpisodeParams>();
    let chunk: Array<{ body: AddEpisodeParams }> = [];
    let chunkBytes = 0;

    for (const body of prepared) {
      if (!fitsCloudflareQueueMessage(body)) {
        directParams.add(body);
        continue;
      }

      const msgBytes = serializedQueueMessageBytes(body) + 64;
      if (chunk.length > 0 && chunkBytes + msgBytes > MAX_SEND_BATCH_BYTES) {
        await deps.env.INGEST_QUEUE.sendBatch(chunk);
        chunk = [];
        chunkBytes = 0;
      }
      chunk.push({ body });
      chunkBytes += msgBytes;
    }
    if (chunk.length > 0) {
      await deps.env.INGEST_QUEUE.sendBatch(chunk);
    }

    const episodes: AddMemoryResult[] = [];
    for (const params of prepared) {
      if (directParams.has(params)) {
        episodes.push(await dispatchEpisodeWorkflowDirectly(deps, params));
        continue;
      }
      const workflowId = await deriveIngestWorkflowId(params.tenantId, params.episodeUuid);
      episodes.push(toQueuedEpisodeResult(workflowId, params));
    }

    return {
      queued: prepared.length,
      episodes,
    };
  }

  const episodes: AddMemoryResult[] = [];
  for (const params of prepared) {
    episodes.push(await dispatchEpisodeWorkflowDirectly(deps, params));
  }

  return {
    queued: episodes.length,
    episodes,
  };
}

export interface GetEpisodesResult {
  tenant_id: string;
  episodes: EpisodeRecord[];
  count: number;
}

export async function getEpisodesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<GetEpisodesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(GetEpisodesSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(
    auth,
    parsed.group_id !== undefined ? [parsed.group_id] : undefined,
  );
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  bindings.push(parsed.last_n);

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id, content,
              content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
         FROM episodes
        WHERE ${conditions.join(" AND ")}
        ORDER BY reference_time DESC, created_at DESC, uuid ASC
        LIMIT ?`,
    )
    .bind(...bindings)
    .all<EpisodeRecord>();

  const episodes = res.results ?? [];
  return {
    tenant_id: tenantId,
    episodes,
    count: episodes.length,
  };
}

export interface GetEpisodeEntitiesResult {
  episode: EpisodeRecord;
  entities: EntityRecord[];
  count: number;
}

export async function getEpisodeEntitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  uuidOrInput: unknown,
): Promise<GetEpisodeEntitiesResult> {
  requireScope(auth, "read");
  const parsed =
    typeof uuidOrInput === "string"
      ? parseInput(GetEpisodeEntitiesSchema, { uuid: uuidOrInput })
      : parseInput(GetEpisodeEntitiesSchema, uuidOrInput);

  const episode = await getEpisodeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!episode) {
    throw new AuthError(404, "episode_not_found", `Episode '${parsed.uuid}' not found`);
  }

  const res = await deps.db
    .prepare(
      `SELECT e.tenant_id, e.uuid, e.group_id, e.name, e.normalized_name,
              e.labels, e.summary, e.text_sha256, e.attributes, e.created_at, e.updated_at
         FROM episode_entities ee
         JOIN entities e
           ON e.tenant_id = ee.tenant_id
          AND e.uuid = ee.entity_uuid
        WHERE ee.tenant_id = ?
          AND ee.episode_uuid = ?
        ORDER BY e.name ASC, e.uuid ASC`,
    )
    .bind(episode.tenant_id, episode.uuid)
    .all<EntityRecord>();

  const entities = res.results ?? [];
  return {
    episode,
    entities,
    count: entities.length,
  };
}

export interface DeleteEpisodeServiceInput {
  uuid: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

export interface DeleteEpisodeImpact {
  episodes: number;
  pruned_edges: number;
  deleted_edges: number;
  deleted_entities: number;
}

export interface DeleteEpisodeResult {
  deleted: true;
  tenant_id: string;
  uuid: string;
  impact: DeleteEpisodeImpact;
}

export async function deleteEpisodeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<IssueConfirmTokenResult | DeleteEpisodeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEpisodeInput = parseInput(
    DeleteEpisodeSchema,
    normalizeCamelAliases(input, {
      tenantId: "tenant_id",
      dryRun: "dry_run",
      confirmToken: "confirm_token",
    }),
  );

  const episode = await getEpisodeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!episode) {
    throw new AuthError(404, "episode_not_found", `Episode '${parsed.uuid}' not found`);
  }

  const tenantId = episode.tenant_id;

  const groupEdgesRes = await deps.db
    .prepare(
      "SELECT uuid, source_node_uuid, target_node_uuid, episodes FROM edges WHERE tenant_id = ? AND group_id = ?",
    )
    .bind(tenantId, episode.group_id)
    .all<{ uuid: string; source_node_uuid: string; target_node_uuid: string; episodes: string }>();

  const edgesToDelete: string[] = [];
  const edgesToPrune: Array<{ uuid: string; remainingEpisodesJson: string }> = [];
  const survivingEdgeEntityUuids = new Set<string>();

  for (const edge of groupEdgesRes.results ?? []) {
    const epList = parseJsonStringArray(edge.episodes);
    const remaining = epList.includes(episode.uuid)
      ? epList.filter((id) => id !== episode.uuid)
      : null;
    if (remaining?.length === 0) {
      edgesToDelete.push(edge.uuid);
      continue;
    }
    if (remaining) {
      edgesToPrune.push({ uuid: edge.uuid, remainingEpisodesJson: JSON.stringify(remaining) });
    }
    survivingEdgeEntityUuids.add(edge.source_node_uuid);
    survivingEdgeEntityUuids.add(edge.target_node_uuid);
  }

  const linkedEntitiesRes = await deps.db
    .prepare("SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?")
    .bind(tenantId, episode.uuid)
    .all<{ entity_uuid: string }>();

  const linkedEntityUuids = Array.from(
    new Set((linkedEntitiesRes.results ?? []).map((row) => row.entity_uuid)),
  );

  const entitiesWithOtherEpisodes = new Set<string>();
  for (const chunk of chunkArray(linkedEntityUuids, D1_MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const otherRes = await deps.db
      .prepare(
        `SELECT DISTINCT entity_uuid
           FROM episode_entities
          WHERE tenant_id = ?
            AND episode_uuid != ?
            AND entity_uuid IN (${placeholders})`,
      )
      .bind(tenantId, episode.uuid, ...chunk)
      .all<{ entity_uuid: string }>();

    for (const row of otherRes.results ?? []) {
      entitiesWithOtherEpisodes.add(row.entity_uuid);
    }
  }

  const orphanedEntityUuids = linkedEntityUuids.filter(
    (entityUuid) =>
      !entitiesWithOtherEpisodes.has(entityUuid) && !survivingEdgeEntityUuids.has(entityUuid),
  );

  const impact: DeleteEpisodeImpact = {
    episodes: 1,
    pruned_edges: edgesToPrune.length,
    deleted_edges: edgesToDelete.length,
    deleted_entities: orphanedEntityUuids.length,
  };

  const nowMs = deps.nowMs?.() ?? Date.now();
  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "delete_episode",
    params: { tenant_id: tenantId, uuid: episode.uuid },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs,
    getImpact: () => ({ ...impact }),
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const vectorDeletes: VectorDeleteRecord[] = [
    ...edgesToDelete.map((uuid) => ({ kind: "f" as const, uuid })),
    ...orphanedEntityUuids.map((uuid) => ({ kind: "e" as const, uuid })),
  ];
  await deleteVectorsIfPresent(deps, tenantId, vectorDeletes);

  const statements: D1PreparedStatement[] = [
    ...edgesToPrune.map((edge) =>
      deps.db
        .prepare("UPDATE edges SET episodes = ? WHERE tenant_id = ? AND uuid = ?")
        .bind(edge.remainingEpisodesJson, tenantId, edge.uuid),
    ),
    ...edgesToDelete.map((edgeUuid) =>
      deps.db
        .prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
        .bind(tenantId, edgeUuid),
    ),
    ...orphanedEntityUuids.map((entityUuid) =>
      deps.db
        .prepare("DELETE FROM entities WHERE tenant_id = ? AND uuid = ?")
        .bind(tenantId, entityUuid),
    ),
    deps.db
      .prepare("DELETE FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?")
      .bind(tenantId, episode.uuid),
    deps.db
      .prepare("DELETE FROM episodes WHERE tenant_id = ? AND uuid = ?")
      .bind(tenantId, episode.uuid),
  ];

  await runD1Batches(deps.db, statements);

  return { deleted: true, tenant_id: tenantId, uuid: episode.uuid, impact };
}
