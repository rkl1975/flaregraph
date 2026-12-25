import type { EmbeddingProvider } from "../ai/embeddings";
import { type AuthContext, AuthError } from "../auth/types";
import type { EdgeRecord, EntityRecord } from "../db/types";
import type { TenantVectorizeClient } from "../vector/client";
import {
  clampBoundedInt,
  compareByScoreDescUuidAsc,
  resolveSearchScope,
  validateAndDeduplicateEdgeTypes,
} from "./common";
import { type EdgeFtsHit, type EntityFtsHit, searchEdgesFts, searchEntitiesFts } from "./fts";
import {
  hydrateFilteredEdges,
  hydrateFilteredEntities,
  stripEdgeBm25Score,
  stripEntityBm25Score,
} from "./hydrate";
import {
  DEFAULT_WORKERS_AI_RERANKER_MODEL,
  type RerankerBinding,
  rerankWithCrossEncoder,
  rerankWithMmr,
} from "./rerank";
import { type GraphTraversalResult, traverseGraphFromCenter } from "./traversal";

export const DEFAULT_RRF_K = 60;
export const DEFAULT_HYBRID_CANDIDATE_LIMIT = 30;
export const DEFAULT_HYBRID_MAX_RESULTS = 10;
export const MAX_HYBRID_RESULTS = 50;

export interface HybridSearchDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  rerankerAi?: RerankerBinding;
  rerankerModel?: string;
}

interface HybridSearchCommonParams {
  query: string;
  groupIds?: string[];
  centerNodeUuid?: string;
  maxHops?: number;
  edgeTypes?: string[];
  onlyActive?: boolean;
  tenantId?: string;
  rerank?: boolean;
  mmr?: boolean;
  mmrLambda?: number;
}

export interface HybridSearchFactsParams extends HybridSearchCommonParams {
  maxFacts?: number;
  validAt?: string;
  invalidAt?: string;
}

export interface HybridSearchNodesParams extends HybridSearchCommonParams {
  maxNodes?: number;
}

export interface ScoredFact extends EdgeRecord {
  score: number;
  semanticRank?: number;
  ftsRank?: number;
  hopDistance?: number;
}

export interface ScoredNode extends EntityRecord {
  score: number;
  semanticRank?: number;
  ftsRank?: number;
  hopDistance?: number;
}

type ScoredRecord<TRecord extends { uuid: string }> = TRecord & {
  score: number;
  semanticRank?: number;
  ftsRank?: number;
  hopDistance?: number;
};

interface HybridSearchStrategy<TRecord extends { uuid: string }, TFtsHit extends { uuid: string }> {
  vectorKind: "fact" | "entity";
  maxResults?: number;
  searchFts: (
    scopedAuth: AuthContext,
    tenantId: string,
    normalizedEdgeTypes: string[] | undefined,
  ) => Promise<TFtsHit[]>;
  stripBm25Score: (hit: TFtsHit) => TRecord;
  hydrateMissing: (
    tenantId: string,
    uuids: string[],
    allowedGroups: string[] | null,
    normalizedEdgeTypes: string[] | undefined,
  ) => Promise<Map<string, TRecord>>;
  getHopDistance: (traversal: GraphTraversalResult | null, uuid: string) => number | undefined;
  getText: (item: TRecord) => string;
}

export function computeRrfScore(ranks: number[], k = DEFAULT_RRF_K): number {
  if (!Number.isFinite(k) || k < 0) {
    throw new AuthError(
      400,
      "invalid_input",
      "RRF constant k must be a non-negative finite number",
    );
  }
  let total = 0;
  for (const rank of ranks) {
    if (Number.isFinite(rank) && rank >= 0 && k + rank > 0) {
      total += 1 / (k + rank);
    }
  }
  return total;
}

async function executeHybridSearch<
  TRecord extends { uuid: string },
  TFtsHit extends { uuid: string },
