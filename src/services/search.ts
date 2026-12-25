import { requireScope } from "../auth/scopes";
import type { AuthContext } from "../auth/types";
import { isFeatureFlagEnabled } from "../config/env";
import { getTenantById } from "../db/tenants";
import { SearchFactsSchema, SearchNodesSchema } from "../schemas/core";
import {
  type HybridSearchDeps,
  type ScoredFact,
  type ScoredNode,
  searchMemoryFacts,
  searchNodes,
} from "../search/hybrid";
import type { RerankerBinding } from "../search/rerank";
import { parseInput } from "./errors";
import { resolveAiForTenant, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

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
