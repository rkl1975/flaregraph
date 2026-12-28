import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import type { AuthContext } from "../auth/types";
import { getTenantById, resolveTargetTenantId } from "../db/tenants";
import type { CommunityRecord } from "../db/types";
import { type SummarizeSagaResult, summarizeSaga } from "../graph/sagas";
import {
  BuildCommunitiesSchema,
  ListCommunitiesSchema,
  SummarizeSagaSchema,
} from "../schemas/synthesis";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { communityBuildTooLargeError } from "../workflows/build-communities-pipeline";
import {
  MAX_COMMUNITIES_PER_BUILD,
  MAX_COMMUNITY_BUILD_ACTIVE_EDGES,
  MAX_COMMUNITY_BUILD_ENTITIES,
} from "../workflows/build-communities-steps";
import { parseInput } from "./errors";
import {
  requireWorkflowBinding,
  resolveAiForTenant,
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
  const parsed = parseInput(BuildCommunitiesSchema, input ?? {});
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);
  const workflowBinding = requireWorkflowBinding(
    deps.env.BUILD_COMMUNITIES_WORKFLOW,
    "BUILD_COMMUNITIES_WORKFLOW",
  );

  // Bounded counts (cap + 1) run on both dry_run and confirm paths so oversized groups are
  // rejected before a token is issued or consumed and before any workflow is created (SEC-002).
  const [existingCommunitiesRow, entitiesRow, activeEdgesRow] = await Promise.all([
    deps.db
      .prepare(
        "SELECT COUNT(*) AS count FROM (SELECT 1 FROM communities WHERE tenant_id = ? AND group_id = ? LIMIT ?)",
      )
      .bind(tenantId, parsed.group_id, MAX_COMMUNITIES_PER_BUILD + 1)
      .first<{ count: number }>(),
    deps.db
      .prepare(
        "SELECT COUNT(*) AS count FROM (SELECT 1 FROM entities WHERE tenant_id = ? AND group_id = ? LIMIT ?)",
      )
      .bind(tenantId, parsed.group_id, MAX_COMMUNITY_BUILD_ENTITIES + 1)
      .first<{ count: number }>(),
    deps.db
      .prepare(
        "SELECT COUNT(*) AS count FROM (SELECT 1 FROM edges WHERE tenant_id = ? AND group_id = ? AND invalid_at IS NULL LIMIT ?)",
      )
      .bind(tenantId, parsed.group_id, MAX_COMMUNITY_BUILD_ACTIVE_EDGES + 1)
      .first<{ count: number }>(),
  ]);
  const impact = {
    existing_communities: Number(existingCommunitiesRow?.count ?? 0),
    entities: Number(entitiesRow?.count ?? 0),
    active_edges: Number(activeEdgesRow?.count ?? 0),
  };
  if (impact.entities > MAX_COMMUNITY_BUILD_ENTITIES) {
    throw communityBuildTooLargeError("entities");
  }
  if (impact.active_edges > MAX_COMMUNITY_BUILD_ACTIVE_EDGES) {
    throw communityBuildTooLargeError("active_edges");
  }
  if (impact.existing_communities > MAX_COMMUNITIES_PER_BUILD) {
    throw communityBuildTooLargeError("communities");
  }

  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "build_communities",
    params: { tenant_id: tenantId, group_id: parsed.group_id },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs: deps.nowMs?.() ?? Date.now(),
    getImpact: () => impact,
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
  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (allowedGroups !== null) {
    conditions.push("group_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(allowedGroups));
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

  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);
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
