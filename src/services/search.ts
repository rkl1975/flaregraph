import { assertGroupAllowed } from "../auth/keys";
import { type AuthContext, AuthError, requireScope, requireScopes } from "../auth/scopes";
import { isFeatureFlagEnabled } from "../config/flags";
import { getEdgeWithGroupCheck, getTenantById } from "../db/tenants";
import type { EdgeRecord } from "../db/types";
import { type AddTripletResult, addTriplet } from "../graph/triplets";
import {
  AddTripletSchema,
  type AddTripletSchemaInput,
  type DeleteEdgeInput,
  DeleteEdgeSchema,
  type GetEdgeInput,
  GetEdgeSchema,
  type SearchFactsInput,
  SearchFactsSchema,
  type SearchNodesInput,
  SearchNodesSchema,
} from "../schemas/graphiti";
import { type ScoredFact, type ScoredNode, searchMemoryFacts, searchNodes } from "../search/hybrid";
import type { RerankerBinding } from "../search/rerank";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { parseInput } from "./errors";
import { assertGroupRegisteredIfStrict } from "./groups";
import {
  deleteVectorsIfPresent,
  resolveAiForTenant,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export async function addTripletService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: AddTripletSchemaInput,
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

export interface SearchFactsResult {
  tenant_id: string;
  facts: ScoredFact[];
  count: number;
}

export async function searchFactsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: SearchFactsInput,
): Promise<SearchFactsResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchFactsSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  const rerankEnabled = isFeatureFlagEnabled(deps.env.FEATURE_SEARCH_RERANK);
  const rerankerAi =
    rerankEnabled && parsed.rerank === true
      ? (deps.env.AI as unknown as RerankerBinding | undefined)
      : undefined;

  const facts = await searchMemoryFacts(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
      ...(rerankerAi ? { rerankerAi } : {}),
      ...(deps.env.CLOUDFLARE_AI_RERANKER_MODEL
        ? { rerankerModel: deps.env.CLOUDFLARE_AI_RERANKER_MODEL }
        : {}),
    },
    auth,
    {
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
    },
  );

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
  input: SearchNodesInput,
): Promise<SearchNodesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchNodesSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  const rerankEnabled = isFeatureFlagEnabled(deps.env.FEATURE_SEARCH_RERANK);
  const rerankerAi =
    rerankEnabled && parsed.rerank === true
      ? (deps.env.AI as unknown as RerankerBinding | undefined)
      : undefined;

  const nodes = await searchNodes(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
      ...(rerankerAi ? { rerankerAi } : {}),
      ...(deps.env.CLOUDFLARE_AI_RERANKER_MODEL
        ? { rerankerModel: deps.env.CLOUDFLARE_AI_RERANKER_MODEL }
        : {}),
    },
    auth,
    {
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
    },
  );

  return {
    tenant_id: tenantId,
    nodes,
    count: nodes.length,
  };
}

export async function getEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  uuidOrInput: string | GetEdgeInput,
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

export interface DeleteEdgeServiceInput {
  uuid: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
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
  input: DeleteEdgeServiceInput,
): Promise<IssueConfirmTokenResult | DeleteEdgeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEdgeInput = parseInput(DeleteEdgeSchema, {
    uuid: input?.uuid,
    tenant_id: input?.tenant_id ?? input?.tenantId,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });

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
