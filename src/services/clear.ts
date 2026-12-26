import { requireScope, resolveReadableGroupIds } from "../auth/scopes";
import type { AuthContext } from "../auth/types";
import { type ClearGraphInput, ClearGraphSchema } from "../schemas/synthesis";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { VectorDeleteRecord } from "../vector/client";
import { parseInput, ServiceError } from "./errors";
import {
  deleteVectorsIfPresent,
  normalizeCamelAliases,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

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
  const parsed: ClearGraphInput = parseInput(
    ClearGraphSchema,
    normalizeCamelAliases(input ?? {}, {
      tenantId: "tenant_id",
      groupId: "group_id",
      groupIds: "group_ids",
      dryRun: "dry_run",
      confirmToken: "confirm_token",
    }),
  );

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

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
    const placeholders = targetGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    scopeBindings.push(...targetGroups);
  }

  const [edgesRes, entitiesRes, communitiesRes, episodesCount, epEntitiesCount, sagasCount] =
    await Promise.all([
      deps.db
        .prepare(`SELECT uuid FROM edges WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM entities WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM communities WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episode_entities WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE ${conditions.join(" AND ")}`)
        .bind(...scopeBindings)
        .first<{ count: number }>(),
    ]);

  const edgeUuids = (edgesRes.results ?? []).map((r) => r.uuid);
  const entityUuids = (entitiesRes.results ?? []).map((r) => r.uuid);
  const communityUuids = (communitiesRes.results ?? []).map((r) => r.uuid);

  const impact: ClearGraphImpact = {
    episodes: Number(episodesCount?.count ?? 0),
    entities: entityUuids.length,
    edges: edgeUuids.length,
    communities: communityUuids.length,
    sagas: Number(sagasCount?.count ?? 0),
    episode_entities: Number(epEntitiesCount?.count ?? 0),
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
    getImpact: () => ({
      ...impact,
      group_ids: targetGroups ?? "all",
    }),
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const vectorDeletes: VectorDeleteRecord[] = [
    ...entityUuids.map((uuid) => ({ kind: "e" as const, uuid })),
    ...edgeUuids.map((uuid) => ({ kind: "f" as const, uuid })),
    ...communityUuids.map((uuid) => ({ kind: "c" as const, uuid })),
  ];
  await deleteVectorsIfPresent(deps, tenantId, vectorDeletes);

  await deps.db.batch([
    deps.db.prepare(`DELETE FROM edges WHERE ${conditions.join(" AND ")}`).bind(...scopeBindings),
    deps.db
      .prepare(`DELETE FROM episode_entities WHERE ${conditions.join(" AND ")}`)
      .bind(...scopeBindings),
    deps.db
      .prepare(`DELETE FROM episodes WHERE ${conditions.join(" AND ")}`)
      .bind(...scopeBindings),
    deps.db
      .prepare(`DELETE FROM entities WHERE ${conditions.join(" AND ")}`)
      .bind(...scopeBindings),
    deps.db
      .prepare(`DELETE FROM communities WHERE ${conditions.join(" AND ")}`)
      .bind(...scopeBindings),
    deps.db.prepare(`DELETE FROM sagas WHERE ${conditions.join(" AND ")}`).bind(...scopeBindings),
  ]);

  return {
    cleared: true,
    tenant_id: tenantId,
    group_ids: targetGroups ?? "all",
    impact,
  };
}
