import type { DecisionProvider } from "../ai/decisions";
import type { EmbeddingProvider } from "../ai/embeddings";
import {
  type AuthContext,
  AuthError,
  assertUtf8MaxBytes,
  MAX_IDENTIFIER_BYTES,
  sha256Hex,
} from "../auth/keys";
import type { EdgeRecord } from "../db/tenants";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";
import {
  computeEntityTextSha256,
  EMBEDDING_BATCH_SIZE,
  type ExtractedFact,
  normalizeEntityName,
} from "./entity-resolution";

export const EDGE_SIMILARITY_CANDIDATE_THRESHOLD = 0.8;
export const EDGE_RESOLUTION_BATCH_SIZE = 10;
export const EDGE_VECTOR_TOP_K = 10;
const D1_IN_CLAUSE_CHUNK_SIZE = 50;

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

interface ExistingEntityLookupRow {
  uuid: string;
  normalized_name: string;
}

interface ExistingSelfEdgeRow {
  uuid: string;
  text_sha256: string;
}

interface PreparedFact {
  index: number;
  fact: ExtractedFact;
  sourceUuid: string;
  targetUuid: string;
  factName: string;
  factText: string;
  embedText: string;
  textSha256: string;
  newEdgeUuid: string;
}

export async function computeEdgeTextSha256(name: string, fact: string): Promise<string> {
  return sha256Hex(`${name}\n${fact}`);
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function embedInBatches(
  embedding: EmbeddingProvider,
  texts: readonly string[],
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }
  const vectors: number[][] = [];
  for (const chunk of chunkArray(texts, EMBEDDING_BATCH_SIZE)) {
    const batchVectors = await embedding.embed(chunk);
    if (batchVectors.length !== chunk.length) {
      throw new Error(
        `Embedding provider returned ${batchVectors.length} vectors for ${chunk.length} inputs`,
      );
    }
    vectors.push(...batchVectors);
  }
  return vectors;
}

