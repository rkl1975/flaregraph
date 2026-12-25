import { requireScopes } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { D1_MAX_IN_PARAMS, runD1Batches } from "../db/batch";
import { getEpisodeWithGroupCheck } from "../db/scoped-records";
import { chunkArray, parseJsonStringArray } from "../lib/collections";
import { type DeleteEpisodeInput, DeleteEpisodeSchema } from "../schemas/core";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { VectorDeleteRecord } from "../vector/client";
import { parseInput } from "./errors";
import {
  deleteVectorsIfPresent,
  normalizeCamelAliases,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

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

  const groupSagasRes = await deps.db
    .prepare("SELECT uuid, episode_uuids FROM sagas WHERE tenant_id = ? AND group_id = ?")
    .bind(tenantId, episode.group_id)
    .all<{ uuid: string; episode_uuids: string }>();
  const sagasToPrune: Array<{ uuid: string; remainingEpisodesJson: string }> = [];
  for (const saga of groupSagasRes.results ?? []) {
    const epList = parseJsonStringArray(saga.episode_uuids);
    if (epList.includes(episode.uuid)) {
      sagasToPrune.push({
        uuid: saga.uuid,
        remainingEpisodesJson: JSON.stringify(epList.filter((id) => id !== episode.uuid)),
      });
    }
  }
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
