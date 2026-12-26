import type { DecisionProvider } from "../ai/decisions";
import type { EmbeddingProvider } from "../ai/embeddings";
import { assertUtf8MaxBytes } from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import type { EdgeRecord } from "../db/types";
import { ServiceError } from "../services/errors";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";
import {
  collectContradictionCandidates,
  deterministicEdgeUuid,
  evaluateTemporalInvalidation,
  isYearBeyondMax,
  normalizeExtractedTimestamp,
  type PreparedFact,
  parseIsoTimestampMs,
} from "./edge-candidates";
import {
  createEdgeUpsertStatement,
  createInvalidateEdgeStatement,
  fetchActiveEdgesByUuids,
  fetchActiveEdgesForEntitySet,
  fetchExistingSelfEdges,
} from "./edge-store";
import type { ExtractedFact } from "./extraction-schema";
import { resolveMissingFactEntities } from "./fallback-entities";
import { computeEdgeTextSha256, getOwnString, normalizeEntityName, setOwnString } from "./text";

export const EDGE_SIMILARITY_CANDIDATE_THRESHOLD = 0.8;
export const EDGE_RESOLUTION_BATCH_SIZE = 10;
export const EDGE_VECTOR_TOP_K = 10;
export const MAX_EPISODE_DECISION_CALLS = 100;

export interface ResolveEdgeBatchDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  decision: DecisionProvider;
}

export interface ResolveEdgeBatchInput {
  tenantId: string;
  groupId: string;
  episodeUuid: string;
  referenceTime: string;
  facts: ExtractedFact[];
  nameToUuid: Record<string, string>;
  nowIso?: string;
  decisionBudget?: { remaining: number };
}

export interface ResolveEdgeBatchStats {
  inserted: number;
  invalidated: number;
  preClosed: number;
  decisionCalls: number;
  embeddingsComputed: number;
  fallbackEntitiesCreated: number;
}

export interface ResolveEdgeBatchResult {
  edgeUuids: string[];
  invalidatedUuids: string[];
  nameToUuid: Record<string, string>;
  stats: ResolveEdgeBatchStats;
}