async function deterministicEdgeUuid(
  tenantId: string,
  groupId: string,
  episodeUuid: string,
  index: number,
  sourceUuid: string,
  targetUuid: string,
  textSha256: string,
): Promise<string> {
  const hex = await sha256Hex(
    `${tenantId}\0${groupId}\0${episodeUuid}\0${index}\0${sourceUuid}\0${targetUuid}\0${textSha256}`,
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function parseIsoTimestampMs(
  candidate: string | null | undefined,
  fallbackPrimary: string,
  fallbackSecondary: string,
): number {
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const primaryMs = Date.parse(fallbackPrimary);
  if (Number.isFinite(primaryMs)) {
    return primaryMs;
  }
  const secondaryMs = Date.parse(fallbackSecondary);
  if (Number.isFinite(secondaryMs)) {
    return secondaryMs;
  }
  return 0;
}

async function resolveMissingFactEntities(
  deps: ResolveEdgeBatchDeps,
  input: {
    tenantId: string;
    groupId: string;
    episodeUuid: string;
    facts: readonly ExtractedFact[];
    nowIso: string;
  },
  resolvedNameToUuid: Record<string, string>,
): Promise<{ createdCount: number; embeddingsComputed: number }> {
  const missingByNorm = new Map<string, string>();

  for (const fact of input.facts) {
    for (const rawName of [fact.source_entity_name, fact.target_entity_name]) {
      const trimmed = rawName.trim();
      const norm = normalizeEntityName(trimmed);
      if (norm.length === 0) {
        throw new AuthError(400, "invalid_input", "Fact entity name must be a non-empty string");
      }
      if (!resolvedNameToUuid[norm] && !missingByNorm.has(norm)) {
        missingByNorm.set(norm, trimmed);
      }
    }
  }

  if (missingByNorm.size === 0) {
    return { createdCount: 0, embeddingsComputed: 0 };
  }

  const missingNorms = Array.from(missingByNorm.keys());
  const d1Statements: D1PreparedStatement[] = [];

  for (const chunk of chunkArray(missingNorms, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await deps.db
      .prepare(
        `SELECT uuid, normalized_name
           FROM entities
          WHERE tenant_id = ? AND group_id = ? AND normalized_name IN (${placeholders})`,
      )
      .bind(input.tenantId, input.groupId, ...chunk)
      .all<ExistingEntityLookupRow>();

    for (const row of res.results ?? []) {
      if (!resolvedNameToUuid[row.normalized_name]) {
        resolvedNameToUuid[row.normalized_name] = row.uuid;
        d1Statements.push(
          deps.db
            .prepare(
              `INSERT INTO episode_entities (
                tenant_id, group_id, episode_uuid, entity_uuid, created_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO NOTHING`,
            )
            .bind(input.tenantId, input.groupId, input.episodeUuid, row.uuid, input.nowIso),
        );
      }
    }
  }

  const stillMissing: Array<{ norm: string; name: string }> = [];
  for (const [norm, name] of missingByNorm.entries()) {
    if (!resolvedNameToUuid[norm]) {
      stillMissing.push({ norm, name });
    }
  }

  let createdCount = 0;
  let embeddingsComputed = 0;
  const vectorsToUpsert: VectorUpsertRecord[] = [];

  if (stillMissing.length > 0) {
    const embedTexts = stillMissing.map((item) => `${item.name}\n`);
    const vectors = await embedInBatches(deps.embedding, embedTexts);
    embeddingsComputed += stillMissing.length;

    const defaultLabelsJson = JSON.stringify(["Entity"]);

    for (let i = 0; i < stillMissing.length; i++) {
      const item = stillMissing[i];
      const vector = vectors[i];
      if (!item || !vector) {
        continue;
      }

      const newUuid = crypto.randomUUID();
      const textSha256 = await computeEntityTextSha256(item.name, "");
      resolvedNameToUuid[item.norm] = newUuid;
      createdCount += 1;

      d1Statements.push(
        deps.db
          .prepare(
            `INSERT INTO entities (
              tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            ON CONFLICT(tenant_id, uuid) DO UPDATE SET
              labels = excluded.labels,
              summary = excluded.summary,
              text_sha256 = excluded.text_sha256,
              updated_at = excluded.updated_at`,
          )
          .bind(
            input.tenantId,
            newUuid,
            input.groupId,
            item.name,
            item.norm,
            defaultLabelsJson,
            "",
            textSha256,
            input.nowIso,
            input.nowIso,
          ),
      );

      d1Statements.push(
        deps.db
          .prepare(
            `INSERT INTO episode_entities (
              tenant_id, group_id, episode_uuid, entity_uuid, created_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO NOTHING`,
          )
          .bind(input.tenantId, input.groupId, input.episodeUuid, newUuid, input.nowIso),
      );

      vectorsToUpsert.push({
        kind: "e",
        uuid: newUuid,
        values: vector,
      });
    }
  }

  if (d1Statements.length > 0) {
    await deps.db.batch(d1Statements);
  }
  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }

  return { createdCount, embeddingsComputed };
}

async function fetchActiveEdgesForEntitySet(
  db: D1Database,
  tenantId: string,
  groupId: string,
  entityUuids: readonly string[],
): Promise<EdgeRecord[]> {
  if (entityUuids.length === 0) {
    return [];
  }

  const uniqueUuids = Array.from(new Set(entityUuids));
  const byUuid = new Map<string, EdgeRecord>();

  for (const sourceChunk of chunkArray(uniqueUuids, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const sourcePlaceholders = sourceChunk.map(() => "?").join(", ");
    for (const targetChunk of chunkArray(uniqueUuids, D1_IN_CLAUSE_CHUNK_SIZE)) {
      const targetPlaceholders = targetChunk.map(() => "?").join(", ");
      const res = await db
        .prepare(
          `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
                  name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
             FROM edges
            WHERE tenant_id = ?
              AND group_id = ?
              AND invalid_at IS NULL
              AND source_node_uuid IN (${sourcePlaceholders})
              AND target_node_uuid IN (${targetPlaceholders})`,
        )
        .bind(tenantId, groupId, ...sourceChunk, ...targetChunk)
        .all<EdgeRecord>();

      for (const row of res.results ?? []) {
        byUuid.set(row.uuid, row);
      }
    }
  }

  return Array.from(byUuid.values());
}

async function fetchActiveEdgesByUuids(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uuids: readonly string[],
): Promise<Map<string, EdgeRecord>> {
  const result = new Map<string, EdgeRecord>();
  if (uuids.length === 0) {
    return result;
  }

  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
                name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
           FROM edges
          WHERE tenant_id = ?
            AND group_id = ?
            AND invalid_at IS NULL
            AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, groupId, ...chunk)
      .all<EdgeRecord>();

    for (const row of res.results ?? []) {
      result.set(row.uuid, row);
    }
  }

  return result;
}

async function fetchExistingSelfEdges(
  db: D1Database,
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, ExistingSelfEdgeRow>> {
  const result = new Map<string, ExistingSelfEdgeRow>();
  if (uuids.length === 0) {
    return result;
  }

  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, text_sha256
           FROM edges
          WHERE tenant_id = ?
            AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, ...chunk)
      .all<ExistingSelfEdgeRow>();

    for (const row of res.results ?? []) {
      result.set(row.uuid, row);
    }
  }

  return result;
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
      resolvedNameToUuid[normalizeEntityName(key)] = uuid;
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

  // 1. Audit #9: Resolve missing entity names via D1 lookup or auto-creation before inserting edges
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
    const sourceUuid = resolvedNameToUuid[sourceNorm];
    const targetUuid = resolvedNameToUuid[targetNorm];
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

  // 3. Batch-embed all fact texts (<= 100/call)
  const factVectors = await embedInBatches(
    deps.embedding,
    preparedFacts.map((item) => item.embedText),
  );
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
  for (const row of activePairEdges) {
    activeEdgesByUuid.set(row.uuid, row);
  }
  for (const [uuid, row] of hydratedVectorEdges.entries()) {
    activeEdgesByUuid.set(uuid, row);
  }
  const invalidatedInBatch = new Set<string>();

  const d1Statements: D1PreparedStatement[] = [];
  const vectorsToUpsert: VectorUpsertRecord[] = [];
  const insertedEdgeUuids: string[] = [];
  const invalidatedEdgeUuids: string[] = [];

  for (let i = 0; i < preparedFacts.length; i++) {
    const item = preparedFacts[i];
    const vector = factVectors[i];
    const rawVectorMatches = vectorMatchLists[i] ?? [];
    if (!item || !vector) {
      continue;
    }

    // Gather deduplicated active candidates strictly scoped to (tenantId, groupId)
    const candidatesByUuid = new Map<string, EdgeRecord>();

    for (const candidate of activeEdgesByUuid.values()) {
      if (candidate.uuid === item.newEdgeUuid || invalidatedInBatch.has(candidate.uuid)) {
        continue;
      }
      const samePair =
        (candidate.source_node_uuid === item.sourceUuid &&
          candidate.target_node_uuid === item.targetUuid) ||
        (candidate.source_node_uuid === item.targetUuid &&
          candidate.target_node_uuid === item.sourceUuid);
      if (samePair) {
        candidatesByUuid.set(candidate.uuid, candidate);
      }
    }

    for (const match of rawVectorMatches) {
      if (match.score < EDGE_SIMILARITY_CANDIDATE_THRESHOLD) {
        continue;
      }
      if (match.uuid === item.newEdgeUuid || invalidatedInBatch.has(match.uuid)) {
        continue;
      }
      const hydrated = activeEdgesByUuid.get(match.uuid);
      if (hydrated) {
        candidatesByUuid.set(hydrated.uuid, hydrated);
      }
    }

    const rawValidAt = item.fact.valid_at?.trim();
    const newValidAt = rawValidAt && rawValidAt.length > 0 ? rawValidAt : input.referenceTime;
    const newValidAtMs = parseIsoTimestampMs(newValidAt, input.referenceTime, nowIso);

    const rawExplicitInvalidAt = item.fact.invalid_at?.trim();
    const explicitInvalidAt =
      rawExplicitInvalidAt && rawExplicitInvalidAt.length > 0 ? rawExplicitInvalidAt : null;

    let preClosedInvalidAt: string | null = null;
    let preClosedInvalidAtMs: number | null = null;

    if (candidatesByUuid.size >= 1) {
      for (const candidate of candidatesByUuid.values()) {
        stats.decisionCalls += 1;
        const decision = await deps.decision.decideYesNo({
          instructions:
            "Determine whether the new fact contradicts, replaces, or invalidates the existing active knowledge graph fact.",
          input: JSON.stringify({
            candidate_uuid: candidate.uuid,
            existing_fact: {
              uuid: candidate.uuid,
              name: candidate.name,
              fact: candidate.fact,
              valid_at: candidate.valid_at,
              created_at: candidate.created_at,
            },
            new_fact: {
              name: item.factName,
              fact: item.factText,
              valid_at: newValidAt,
            },
          }),
          trueCriteria:
            "The new fact contradicts, updates, or supersedes the existing fact so both cannot simultaneously be active (for example: changed role, employer, location, status, preference, or corrected value).",
          falseCriteria:
            "Both facts can coexist as compatible, additive, or unrelated truths without contradiction.",
        });

        if (!decision.answer) {
          continue;
        }

        const existingValidAtStr = candidate.valid_at ?? candidate.created_at;
        const existingValidAtMs = parseIsoTimestampMs(
          existingValidAtStr,
          candidate.created_at,
          nowIso,
        );

        if (newValidAtMs >= existingValidAtMs) {
          // New fact is newer or contemporaneous -> invalidate the older active edge
          d1Statements.push(
            deps.db
              .prepare(
                `UPDATE edges
                    SET invalid_at = ?,
                        expired_at = ?
                  WHERE tenant_id = ?
                    AND uuid = ?
                    AND invalid_at IS NULL`,
              )
              .bind(newValidAt, nowIso, input.tenantId, candidate.uuid),
          );
          invalidatedInBatch.add(candidate.uuid);
          activeEdgesByUuid.delete(candidate.uuid);
          invalidatedEdgeUuids.push(candidate.uuid);
          stats.invalidated += 1;
        } else {
          // Out-of-order historical fact (new.valid_at < existing.valid_at):
          // keep the newer existing edge active, and pre-close the historical fact.
          if (preClosedInvalidAtMs === null || existingValidAtMs < preClosedInvalidAtMs) {
            preClosedInvalidAt = existingValidAtStr;
            preClosedInvalidAtMs = existingValidAtMs;
          }
        }
      }
    }

    let finalInvalidAt: string | null = explicitInvalidAt;
    if (preClosedInvalidAt !== null) {
      if (finalInvalidAt === null) {
        finalInvalidAt = preClosedInvalidAt;
      } else {
        const explicitMs = parseIsoTimestampMs(finalInvalidAt, preClosedInvalidAt, nowIso);
        if (preClosedInvalidAtMs !== null && preClosedInvalidAtMs < explicitMs) {
          finalInvalidAt = preClosedInvalidAt;
        }
      }
      stats.preClosed += 1;
    }

    const finalExpiredAt = finalInvalidAt !== null ? nowIso : null;
    const episodesJson = JSON.stringify([input.episodeUuid]);
    const attributesJson = item.fact.attributes ? JSON.stringify(item.fact.attributes) : null;

    d1Statements.push(
      deps.db
        .prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
            name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            name = excluded.name,
            fact = excluded.fact,
            text_sha256 = excluded.text_sha256,
            episodes = excluded.episodes,
            valid_at = excluded.valid_at,
            invalid_at = excluded.invalid_at,
            expired_at = excluded.expired_at,
            attributes = excluded.attributes`,
        )
        .bind(
          input.tenantId,
          item.newEdgeUuid,
          input.groupId,
          item.sourceUuid,
          item.targetUuid,
          item.factName,
          item.factText,
          item.textSha256,
          episodesJson,
          nowIso,
          newValidAt,
          finalInvalidAt,
          finalExpiredAt,
          attributesJson,
        ),
    );

    insertedEdgeUuids.push(item.newEdgeUuid);
    stats.inserted += 1;

    if (finalInvalidAt === null) {
      activeEdgesByUuid.set(item.newEdgeUuid, {
        tenant_id: input.tenantId,
        uuid: item.newEdgeUuid,
        group_id: input.groupId,
        source_node_uuid: item.sourceUuid,
        target_node_uuid: item.targetUuid,
        name: item.factName,
        fact: item.factText,
        text_sha256: item.textSha256,
        episodes: episodesJson,
        created_at: nowIso,
        valid_at: newValidAt,
        invalid_at: null,
        expired_at: null,
        attributes: attributesJson,
      });
    }

    const existingSelf = existingSelfMap.get(item.newEdgeUuid);
    if (!existingSelf || existingSelf.text_sha256 !== item.textSha256) {
      vectorsToUpsert.push({
        kind: "f",
        uuid: item.newEdgeUuid,
        values: vector,
      });
    }
  }

  if (d1Statements.length > 0) {
    await deps.db.batch(d1Statements);
  }

  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }

  return {
    edgeUuids: insertedEdgeUuids,
    invalidatedUuids: invalidatedEdgeUuids,
    nameToUuid: resolvedNameToUuid,
    stats,
  };
}
