import { requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { readVectorCapacityConfig } from "../config/env";
import { getTenantById, resolveTargetTenantId } from "../db/tenants";
import { GetStatusSchema } from "../schemas/synthesis";
import { parseInput } from "./errors";
import { listTenantRegisteredGroupIds } from "./groups";
import { resolveAiForTenant, type ServiceRuntimeDeps } from "./runtime";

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
  vector_capacity_warning?: boolean;
  vector_count?: number;
}

export async function getStatusService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<GetStatusResult> {
  requireScope(auth, "read");
  const parsed = parseInput(GetStatusSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(auth);

  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const conditions = ["tenant_id = ?"];
  const countBindings: unknown[] = [tenantId];
  if (allowedGroups !== null) {
    conditions.push("group_id IN (SELECT value FROM json_each(?))");
    countBindings.push(JSON.stringify(allowedGroups));
  }
  const dlqConditions = ["tenant_id = ?", "replayed_at IS NULL"];
  if (allowedGroups !== null) {
    dlqConditions.push("group_id IN (SELECT value FROM json_each(?))");
  }

  const [episodesRow, entitiesRow, edgesRow, communitiesRow, sagasRow, dlqRow, registeredGroups] =
    await Promise.all([
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE ${conditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM entities WHERE ${conditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM edges WHERE ${conditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM communities WHERE ${conditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE ${conditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM ingestion_dlq WHERE ${dlqConditions.join(" AND ")}`)
        .bind(...countBindings)
        .first<{ count: number }>(),
      listTenantRegisteredGroupIds(deps.db, tenantId, allowedGroups),
    ]);

  const tenantAi = resolveAiForTenant(deps, tenant);
  const globalVectorFields = auth.kind === "bootstrap" ? await readGlobalVectorFields(deps) : {};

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
    ...globalVectorFields,
  };
}

/**
 * Index-wide Vectorize stats (exact count and the capacity warning derived from it)
 * are a cross-tenant side channel, so only the platform bootstrap principal sees them.
 */
async function readGlobalVectorFields(
  deps: ServiceRuntimeDeps,
): Promise<Pick<GetStatusResult, "vector_capacity_warning" | "vector_count">> {
  const description = await deps.vectorize.describe();
  const vectorCount = Number(description.vectorCount ?? 0);
  const { warningThreshold } = readVectorCapacityConfig(deps.env);
  return { vector_capacity_warning: vectorCount >= warningThreshold, vector_count: vectorCount };
}