export async function resolveAndInvalidateEdgeBatch(
  deps: ResolveEdgeBatchDeps,
  input: ResolveEdgeBatchInput,
): Promise<ResolveEdgeBatchResult> {
  assertUtf8MaxBytes(input.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(input.groupId, "group_id", MAX_IDENTIFIER_BYTES);
  if (typeof input.episodeUuid !== "string" || input.episodeUuid.length === 0) {
    throw new AuthError(400, "invalid_input", "episodeUuid must be a non-empty string");
  }
  if (typeof input.referenceTime !== "string" || input.referenceTime.length === 0) {
    throw new AuthError(400, "invalid_input", "referenceTime must be a non-empty string");
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const resolvedNameToUuid: Record<string, string> = {};
  for (const [key, uuid] of Object.entries(input.nameToUuid)) {
    if (typeof uuid === "string" && uuid.length > 0) {
      setOwnString(resolvedNameToUuid, normalizeEntityName(key), uuid);
    }
  }

  const stats: ResolveEdgeBatchStats = {
    inserted: 0,
    invalidated: 0,
    preClosed: 0,
    decisionCalls: 0,
    embeddingsComputed: 0,
    fallbackEntitiesCreated: 0,
  };

  if (input.facts.length === 0) {
    return {
      edgeUuids: [],
      invalidatedUuids: [],
      nameToUuid: resolvedNameToUuid,
      stats,
    };
  }

  // 1. Resolve missing entity names via D1 lookup or auto-creation before inserting edges
  const fallbackResult = await resolveMissingFactEntities(
    deps,
    {
      tenantId: input.tenantId,
      groupId: input.groupId,
      episodeUuid: input.episodeUuid,
      facts: input.facts,
      nowIso,
    },
    resolvedNameToUuid,
  );
  stats.fallbackEntitiesCreated += fallbackResult.createdCount;
  stats.embeddingsComputed += fallbackResult.embeddingsComputed;

  // 2. Prepare fact metadata & compute deterministic edge UUIDs
  const preparedFacts: PreparedFact[] = [];
  const referencedEntityUuids = new Set<string>();

  for (let idx = 0; idx < input.facts.length; idx++) {
    const fact = input.facts[idx];
    if (!fact) {
      continue;
    }
    const sourceNorm = normalizeEntityName(fact.source_entity_name);
    const targetNorm = normalizeEntityName(fact.target_entity_name);
    const sourceUuid = getOwnString(resolvedNameToUuid, sourceNorm);
    const targetUuid = getOwnString(resolvedNameToUuid, targetNorm);
    if (!sourceUuid || !targetUuid) {
      throw new Error(
        `Failed to resolve entity UUIDs for fact '${fact.name}' (${fact.source_entity_name} -> ${fact.target_entity_name})`,
      );
    }

    const factName = fact.name.trim();
    const factText = fact.fact.trim();
    if (factName.length === 0 || factText.length === 0) {
      throw new AuthError(400, "invalid_input", "Fact name and fact text must be non-empty");
    }

    const textSha256 = await computeEdgeTextSha256(factName, factText);
    const newEdgeUuid = await deterministicEdgeUuid(
      input.tenantId,
      input.groupId,
      input.episodeUuid,
      idx,
      sourceUuid,
      targetUuid,
      textSha256,
    );

    referencedEntityUuids.add(sourceUuid);
    referencedEntityUuids.add(targetUuid);

    preparedFacts.push({
      index: idx,
      fact,
      sourceUuid,
      targetUuid,
      factName,
      factText,
      embedText: `${factName}\n${factText}`,
      textSha256,
      newEdgeUuid,
    });
  }

  // 3. Batch-embed all fact texts (provider handles batching internally)
  const factVectors = await deps.embedding.embed(preparedFacts.map((item) => item.embedText));
  stats.embeddingsComputed += preparedFacts.length;

  // 4. Fetch existing self edges (for retry vector skip), D1 pair candidates, and Vectorize fact matches
  const scopedAuth: AuthContext = {
    kind: "api_key",
    tenantId: input.tenantId,
    keyId: "workflow-edge-invalidation",
    scopes: ["read", "write"],
    allowedGroupIds: [input.groupId],
  };

  const [existingSelfMap, activePairEdges, vectorMatchLists] = await Promise.all([
    fetchExistingSelfEdges(
      deps.db,
      input.tenantId,
      preparedFacts.map((item) => item.newEdgeUuid),
    ),
    fetchActiveEdgesForEntitySet(
      deps.db,
      input.tenantId,
      input.groupId,
      Array.from(referencedEntityUuids),
    ),
    Promise.all(
      factVectors.map((vector) =>
        deps.vectorize.queryScoped(scopedAuth, {
          vector,
          kind: "fact",
          groupIds: [input.groupId],
          topK: EDGE_VECTOR_TOP_K,
        }),
      ),
    ),
  ]);

  const highScoreVectorUuids: string[] = [];
  for (const matches of vectorMatchLists) {
    for (const match of matches) {
      if (match.score >= EDGE_SIMILARITY_CANDIDATE_THRESHOLD) {
        highScoreVectorUuids.push(match.uuid);
      }
    }
  }

  const hydratedVectorEdges = await fetchActiveEdgesByUuids(
    deps.db,
    input.tenantId,
    input.groupId,
    highScoreVectorUuids,
  );

  // Track active edges in memory across the batch (pre-seeded from D1, updated as batch runs)
  const activeEdgesByUuid = new Map<string, EdgeRecord>();
  const activeBatchEdgeVectors = new Map<string, number[]>();
  for (const row of activePairEdges) {
    activeEdgesByUuid.set(row.uuid, row);
  }
  for (const [uuid, row] of hydratedVectorEdges.entries()) {
    activeEdgesByUuid.set(uuid, row);
  }
  const invalidatedInBatch = new Set<string>();

  const d1Statements: D1PreparedStatement[] = [];
  const vectorsToUpsert: VectorUpsertRecord[] = [];
  const pendingEdgeHashStamps: Array<{ uuid: string; textSha256: string }> = [];
  const insertedEdgeUuids: string[] = [];
  const invalidatedEdgeUuids: string[] = [];
  const decisionBudget = input.decisionBudget ?? { remaining: MAX_EPISODE_DECISION_CALLS };

  for (let i = 0; i < preparedFacts.length; i++) {
    const item = preparedFacts[i];
    const vector = factVectors[i];
    const rawVectorMatches = vectorMatchLists[i] ?? [];
    if (!item || !vector) {
      continue;
    }

    const candidatesByUuid = collectContradictionCandidates({
      item,
      vector,
      rawVectorMatches,
      activeEdgesByUuid,
      activeBatchEdgeVectors,
      invalidatedInBatch,
      similarityThreshold: EDGE_SIMILARITY_CANDIDATE_THRESHOLD,
      vectorTopK: EDGE_VECTOR_TOP_K,
    });

    const refYearBeyondMax = isYearBeyondMax(input.referenceTime);
    const factValidAtBeyondMax = isYearBeyondMax(item.fact.valid_at);
    const normalizedRefTime =
      normalizeExtractedTimestamp(input.referenceTime) ??
      normalizeExtractedTimestamp(nowIso) ??
      nowIso;
    const newValidAt = normalizeExtractedTimestamp(item.fact.valid_at) ?? normalizedRefTime;
    const newValidAtMs = parseIsoTimestampMs(newValidAt, normalizedRefTime, nowIso);

    const explicitInvalidAt = normalizeExtractedTimestamp(item.fact.invalid_at);

    const evaluation = await evaluateTemporalInvalidation({
      decision: deps.decision,
      candidates: candidatesByUuid.values(),
      item,
      newValidAt,
      newValidAtMs,
      explicitInvalidAt,
      nowIso,
      decisionBudget,
      skipInvalidation: factValidAtBeyondMax || (item.fact.valid_at == null && refYearBeyondMax),
    });
    stats.decisionCalls += evaluation.decisionCalls;

    for (const candidateUuid of evaluation.toInvalidateUuids) {
      d1Statements.push(
        createInvalidateEdgeStatement(
          deps.db,
          input.tenantId,
          input.groupId,
          candidateUuid,
          newValidAt,
          nowIso,
        ),
      );
      invalidatedInBatch.add(candidateUuid);
      activeEdgesByUuid.delete(candidateUuid);
      activeBatchEdgeVectors.delete(candidateUuid);
      invalidatedEdgeUuids.push(candidateUuid);
      stats.invalidated += 1;
    }

    if (evaluation.preClosed) {
      stats.preClosed += 1;
    }

    const finalInvalidAt = evaluation.finalInvalidAt;
    const finalExpiredAt = finalInvalidAt !== null ? nowIso : null;
    const episodesJson = JSON.stringify([input.episodeUuid]);
    const attributesJson = item.fact.attributes ? JSON.stringify(item.fact.attributes) : null;

    const existingSelf = existingSelfMap.get(item.newEdgeUuid);
    const needsVectorUpsert = !existingSelf || existingSelf.text_sha256 !== item.textSha256;

    const edgeRecord: EdgeRecord = {
      tenant_id: input.tenantId,
      uuid: item.newEdgeUuid,
      group_id: input.groupId,
      source_node_uuid: item.sourceUuid,
      target_node_uuid: item.targetUuid,
      name: item.factName,
      fact: item.factText,
      text_sha256: needsVectorUpsert ? "" : item.textSha256,
      episodes: episodesJson,
      created_at: nowIso,
      valid_at: newValidAt,
      invalid_at: finalInvalidAt,
      expired_at: finalExpiredAt,
      attributes: attributesJson,
    };

    d1Statements.push(createEdgeUpsertStatement(deps.db, edgeRecord));

    insertedEdgeUuids.push(item.newEdgeUuid);
    stats.inserted += 1;

    if (finalInvalidAt === null) {
      activeEdgesByUuid.set(item.newEdgeUuid, edgeRecord);
      activeBatchEdgeVectors.set(item.newEdgeUuid, vector);
    }

    if (needsVectorUpsert) {
      vectorsToUpsert.push({
        kind: "f",
        uuid: item.newEdgeUuid,
        values: vector,
      });
      pendingEdgeHashStamps.push({
        uuid: item.newEdgeUuid,
        textSha256: item.textSha256,
      });
    }
  }

  if (d1Statements.length > 0) {
    try {
      await deps.db.batch(d1Statements);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/NOT NULL constraint failed:\s*(?:entities|edges)\.group_id/i.test(msg)) {
        throw new ServiceError(
          409,
          "group_conflict",
          "Concurrent cross-group conflict detected while writing edges",
        );
      }
      throw err;
    }
  }

  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }

  if (pendingEdgeHashStamps.length > 0) {
    const stampStatements = pendingEdgeHashStamps.map((stamp) =>
      deps.db
        .prepare(
          "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(stamp.textSha256, input.tenantId, input.groupId, stamp.uuid),
    );
    await deps.db.batch(stampStatements);
  }

  return {
    edgeUuids: insertedEdgeUuids,
    invalidatedUuids: invalidatedEdgeUuids,
    nameToUuid: resolvedNameToUuid,
    stats,
  };
}
