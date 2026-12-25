import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import type { AuthContext } from "../auth/types";
import { getTenantById } from "../db/tenants";
import type { CommunityRecord } from "../db/types";
import { type SummarizeSagaResult, summarizeSaga } from "../graph/sagas";
import {
  BuildCommunitiesSchema,
  ListCommunitiesSchema,
  SummarizeSagaSchema,
} from "../schemas/synthesis";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { parseInput } from "./errors";
import {
  normalizeCamelAliases,
  requireWorkflowBinding,
  resolveAiForTenant,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export interface BuildCommunitiesResult {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function buildCommunitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<IssueConfirmTokenResult | BuildCommunitiesResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(
    BuildCommunitiesSchema,
    normalizeCamelAliases(input ?? {}, {
      tenantId: "tenant_id",
      groupId: "group_id",
      dryRun: "dry_run",
      confirmToken: "confirm_token",
    }),
  );
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const workflowBinding = requireWorkflowBinding(
    deps.env.BUILD_COMMUNITIES_WORKFLOW,
    "BUILD_COMMUNITIES_WORKFLOW",
  );

  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "build_communities",
    params: { tenant_id: tenantId, group_id: parsed.group_id },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs: deps.nowMs?.() ?? Date.now(),
    getImpact: async () => {
      const [existingCommunitiesRow, entitiesRow, activeEdgesRow] = await Promise.all([
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare(
            "SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND group_id = ? AND invalid_at IS NULL",
          )
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
      ]);

      return {
        existing_communities: Number(existingCommunitiesRow?.count ?? 0),
        entities: Number(entitiesRow?.count ?? 0),
        active_edges: Number(activeEdgesRow?.count ?? 0),
      };
    },
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const instance = await workflowBinding.create({
    params: { tenantId, groupId: parsed.group_id },
  });

  return {
    workflow_id: instance.id,
    tenant_id: tenantId,
    group_id: parsed.group_id,
    status: "queued",
  };
}

export interface ListCommunitiesResult {
  tenant_id: string;
  communities: CommunityRecord[];
  count: number;
}

export async function listCommunitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<ListCommunitiesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(ListCommunitiesSchema, input ?? {});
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

  bindings.push(parsed.limit);

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, summary, member_entity_uuids,
              text_sha256, created_at, updated_at
         FROM communities
        WHERE ${conditions.join(" AND ")}
        ORDER BY updated_at DESC, uuid ASC
        LIMIT ?`,
    )
    .bind(...bindings)
    .all<CommunityRecord>();

  const communities = res.results ?? [];
  return {
    tenant_id: tenantId,
    communities,
    count: communities.length,
  };
}

export async function summarizeSagaService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<SummarizeSagaResult> {
  requireScope(auth, "write");
  const parsed = parseInput(SummarizeSagaSchema, input);
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  return summarizeSaga(
    {
      db: deps.db,
      extraction: tenantAi.extraction,
      ...(deps.nowMs ? { now: () => new Date(deps.nowMs?.() ?? Date.now()) } : {}),
    },
    auth,
    {
      tenantId,
      groupId: parsed.group_id,
      sagaName: parsed.saga_name,
    },
  );
}
