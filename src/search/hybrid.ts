import type { EmbeddingProvider } from "../ai/embeddings";
import { type AuthContext, AuthError, resolveReadableGroupIds } from "../auth/keys";
import { type EdgeRecord, resolveTargetTenantId } from "../db/tenants";
import type { TenantVectorizeClient } from "../vector/client";
import {
  type EdgeFtsHit,
  type EntityFtsHit,
  type EntityRecord,
  normalizeIsoTimestampForComparison,
  searchEdgesFts,
  searchEntitiesFts,
} from "./fts";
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
const D1_IN_CLAUSE_CHUNK_SIZE = 90;

export interface HybridSearchDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  rerankerAi?: RerankerBinding;
  rerankerModel?: string;
}

export interface HybridSearchFactsParams {
  query: string;
  groupIds?: string[];
  maxFacts?: number;
  centerNodeUuid?: string;
  maxHops?: number;
  edgeTypes?: string[];
  onlyActive?: boolean;
  validAt?: string;
  invalidAt?: string;
  tenantId?: string;
  rerank?: boolean;
  mmr?: boolean;
  mmrLambda?: number;
}

export interface HybridSearchNodesParams {
  query: string;
  groupIds?: string[];
  maxNodes?: number;
  centerNodeUuid?: string;
  maxHops?: number;
  edgeTypes?: string[];
  onlyActive?: boolean;
  tenantId?: string;
  rerank?: boolean;
  mmr?: boolean;
  mmrLambda?: number;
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

function clampMaxResults(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_HYBRID_MAX_RESULTS;
  }
  return Math.min(Math.max(1, Math.floor(requested)), MAX_HYBRID_RESULTS);
}

function validateAndDeduplicateEdgeTypes(edgeTypes?: string[]): string[] | undefined {
  if (edgeTypes === undefined) {
    return undefined;
  }
  for (const edgeType of edgeTypes) {
    if (typeof edgeType !== "string" || edgeType.length === 0) {
      throw new AuthError(400, "invalid_input", "edgeTypes entries must be non-empty strings");
    }
  }
  return edgeTypes.length > 0 ? Array.from(new Set(edgeTypes)) : undefined;
}

function stripEdgeBm25Score(hit: EdgeFtsHit): EdgeRecord {
  return {
    tenant_id: hit.tenant_id,
    uuid: hit.uuid,
    group_id: hit.group_id,
    source_node_uuid: hit.source_node_uuid,
    target_node_uuid: hit.target_node_uuid,
    name: hit.name,
    fact: hit.fact,
    text_sha256: hit.text_sha256,
    episodes: hit.episodes,
    created_at: hit.created_at,
    valid_at: hit.valid_at,
    invalid_at: hit.invalid_at,
    expired_at: hit.expired_at,
    attributes: hit.attributes,
  };
}

function stripEntityBm25Score(hit: EntityFtsHit): EntityRecord {
  return {
    tenant_id: hit.tenant_id,
    uuid: hit.uuid,
    group_id: hit.group_id,
    name: hit.name,
    normalized_name: hit.normalized_name,
    labels: hit.labels,
    summary: hit.summary,
    text_sha256: hit.text_sha256,
    attributes: hit.attributes,
    created_at: hit.created_at,
    updated_at: hit.updated_at,
  };
}

function compareByScoreDescUuidAsc<T extends { score: number; uuid: string }>(a: T, b: T): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  return a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0;
}

async function resolveHybridContext(
  db: D1Database,
  auth: AuthContext,
  requestedGroupIds?: string[],
  requestedTenantId?: string,
): Promise<{ tenantId: string; allowedGroups: string[] | null; scopedAuth: AuthContext }> {
  const allowedGroups = resolveReadableGroupIds(auth, requestedGroupIds);
  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
  const scopedAuth: AuthContext = auth.tenantId === tenantId ? auth : { ...auth, tenantId };
  return { tenantId, allowedGroups, scopedAuth };
}