>(
  deps: HybridSearchDeps,
  auth: AuthContext,
  input: HybridSearchCommonParams,
  strategy: HybridSearchStrategy<TRecord, TFtsHit>,
): Promise<Array<ScoredRecord<TRecord>>> {
  if (typeof input.query !== "string") {
    throw new AuthError(400, "invalid_input", "query must be a string");
  }

  const normalizedEdgeTypes = validateAndDeduplicateEdgeTypes(input.edgeTypes);
  const { tenantId, allowedGroups, scopedAuth } = await resolveSearchScope(
    deps.db,
    auth,
    input.groupIds,
    input.tenantId,
  );

  if (input.query.trim().length === 0) {
    return [];
  }

  const maxResults = clampBoundedInt(
    strategy.maxResults,
    DEFAULT_HYBRID_MAX_RESULTS,
    MAX_HYBRID_RESULTS,
  );
  const vectors = await deps.embedding.embed([input.query]);
  const queryVector = vectors[0];
  if (!queryVector) {
    throw new Error("Embedding provider returned no vector for search query");
  }

  const traversalPromise: Promise<GraphTraversalResult | null> =
    input.centerNodeUuid !== undefined
      ? traverseGraphFromCenter(deps.db, scopedAuth, {
          centerNodeUuid: input.centerNodeUuid,
          groupIds: input.groupIds,
          maxHops: input.maxHops,
          onlyActive: input.onlyActive,
          edgeTypes: normalizedEdgeTypes,
          tenantId,
        })
      : Promise.resolve(null);

  const [vectorMatches, ftsHits, traversal] = await Promise.all([
    deps.vectorize.queryScoped(scopedAuth, {
      vector: queryVector,
      kind: strategy.vectorKind,
      groupIds: input.groupIds,
      topK: DEFAULT_HYBRID_CANDIDATE_LIMIT,
    }),
    strategy.searchFts(scopedAuth, tenantId, normalizedEdgeTypes),
    traversalPromise,
  ]);

  const recordByUuid = new Map<string, TRecord>();
  const ftsRankByUuid = new Map<string, number>();
  for (let i = 0; i < ftsHits.length; i++) {
    const hit = ftsHits[i];
    if (!hit) {
      continue;
    }
    if (!ftsRankByUuid.has(hit.uuid)) {
      ftsRankByUuid.set(hit.uuid, i + 1);
      recordByUuid.set(hit.uuid, strategy.stripBm25Score(hit));
    }
  }

  const semanticRankByUuid = new Map<string, number>();
  const vectorOnlyUuids: string[] = [];
  let semanticRank = 0;
  for (const match of vectorMatches) {
    if (match.score <= 0) {
      continue;
    }
    if (!semanticRankByUuid.has(match.uuid)) {
      semanticRank += 1;
      semanticRankByUuid.set(match.uuid, semanticRank);
      if (!recordByUuid.has(match.uuid)) {
        vectorOnlyUuids.push(match.uuid);
      }
    }
  }

  const hydrated = await strategy.hydrateMissing(
    tenantId,
    vectorOnlyUuids,
    allowedGroups,
    normalizedEdgeTypes,
  );
  for (const [uuid, record] of hydrated) {
    recordByUuid.set(uuid, record);
  }

  const results: Array<ScoredRecord<TRecord>> = [];
  for (const [uuid, record] of recordByUuid) {
    const itemSemanticRank = semanticRankByUuid.get(uuid);
    const ftsRank = ftsRankByUuid.get(uuid);
    const ranks: number[] = [];
    if (itemSemanticRank !== undefined) {
      ranks.push(itemSemanticRank);
    }
    if (ftsRank !== undefined) {
      ranks.push(ftsRank);
    }

    const hopDistance = strategy.getHopDistance(traversal, uuid);
    const proximityBoost = hopDistance !== undefined ? 1 / (DEFAULT_RRF_K + hopDistance) : 0;
    const score = computeRrfScore(ranks, DEFAULT_RRF_K) + proximityBoost;

    const scored: ScoredRecord<TRecord> = {
      ...record,
      score,
    };
    if (itemSemanticRank !== undefined) {
      scored.semanticRank = itemSemanticRank;
    }
    if (ftsRank !== undefined) {
      scored.ftsRank = ftsRank;
    }
    if (hopDistance !== undefined) {
      scored.hopDistance = hopDistance;
    }
    results.push(scored);
  }

  results.sort(compareByScoreDescUuidAsc);

  let ranked = results;
  if (input.rerank === true && deps.rerankerAi && ranked.length > 1) {
    ranked = await rerankWithCrossEncoder(
      deps.rerankerAi,
      input.query,
      ranked,
      strategy.getText,
      deps.rerankerModel ?? DEFAULT_WORKERS_AI_RERANKER_MODEL,
    );
  }
  if (input.mmr === true && ranked.length > 1) {
    return rerankWithMmr(ranked, strategy.getText, maxResults, input.mmrLambda);
  }
  return ranked.slice(0, maxResults);
}

export async function searchMemoryFacts(
  deps: HybridSearchDeps,
  auth: AuthContext,
  input: HybridSearchFactsParams,
): Promise<ScoredFact[]> {
  return executeHybridSearch<EdgeRecord, EdgeFtsHit>(deps, auth, input, {
    vectorKind: "fact",
    maxResults: input.maxFacts,
    searchFts: (scopedAuth, tenantId, normalizedEdgeTypes) =>
      searchEdgesFts(deps.db, scopedAuth, {
        query: input.query,
        groupIds: input.groupIds,
        edgeTypes: normalizedEdgeTypes,
        onlyActive: input.onlyActive,
        validAt: input.validAt,
        invalidAt: input.invalidAt,
        limit: DEFAULT_HYBRID_CANDIDATE_LIMIT,
        tenantId,
      }),
    stripBm25Score: stripEdgeBm25Score,
    hydrateMissing: (tenantId, uuids, allowedGroups, normalizedEdgeTypes) =>
      hydrateFilteredEdges(deps.db, tenantId, uuids, allowedGroups, {
        edgeTypes: normalizedEdgeTypes,
        onlyActive: input.onlyActive,
        validAt: input.validAt,
        invalidAt: input.invalidAt,
      }),
    getHopDistance: (traversal, uuid) => traversal?.edgeDistances.get(uuid),
    getText: (item) => `${item.name}: ${item.fact}`,
  });
}

export async function searchNodes(
  deps: HybridSearchDeps,
  auth: AuthContext,
  input: HybridSearchNodesParams,
): Promise<ScoredNode[]> {
  return executeHybridSearch<EntityRecord, EntityFtsHit>(deps, auth, input, {
    vectorKind: "entity",
    maxResults: input.maxNodes,
    searchFts: (scopedAuth, tenantId) =>
      searchEntitiesFts(deps.db, scopedAuth, {
        query: input.query,
        groupIds: input.groupIds,
        limit: DEFAULT_HYBRID_CANDIDATE_LIMIT,
        tenantId,
      }),
    stripBm25Score: stripEntityBm25Score,
    hydrateMissing: (tenantId, uuids, allowedGroups) =>
      hydrateFilteredEntities(deps.db, tenantId, uuids, allowedGroups),
    getHopDistance: (traversal, uuid) => traversal?.nodeDistances.get(uuid),
    getText: (item) => (item.summary ? `${item.name}: ${item.summary}` : item.name),
  });
}
