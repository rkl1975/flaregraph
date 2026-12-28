import { requireScope, resolveReadableGroupIds } from "../auth/scopes";
import type { AuthContext } from "../auth/types";
import { resolveTargetTenantId } from "../db/tenants";
import { type ClearGraphInput, ClearGraphSchema } from "../schemas/synthesis";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { VectorDeleteRecord } from "../vector/client";
import { parseInput, ServiceError } from "./errors";
import { deleteVectorsIfPresent, runConfirmTokenGate, type ServiceRuntimeDeps } from "./runtime";

/** Max rows selected or deleted per D1 statement during a live clear_graph (SEC-003). */
export const CLEAR_GRAPH_CHUNK_SIZE = 500;

export interface ClearGraphImpact {
  episodes: number;
  entities: number;
  edges: number;
  communities: number;
  sagas: number;
  episode_entities: number;
}

export interface ClearGraphResult {
  cleared: true;
  tenant_id: string;
  group_ids: string[] | "all";
  impact: ClearGraphImpact;
}

export async function clearGraphService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<IssueConfirmTokenResult | ClearGraphResult> {
  requireScope(auth, "admin");
  const parsed: ClearGraphInput = parseInput(ClearGraphSchema, input ?? {});

  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);

  if (
    parsed.group_ids !== undefined &&
    parsed.group_ids.length === 0 &&
    parsed.group_id === undefined
  ) {
    throw new ServiceError(400, "invalid_input", "group_ids must contain at least one group_id");
  }

  const requestedGroups: string[] = [];
  if (parsed.group_id !== undefined) {
    requestedGroups.push(parsed.group_id);
  }
  if (parsed.group_ids !== undefined) {
    requestedGroups.push(...parsed.group_ids);
  }

  const targetGroups = resolveReadableGroupIds(
    auth,
    requestedGroups.length > 0 ? requestedGroups : undefined,
  );

  const conditions = ["tenant_id = ?"];
  const scopeBindings: unknown[] = [tenantId];
  if (targetGroups !== null) {
    conditions.push("group_id IN (SELECT value FROM json_each(?))");
    scopeBindings.push(JSON.stringify(targetGroups));
  }

  const countRows = async (statement: D1PreparedStatement): Promise<number> => {
    const row = await statement.bind(...scopeBindings).first<{ count: number }>();
    return Number(row?.count ?? 0);
  };

  const nowMs = deps.nowMs?.() ?? Date.now();
  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "clear_graph",
    params: { tenant_id: tenantId, group_ids: targetGroups },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs,
    // Dry runs only issue indexed COUNT(*) queries and never materialize UUID lists (SEC-003).
    getImpact: async () => {
      const [episodes, entities, edges, communities, sagas, episodeEntities] = await Promise.all([
        countRows(
          deps.db.prepare(
            `SELECT COUNT(*) AS count FROM episodes WHERE ${conditions.join(" AND ")}`,
          ),
        ),
        countRows(
          deps.db.prepare(
            `SELECT COUNT(*) AS count FROM entities WHERE ${conditions.join(" AND ")}`,
          ),
        ),
        countRows(
          deps.db.prepare(`SELECT COUNT(*) AS count FROM edges WHERE ${conditions.join(" AND ")}`),
        ),
        countRows(
          deps.db.prepare(
            `SELECT COUNT(*) AS count FROM communities WHERE ${conditions.join(" AND ")}`,
          ),
        ),
        countRows(
          deps.db.prepare(`SELECT COUNT(*) AS count FROM sagas WHERE ${conditions.join(" AND ")}`),
        ),
        countRows(
          deps.db.prepare(
            `SELECT COUNT(*) AS count FROM episode_entities WHERE ${conditions.join(" AND ")}`,
          ),
        ),
      ]);
      const impact: ClearGraphImpact = {
        episodes,
        entities,
        edges,
        communities,
        sagas,
        episode_entities: episodeEntities,
      };
      return { ...impact, group_ids: targetGroups ?? "all" };
    },
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  // Live clears delete in bounded chunks. Each vector-backed chunk deletes its Vectorize
  // records before the matching D1 rows, so a timeout leaves the remaining rows (and any
  // already-deleted vectors) discoverable, and a fresh dry_run + confirm resumes the clear
  // idempotently (SEC-003).
  const deleteVectorBackedChunks = async (
    kind: VectorDeleteRecord["kind"],
    selectChunk: () => D1PreparedStatement,
    deleteChunk: (uuids: readonly string[]) => D1PreparedStatement,
  ): Promise<number> => {
    let deleted = 0;
    for (;;) {
      const res = await selectChunk().all<{ uuid: string }>();
      const uuids = (res.results ?? []).map((row) => row.uuid);
      if (uuids.length === 0) {
        return deleted;
      }
      await deleteVectorsIfPresent(
        deps,
        tenantId,
        uuids.map((uuid) => ({ kind, uuid })),
      );
      const changes = (await deleteChunk(uuids).all()).results.length;
      deleted += changes;
      if (changes === 0 || uuids.length < CLEAR_GRAPH_CHUNK_SIZE) {
        return deleted;
      }
    }
  };

  const deleteRowChunks = async (deleteChunk: () => D1PreparedStatement): Promise<number> => {
    let deleted = 0;
    for (;;) {
      const changes = (await deleteChunk().all()).results.length;
      deleted += changes;
      if (changes < CLEAR_GRAPH_CHUNK_SIZE) {
        return deleted;
      }
    }
  };

  const edges = await deleteVectorBackedChunks(
    "f",
    () =>
      deps.db
        .prepare(
          `SELECT uuid FROM edges WHERE ${conditions.join(" AND ")} ORDER BY uuid ASC LIMIT ?`,
        )
        .bind(...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
    (uuids) =>
      deps.db
        .prepare(
          "DELETE FROM edges WHERE tenant_id = ? AND uuid IN (SELECT value FROM json_each(?)) RETURNING uuid",
        )
        .bind(tenantId, JSON.stringify(uuids)),
  );
  const episodeEntities = await deleteRowChunks(() =>
    deps.db
      .prepare(
        `DELETE FROM episode_entities WHERE tenant_id = ? AND rowid IN (SELECT rowid FROM episode_entities WHERE ${conditions.join(" AND ")} LIMIT ?) RETURNING rowid`,
      )
      .bind(tenantId, ...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
  );
  const episodes = await deleteRowChunks(() =>
    deps.db
      .prepare(
        `DELETE FROM episodes WHERE tenant_id = ? AND rowid IN (SELECT rowid FROM episodes WHERE ${conditions.join(" AND ")} LIMIT ?) RETURNING rowid`,
      )
      .bind(tenantId, ...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
  );
  const entities = await deleteVectorBackedChunks(
    "e",
    () =>
      deps.db
        .prepare(
          `SELECT uuid FROM entities WHERE ${conditions.join(" AND ")} ORDER BY uuid ASC LIMIT ?`,
        )
        .bind(...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
    (uuids) =>
      deps.db
        .prepare(
          "DELETE FROM entities WHERE tenant_id = ? AND uuid IN (SELECT value FROM json_each(?)) RETURNING uuid",
        )
        .bind(tenantId, JSON.stringify(uuids)),
  );
  const communities = await deleteVectorBackedChunks(
    "c",
    () =>
      deps.db
        .prepare(
          `SELECT uuid FROM communities WHERE ${conditions.join(" AND ")} ORDER BY uuid ASC LIMIT ?`,
        )
        .bind(...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
    (uuids) =>
      deps.db
        .prepare(
          "DELETE FROM communities WHERE tenant_id = ? AND uuid IN (SELECT value FROM json_each(?)) RETURNING uuid",
        )
        .bind(tenantId, JSON.stringify(uuids)),
  );
  const sagas = await deleteRowChunks(() =>
    deps.db
      .prepare(
        `DELETE FROM sagas WHERE tenant_id = ? AND rowid IN (SELECT rowid FROM sagas WHERE ${conditions.join(" AND ")} LIMIT ?) RETURNING rowid`,
      )
      .bind(tenantId, ...scopeBindings, CLEAR_GRAPH_CHUNK_SIZE),
  );

  const impact: ClearGraphImpact = {
    episodes,
    entities,
    edges,
    communities,
    sagas,
    episode_entities: episodeEntities,
  };

  return {
    cleared: true,
    tenant_id: tenantId,
    group_ids: targetGroups ?? "all",
    impact,
  };
}