async function hydrateFilteredEdges(
  db: D1Database,
  tenantId: string,
  uuids: string[],
  allowedGroups: string[] | null,
  filters: {
    edgeTypes?: string[];
    onlyActive?: boolean;
    validAt?: string;
    invalidAt?: string;
  },
): Promise<Map<string, EdgeRecord>> {
  const hydrated = new Map<string, EdgeRecord>();
  if (uuids.length === 0) {
    return hydrated;
  }

  for (let i = 0; i < uuids.length; i += D1_IN_CLAUSE_CHUNK_SIZE) {
    const chunk = uuids.slice(i, i + D1_IN_CLAUSE_CHUNK_SIZE);
    const uuidPlaceholders = chunk.map(() => "?").join(", ");
    const conditions = ["tenant_id = ?", `uuid IN (${uuidPlaceholders})`];
    const bindings: unknown[] = [tenantId, ...chunk];

    if (allowedGroups !== null) {
      const groupPlaceholders = allowedGroups.map(() => "?").join(", ");
      conditions.push(`group_id IN (${groupPlaceholders})`);
      bindings.push(...allowedGroups);
    }

    if (filters.edgeTypes && filters.edgeTypes.length > 0) {
      const typePlaceholders = filters.edgeTypes.map(() => "?").join(", ");
      conditions.push(`name IN (${typePlaceholders})`);
      bindings.push(...filters.edgeTypes);
    }

    if (filters.onlyActive === true) {
      conditions.push("invalid_at IS NULL");
    }

    if (filters.validAt !== undefined && filters.validAt.length > 0) {
      conditions.push("valid_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', valid_at) >= ?");
      bindings.push(normalizeIsoTimestampForComparison(filters.validAt));
    }

    if (filters.invalidAt !== undefined && filters.invalidAt.length > 0) {
      conditions.push("invalid_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', invalid_at) <= ?");
      bindings.push(normalizeIsoTimestampForComparison(filters.invalidAt));
    }

    const sql = `
      SELECT
        tenant_id,
        uuid,
        group_id,
        source_node_uuid,
        target_node_uuid,
        name,
        fact,
        text_sha256,
        episodes,
        created_at,
        valid_at,
        invalid_at,
        expired_at,
        attributes
      FROM edges
      WHERE ${conditions.join(" AND ")}
    `;

    const result = await db
      .prepare(sql)
      .bind(...bindings)
      .all<EdgeRecord>();
    for (const row of result.results) {
      hydrated.set(row.uuid, row);
    }
  }

  return hydrated;
}

async function hydrateFilteredEntities(
  db: D1Database,
  tenantId: string,
  uuids: string[],
  allowedGroups: string[] | null,
): Promise<Map<string, EntityRecord>> {
  const hydrated = new Map<string, EntityRecord>();
  if (uuids.length === 0) {
    return hydrated;
  }

  for (let i = 0; i < uuids.length; i += D1_IN_CLAUSE_CHUNK_SIZE) {
    const chunk = uuids.slice(i, i + D1_IN_CLAUSE_CHUNK_SIZE);
    const uuidPlaceholders = chunk.map(() => "?").join(", ");
    const conditions = ["tenant_id = ?", `uuid IN (${uuidPlaceholders})`];
    const bindings: unknown[] = [tenantId, ...chunk];

    if (allowedGroups !== null) {
      const groupPlaceholders = allowedGroups.map(() => "?").join(", ");
      conditions.push(`group_id IN (${groupPlaceholders})`);
      bindings.push(...allowedGroups);
    }

    const sql = `
      SELECT
        tenant_id,
        uuid,
        group_id,
        name,
        normalized_name,
        labels,
        summary,
        text_sha256,
        attributes,
        created_at,
        updated_at
      FROM entities
      WHERE ${conditions.join(" AND ")}
    `;

    const result = await db
      .prepare(sql)
      .bind(...bindings)
      .all<EntityRecord>();
    for (const row of result.results) {
      hydrated.set(row.uuid, row);
    }
  }

  return hydrated;
}

