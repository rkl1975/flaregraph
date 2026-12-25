import { assertGroupAllowed, requireScope, requireScopes } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { isFeatureFlagEnabled } from "../config/env";
import { getEdgeWithGroupCheck } from "../db/scoped-records";
import { getTenantById } from "../db/tenants";
import type { EdgeRecord } from "../db/types";
import { type AddTripletResult, addTriplet } from "../graph/triplets";
import {
  AddTripletSchema,
  type DeleteEdgeInput,
  DeleteEdgeSchema,
  GetEdgeSchema,
  SearchFactsSchema,
  SearchNodesSchema,
} from "../schemas/core";
import {
  type HybridSearchDeps,
  type ScoredFact,
  type ScoredNode,
  searchMemoryFacts,
  searchNodes,
} from "../search/hybrid";
import type { RerankerBinding } from "../search/rerank";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { parseInput } from "./errors";
import { assertGroupRegisteredIfStrict } from "./groups";
import {
  deleteVectorsIfPresent,
  normalizeCamelAliases,
  resolveAiForTenant,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export async function addTripletService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<AddTripletResult> {
  requireScope(auth, "write");
  const parsed = parseInput(AddTripletSchema, input);
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  await assertGroupRegisteredIfStrict(deps.db, auth, tenantId, parsed.group_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  return addTriplet(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
    },
    auth,
    {
      tenantId,
      groupId: parsed.group_id,
      sourceEntity: parsed.source_entity,
      targetEntity: parsed.target_entity,
      edge: parsed.edge,
    },
  );
}

interface SearchExecutionContext {
  tenantId: string;
  searchDeps: HybridSearchDeps;
  rerankEnabled: boolean;
}

async function resolveSearchExecutionContext(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  requestedTenantId: string | undefined,
  rerankRequested: boolean,
): Promise<SearchExecutionContext> {
  const tenantId = await resolveServiceTenantId(deps.db, auth, requestedTenantId);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  const rerankEnabled = isFeatureFlagEnabled(deps.env.FEATURE_SEARCH_RERANK);
  const rerankerAi =
    rerankEnabled && rerankRequested
      ? (deps.env.AI as unknown as RerankerBinding | undefined)
      : undefined;

  return {
    tenantId,
    rerankEnabled,
    searchDeps: {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
      ...(rerankerAi ? { rerankerAi } : {}),
      ...(deps.env.CLOUDFLARE_AI_RERANKER_MODEL
        ? { rerankerModel: deps.env.CLOUDFLARE_AI_RERANKER_MODEL }
        : {}),
    },
  };
}

export interface SearchFactsResult {
  tenant_id: string;
  facts: ScoredFact[];
  count: number;
}

export async function searchFactsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<SearchFactsResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchFactsSchema, input);
  const { tenantId, searchDeps, rerankEnabled } = await resolveSearchExecutionContext(
    deps,
    auth,
    parsed.tenant_id,
    parsed.rerank === true,
  );

  const facts = await searchMemoryFacts(searchDeps, auth, {
    tenantId,
    query: parsed.query,
    groupIds: parsed.group_ids,
    maxFacts: parsed.max_facts,
    centerNodeUuid: parsed.center_node_uuid,
    edgeTypes: parsed.edge_types,
    onlyActive: parsed.only_active,
    validAt: parsed.valid_at,
    invalidAt: parsed.invalid_at,
    maxHops: parsed.max_hops,
    rerank: rerankEnabled && parsed.rerank === true,
    mmr: rerankEnabled && parsed.mmr === true,
    mmrLambda: parsed.mmr_lambda,
  });

  return {
    tenant_id: tenantId,
    facts,
    count: facts.length,
  };
}

export interface SearchNodesResult {
  tenant_id: string;
  nodes: ScoredNode[];
  count: number;
}

export async function searchNodesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<SearchNodesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchNodesSchema, input);
  const { tenantId, searchDeps, rerankEnabled } = await resolveSearchExecutionContext(
    deps,
    auth,
    parsed.tenant_id,
    parsed.rerank === true,
  );

  const nodes = await searchNodes(searchDeps, auth, {
    tenantId,
    query: parsed.query,
    groupIds: parsed.group_ids,
    maxNodes: parsed.max_nodes,
    centerNodeUuid: parsed.center_node_uuid,
    edgeTypes: parsed.edge_types,
    onlyActive: parsed.only_active,
    maxHops: parsed.max_hops,
    rerank: rerankEnabled && parsed.rerank === true,
    mmr: rerankEnabled && parsed.mmr === true,
    mmrLambda: parsed.mmr_lambda,
  });

  return {
    tenant_id: tenantId,
    nodes,
    count: nodes.length,
  };
}

export async function getEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  uuidOrInput: unknown,
): Promise<EdgeRecord> {
  requireScope(auth, "read");
  const parsed =
    typeof uuidOrInput === "string"
      ? parseInput(GetEdgeSchema, { uuid: uuidOrInput })
      : parseInput(GetEdgeSchema, uuidOrInput);

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }
  return edge;
}

export interface DeleteEdgeResult {
  deleted: true;
  tenant_id: string;
  uuid: string;
  impact: { edges: number };
}

export async function deleteEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<IssueConfirmTokenResult | DeleteEdgeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEdgeInput = parseInput(
    DeleteEdgeSchema,
    normalizeCamelAliases(input, {
      tenantId: "tenant_id",
      dryRun: "dry_run",
      confirmToken: "confirm_token",
    }),
  );

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }

  const tenantId = edge.tenant_id;
  const impact = { edges: 1 };
  const nowMs = deps.nowMs?.() ?? Date.now();
  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "delete_edge",
    params: { tenant_id: tenantId, uuid: edge.uuid },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs,
    getImpact: () => impact,
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  await deleteVectorsIfPresent(deps, tenantId, [{ kind: "f", uuid: edge.uuid }]);
  await deps.db
    .prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
    .bind(tenantId, edge.uuid)
    .run();

  return {
    deleted: true,
    tenant_id: tenantId,
    uuid: edge.uuid,
    impact,
  };
}
