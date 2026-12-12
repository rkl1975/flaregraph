import { assertGroupAllowed, resolveReadableGroupIds } from "../auth/keys";
import { type AuthContext, AuthError, requireScope } from "../auth/scopes";
import { getTenantById } from "../db/tenants";
import type { CommunityRecord } from "../db/types";
import { type SummarizeSagaResult, summarizeSaga } from "../graph/sagas";
import {
  type BuildCommunitiesInput,
  BuildCommunitiesSchema,
  type ListCommunitiesInput,
  ListCommunitiesSchema,
  SummarizeSagaSchema,
  type SummarizeSagaSchemaInput,
} from "../schemas/graphiti";
import type { BuildCommunitiesParams } from "../types/workflows";
import { parseInput } from "./errors";
import { resolveAiForTenant, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

export interface BuildCommunitiesResult {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function buildCommunitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: BuildCommunitiesInput,
): Promise<BuildCommunitiesResult> {
  requireScope(auth, "write");
  const parsed = parseInput(BuildCommunitiesSchema, input ?? {});
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const workflowBinding = deps.env.BUILD_COMMUNITIES_WORKFLOW as unknown as
    | Workflow<BuildCommunitiesParams>
    | undefined;
  if (!workflowBinding) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "BUILD_COMMUNITIES_WORKFLOW binding is not configured",
    );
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
  input?: ListCommunitiesInput,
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
  input: SummarizeSagaSchemaInput,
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