export async function searchMemoryFacts(
  deps: HybridSearchDeps,
  auth: AuthContext,
  input: HybridSearchFactsParams,
): Promise<ScoredFact[]> {
  if (typeof input.query !== "string") {
    throw new AuthError(400, "invalid_input", "query must be a string");
  }

  const normalizedEdgeTypes = validateAndDeduplicateEdgeTypes(input.edgeTypes);
  const { tenantId, allowedGroups, scopedAuth } = await resolveHybridContext(
    deps.db,
    auth,
    input.groupIds,
    input.tenantId,
  );

  if (input.query.trim().length === 0) {
    return [];
  }

  const maxFacts = clampMaxResults(input.maxFacts);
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
      kind: "fact",
      groupIds: input.groupIds,
      topK: DEFAULT_HYBRID_CANDIDATE_LIMIT,
    }),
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
    traversalPromise,
  ]);

  const edgeByUuid = new Map<string, EdgeRecord>();
  const ftsRankByUuid = new Map<string, number>();
  for (let i = 0; i < ftsHits.length; i++) {
    const hit = ftsHits[i];
    if (!hit) {
      continue;
    }
    if (!ftsRankByUuid.has(hit.uuid)) {
      ftsRankByUuid.set(hit.uuid, i + 1);
      edgeByUuid.set(hit.uuid, stripEdgeBm25Score(hit));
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
      if (!edgeByUuid.has(match.uuid)) {
        vectorOnlyUuids.push(match.uuid);
      }
    }
  }

  const hydratedEdges = await hydrateFilteredEdges(
    deps.db,
    tenantId,
    vectorOnlyUuids,
    allowedGroups,
    {
      edgeTypes: normalizedEdgeTypes,
      onlyActive: input.onlyActive,
      validAt: input.validAt,
      invalidAt: input.invalidAt,
    },
  );
  for (const [uuid, edge] of hydratedEdges) {
    edgeByUuid.set(uuid, edge);
  }

  const results: ScoredFact[] = [];
  for (const [uuid, edge] of edgeByUuid) {
    const semanticRank = semanticRankByUuid.get(uuid);
    const ftsRank = ftsRankByUuid.get(uuid);
    const ranks: number[] = [];
    if (semanticRank !== undefined) {
      ranks.push(semanticRank);
    }
    if (ftsRank !== undefined) {
      ranks.push(ftsRank);
    }

    const hopDistance = traversal?.edgeDistances.get(uuid);
    const proximityBoost = hopDistance !== undefined ? 1 / (DEFAULT_RRF_K + hopDistance) : 0;
    const score = computeRrfScore(ranks, DEFAULT_RRF_K) + proximityBoost;

    const scoredFact: ScoredFact = {
      ...edge,
      score,
    };
    if (semanticRank !== undefined) {
      scoredFact.semanticRank = semanticRank;
    }
    if (ftsRank !== undefined) {
      scoredFact.ftsRank = ftsRank;
    }
    if (hopDistance !== undefined) {
      scoredFact.hopDistance = hopDistance;
    }
    results.push(scoredFact);
  }

  results.sort(compareByScoreDescUuidAsc);

  let ranked = results;
  if (input.rerank === true && deps.rerankerAi && ranked.length > 1) {
    ranked = await rerankWithCrossEncoder(
      deps.rerankerAi,
      input.query,
      ranked,
      (item) => `${item.name}: ${item.fact}`,
      deps.rerankerModel ?? DEFAULT_WORKERS_AI_RERANKER_MODEL,
    );
  }
  if (input.mmr === true && ranked.length > 1) {
    return rerankWithMmr(ranked, (item) => `${item.name}: ${item.fact}`, maxFacts, input.mmrLambda);
  }
  return ranked.slice(0, maxFacts);
}

