import { assertGroupAllowed, resolveReadableGroupIds } from "../auth/keys";
import { type AuthContext, AuthError, requireScope } from "../auth/scopes";
import { isFeatureFlagEnabled } from "../config/flags";
import {
  type ClearGraphInput,
  ClearGraphSchema,
  type ReembedGraphInput,
  ReembedGraphSchema,
} from "../schemas/graphiti";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import type { ReembedGraphParams } from "../types/workflows";
import type { VectorDeleteRecord } from "../vector/client";
import { parseInput } from "./errors";
import {
  deleteVectorsIfPresent,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export interface ClearGraphServiceInput {
  tenantId?: string;
  tenant_id?: string;
  groupId?: string;
  group_id?: string;
  groupIds?: string[];
  group_ids?: string[];
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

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
  input?: ClearGraphServiceInput,
): Promise<IssueConfirmTokenResult | ClearGraphResult> {
  requireScope(auth, "admin");
  const parsed: ClearGraphInput = parseInput(ClearGraphSchema, {
    tenant_id: input?.tenant_id ?? input?.tenantId,
    group_id: input?.group_id ?? input?.groupId,
    group_ids: input?.group_ids ?? input?.groupIds,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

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

  const buildScopeClause = (): { clause: string; bindings: unknown[] } => {
    if (targetGroups === null) {
      return { clause: "tenant_id = ?", bindings: [tenantId] };
    }
    const placeholders = targetGroups.map(() => "?").join(", ");
    return {
      clause: `tenant_id = ? AND group_id IN (${placeholders})`,
      bindings: [tenantId, ...targetGroups],
    };
  };

  const scope = buildScopeClause();

  const [edgesRes, entitiesRes, communitiesRes, episodesCount, epEntitiesCount, sagasCount] =
    await Promise.all([
      deps.db
        .prepare(`SELECT uuid FROM edges WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM entities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM communities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episode_entities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE ${scope.clause}`)
        .bind(...scope.bindings)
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
    deps.db.prepare(`DELETE FROM edges WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM episode_entities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM episodes WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM entities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM communities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM sagas WHERE ${scope.clause}`).bind(...scope.bindings),
  ]);

  return {
    cleared: true,
    tenant_id: tenantId,
    group_ids: targetGroups ?? "all",
    impact,
  };
}

export interface ReembedGraphResultResponse {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function reembedGraphService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: ReembedGraphInput,
): Promise<IssueConfirmTokenResult | ReembedGraphResultResponse> {
  requireScope(auth, "admin");
  if (!isFeatureFlagEnabled(deps.env.FEATURE_BULK_REEMBED)) {
    throw new AuthError(403, "feature_disabled", "Bulk re-embedding is disabled");
  }
  const parsed = parseInput(ReembedGraphSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  assertGroupAllowed(auth, parsed.group_id);

  const confirmSecret = deps.env.CONFIRM_TOKEN_SECRET;
  if (!confirmSecret || confirmSecret.trim().length === 0) {
    throw new AuthError(503, "server_misconfigured", "CONFIRM_TOKEN_SECRET is not configured");
  }

  const workflow = deps.env.REEMBED_GRAPH_WORKFLOW as Workflow<ReembedGraphParams> | undefined;
  if (!workflow) {
    throw new AuthError(503, "server_misconfigured", "REEMBED_GRAPH_WORKFLOW binding is missing");
  }

  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "reembed_graph",
    params: { tenant_id: tenantId, group_id: parsed.group_id },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    secret: confirmSecret,
    nowMs: deps.nowMs?.(),
    getImpact: async () => {
      const [entRow, edgeRow, commRow] = await Promise.all([
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
      ]);

      const entities = Number(entRow?.count ?? 0);
      const edges = Number(edgeRow?.count ?? 0);
      const communities = Number(commRow?.count ?? 0);
      return {
        entities,
        edges,
        communities,
        total_vectors: entities + edges + communities,
      };
    },
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const instance = await workflow.create({
    params: {
      tenantId,
      groupId: parsed.group_id,
    },
  });

  return {
    workflow_id: instance.id,
    tenant_id: tenantId,
    group_id: parsed.group_id,
    status: "queued",
  };
}
