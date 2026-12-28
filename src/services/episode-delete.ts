import { requireScopes } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { D1_MAX_IN_PARAMS, runD1Batches, sqlPlaceholders } from "../db/batch";
import { getEpisodeWithGroupCheck } from "../db/scoped-records";
import { chunkArray, parseJsonStringArray } from "../lib/collections";
import { type DeleteEpisodeInput, DeleteEpisodeSchema } from "../schemas/core";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { VectorDeleteRecord } from "../vector/client";
import { parseInput, ServiceError } from "./errors";
import { deleteVectorsIfPresent, runConfirmTokenGate, type ServiceRuntimeDeps } from "./runtime";

/** Max edges a single delete_episode may prune or delete (SEC-004). */
export const MAX_DELETE_EPISODE_EDGES = 1_000;
/** Max linked entities a single delete_episode may evaluate for orphan cleanup (SEC-004). */
export const MAX_DELETE_EPISODE_ENTITIES = 1_000;
/** Max sagas a single delete_episode may prune (SEC-004). */
export const MAX_DELETE_EPISODE_SAGAS = 100;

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
  const parsed: DeleteEpisodeInput = parseInput(DeleteEpisodeSchema, input);

  const episode = await getEpisodeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!episode) {
    throw new AuthError(404, "episode_not_found", `Episode '${parsed.uuid}' not found`);
  }

  const tenantId = episode.tenant_id;

  // Only edges whose provenance JSON references this episode are loaded, capped so a
  // dry run never scans or materializes unrelated group edges (SEC-004).
  const referencingEdgesRes = await deps.db
    .prepare(
      `SELECT uuid, episodes
         FROM edges
        WHERE tenant_id = ?
          AND group_id = ?
          AND EXISTS (
            SELECT 1
              FROM json_each(CASE WHEN json_valid(edges.episodes) THEN edges.episodes ELSE '[]' END)
             WHERE value = ?
          )
        ORDER BY uuid ASC
        LIMIT ?`,
    )
    .bind(tenantId, episode.group_id, episode.uuid, MAX_DELETE_EPISODE_EDGES + 1)
    .all<{ uuid: string; episodes: string }>();
  const referencingEdges = referencingEdgesRes.results ?? [];
  if (referencingEdges.length > MAX_DELETE_EPISODE_EDGES) {
    throw new ServiceError(
      413,
      "delete_impact_too_large",
      `Episode '${episode.uuid}' is referenced by more than ${MAX_DELETE_EPISODE_EDGES} edges`,
    );
  }

  const edgesToDelete: string[] = [];
  const edgesToPrune: Array<{ uuid: string; remainingEpisodesJson: string }> = [];
  for (const edge of referencingEdges) {
    const remaining = parseJsonStringArray(edge.episodes).filter((id) => id !== episode.uuid);
    if (remaining.length === 0) {
      edgesToDelete.push(edge.uuid);
    } else {
      edgesToPrune.push({ uuid: edge.uuid, remainingEpisodesJson: JSON.stringify(remaining) });
    }
  }

  const referencingSagasRes = await deps.db
    .prepare(
      `SELECT uuid, episode_uuids
         FROM sagas
        WHERE tenant_id = ?
          AND group_id = ?
          AND EXISTS (
            SELECT 1
              FROM json_each(CASE WHEN json_valid(sagas.episode_uuids) THEN sagas.episode_uuids ELSE '[]' END)
             WHERE value = ?
          )
        ORDER BY uuid ASC
        LIMIT ?`,
    )
    .bind(tenantId, episode.group_id, episode.uuid, MAX_DELETE_EPISODE_SAGAS + 1)
    .all<{ uuid: string; episode_uuids: string }>();
  const referencingSagas = referencingSagasRes.results ?? [];
  if (referencingSagas.length > MAX_DELETE_EPISODE_SAGAS) {
    throw new ServiceError(
      413,
      "delete_impact_too_large",
      `Episode '${episode.uuid}' is referenced by more than ${MAX_DELETE_EPISODE_SAGAS} sagas`,
    );
  }
  const sagasToPrune = referencingSagas.map((saga) => ({
    uuid: saga.uuid,
    remainingEpisodesJson: JSON.stringify(
      parseJsonStringArray(saga.episode_uuids).filter((id) => id !== episode.uuid),
    ),
  }));

  const linkedEntitiesRes = await deps.db
    .prepare(
      "SELECT entity_uuid FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ? ORDER BY entity_uuid ASC LIMIT ?",
    )
    .bind(tenantId, episode.uuid, MAX_DELETE_EPISODE_ENTITIES + 1)
    .all<{ entity_uuid: string }>();
  if ((linkedEntitiesRes.results ?? []).length > MAX_DELETE_EPISODE_ENTITIES) {
    throw new ServiceError(
      413,
      "delete_impact_too_large",
      `Episode '${episode.uuid}' links more than ${MAX_DELETE_EPISODE_ENTITIES} entities`,
    );
  }

  const linkedEntityUuids = Array.from(
    new Set((linkedEntitiesRes.results ?? []).map((row) => row.entity_uuid)),
  );

  const entitiesWithOtherEpisodes = new Set<string>();
  for (const chunk of chunkArray(linkedEntityUuids, D1_MAX_IN_PARAMS)) {
    const placeholders = sqlPlaceholders(chunk.length);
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

  // Entities still touched by any surviving group edge (pruned or unrelated) stay. Checked
  // with indexed endpoint lookups bounded to the candidate chunk instead of a group edge scan.
  const candidateEntityUuids = linkedEntityUuids.filter(
    (entityUuid) => !entitiesWithOtherEpisodes.has(entityUuid),
  );
  const deletedEdgesJson = JSON.stringify(edgesToDelete);
  const entitiesWithSurvivingEdges = new Set<string>();
  for (const chunk of chunkArray(candidateEntityUuids, D1_MAX_IN_PARAMS)) {
    const placeholders = sqlPlaceholders(chunk.length);
    const [sourceRes, targetRes] = await Promise.all([
      deps.db
        .prepare(
          `SELECT DISTINCT source_node_uuid AS entity_uuid
             FROM edges
            WHERE tenant_id = ?
              AND group_id = ?
              AND source_node_uuid IN (${placeholders})
              AND uuid NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(tenantId, episode.group_id, ...chunk, deletedEdgesJson)
        .all<{ entity_uuid: string }>(),
      deps.db
        .prepare(
          `SELECT DISTINCT target_node_uuid AS entity_uuid
             FROM edges
            WHERE tenant_id = ?
              AND group_id = ?
              AND target_node_uuid IN (${placeholders})
              AND uuid NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(tenantId, episode.group_id, ...chunk, deletedEdgesJson)
        .all<{ entity_uuid: string }>(),
    ]);
    for (const row of [...(sourceRes.results ?? []), ...(targetRes.results ?? [])]) {
      entitiesWithSurvivingEdges.add(row.entity_uuid);
    }
  }

  const orphanedEntityUuids = candidateEntityUuids.filter(
    (entityUuid) => !entitiesWithSurvivingEdges.has(entityUuid),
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
    // Bind the token to the previewed group and content version so a replacement episode
    // reusing the same UUID cannot be deleted with this token (SEC-008).
    params: {
      tenant_id: tenantId,
      uuid: episode.uuid,
      group_id: episode.group_id,
      content_sha256: episode.content_sha256,
      created_at: episode.created_at,
    },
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

  const updatedAtIso = new Date(nowMs).toISOString();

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
    ...sagasToPrune.map((saga) =>
      deps.db
        .prepare(
          "UPDATE sagas SET episode_uuids = ?, updated_at = ? WHERE tenant_id = ? AND uuid = ?",
        )
        .bind(saga.remainingEpisodesJson, updatedAtIso, tenantId, saga.uuid),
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