export async function searchNodes(
  deps: HybridSearchDeps,
  auth: AuthContext,
  input: HybridSearchNodesParams,
): Promise<ScoredNode[]> {
  if (typeof input.query !== "string") {
    throw new AuthError(400, "invalid_input", "query must be a string");
  }

  const normalizedEdgeTypes = validateAndDeduplicateEdgeTypes(input.edgeTypes);
  const { tenantId, allowedGroups, scopedAuth } = await resolveHybridContext(
    deps.db,
    auth,
    input.groupIds,
    input.tenantId,
  );

  if (input.query.trim().length === 0) {
    return [];
  }

  const maxNodes = clampMaxResults(input.maxNodes);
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
      kind: "entity",
      groupIds: input.groupIds,
      topK: DEFAULT_HYBRID_CANDIDATE_LIMIT,
    }),
    searchEntitiesFts(deps.db, scopedAuth, {
      query: input.query,
      groupIds: input.groupIds,
      limit: DEFAULT_HYBRID_CANDIDATE_LIMIT,
      tenantId,
    }),
    traversalPromise,
  ]);

  const entityByUuid = new Map<string, EntityRecord>();
  const ftsRankByUuid = new Map<string, number>();
  for (let i = 0; i < ftsHits.length; i++) {
    const hit = ftsHits[i];
    if (!hit) {
      continue;
    }
    if (!ftsRankByUuid.has(hit.uuid)) {
      ftsRankByUuid.set(hit.uuid, i + 1);
      entityByUuid.set(hit.uuid, stripEntityBm25Score(hit));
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
      if (!entityByUuid.has(match.uuid)) {
        vectorOnlyUuids.push(match.uuid);
      }
    }
  }

  const hydratedEntities = await hydrateFilteredEntities(
    deps.db,
    tenantId,
    vectorOnlyUuids,
    allowedGroups,
  );
  for (const [uuid, entity] of hydratedEntities) {
    entityByUuid.set(uuid, entity);
  }

  const results: ScoredNode[] = [];
  for (const [uuid, entity] of entityByUuid) {
    const semanticRank = semanticRankByUuid.get(uuid);
    const ftsRank = ftsRankByUuid.get(uuid);
    const ranks: number[] = [];
    if (semanticRank !== undefined) {
      ranks.push(semanticRank);
    }
    if (ftsRank !== undefined) {
      ranks.push(ftsRank);
    }

    const hopDistance = traversal?.nodeDistances.get(uuid);
    const proximityBoost = hopDistance !== undefined ? 1 / (DEFAULT_RRF_K + hopDistance) : 0;
    const score = computeRrfScore(ranks, DEFAULT_RRF_K) + proximityBoost;

    const scoredNode: ScoredNode = {
      ...entity,
      score,
    };
    if (semanticRank !== undefined) {
      scoredNode.semanticRank = semanticRank;
    }
    if (ftsRank !== undefined) {
      scoredNode.ftsRank = ftsRank;
    }
    if (hopDistance !== undefined) {
      scoredNode.hopDistance = hopDistance;
    }
    results.push(scoredNode);
  }

  results.sort(compareByScoreDescUuidAsc);

  let ranked = results;
  if (input.rerank === true && deps.rerankerAi && ranked.length > 1) {
    ranked = await rerankWithCrossEncoder(
      deps.rerankerAi,
      input.query,
      ranked,
      (item) => (item.summary ? `${item.name}: ${item.summary}` : item.name),
      deps.rerankerModel ?? DEFAULT_WORKERS_AI_RERANKER_MODEL,
    );
  }
  if (input.mmr === true && ranked.length > 1) {
    return rerankWithMmr(
      ranked,
      (item) => (item.summary ? `${item.name}: ${item.summary}` : item.name),
      maxNodes,
      input.mmrLambda,
    );
  }
  return ranked.slice(0, maxNodes);
}
