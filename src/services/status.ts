import { requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { readVectorCapacityConfig } from "../config/env";
import { getTenantById } from "../db/tenants";
import { GetStatusSchema } from "../schemas/synthesis";
import { parseInput } from "./errors";
import { listTenantRegisteredGroupIds } from "./groups";
import { resolveAiForTenant, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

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
  input?: unknown,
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
  const { warningThreshold } = readVectorCapacityConfig(deps.env);
  const vectorCapacityWarning = vectorCount >= warningThreshold;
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
