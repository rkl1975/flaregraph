import { z } from "zod";
import type { DecisionProvider } from "../ai/decisions";
import type { EmbeddingProvider } from "../ai/embeddings";
import {
  type AuthContext,
  AuthError,
  assertUtf8MaxBytes,
  MAX_IDENTIFIER_BYTES,
  sha256Hex,
} from "../auth/keys";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";

export const ENTITY_AUTO_MERGE_SCORE = 0.9;
export const ENTITY_DECISION_MIN_SCORE = 0.72;
export const ENTITY_VECTOR_TOP_K = 3;
export const ENTITY_RESOLUTION_BATCH_SIZE = 10;
export const EMBEDDING_BATCH_SIZE = 100;
const D1_IN_CLAUSE_CHUNK_SIZE = 50;

export const JsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type JsonScalar = z.infer<typeof JsonScalarSchema>;

export const ExtractedEntitySchema = z.object({
  name: z.string().min(1),
  labels: z.array(z.string()).default(["Entity"]),
  summary: z.string().default(""),
  attributes: z.record(z.string(), JsonScalarSchema).nullable().optional(),
});
export type ExtractedEntity = z.infer<typeof ExtractedEntitySchema>;

export const ExtractedFactSchema = z.object({
  source_entity_name: z.string().min(1),
  target_entity_name: z.string().min(1),
  name: z.string().min(1),
  fact: z.string().min(1),
  valid_at: z.string().nullable().optional(),
  invalid_at: z.string().nullable().optional(),
  attributes: z.record(z.string(), JsonScalarSchema).nullable().optional(),
});
export type ExtractedFact = z.infer<typeof ExtractedFactSchema>;

export const MAX_EXTRACTED_ENTITIES = 50;
export const MAX_EXTRACTED_FACTS = 100;

export const EpisodeExtractionSchema = z.object({
  entities: z.array(ExtractedEntitySchema).max(MAX_EXTRACTED_ENTITIES),
  facts: z.array(ExtractedFactSchema).max(MAX_EXTRACTED_FACTS),
});
export type EpisodeExtraction = z.infer<typeof EpisodeExtractionSchema>;

export interface ResolveEntityBatchDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  decision: DecisionProvider;
}

export interface ResolveEntityBatchInput {
  tenantId: string;
  groupId: string;
  episodeUuid: string;
  entities: ExtractedEntity[];
  nowIso?: string;
}

export interface ResolveEntityBatchStats {
  exactMatches: number;
  vectorAutoMerges: number;
  decisionCalls: number;
  created: number;
  embeddingsComputed: number;
}

export interface ResolveEntityBatchResult {
  nameToUuid: Record<string, string>;
  stats: ResolveEntityBatchStats;
}

interface EntityRow {
  uuid: string;
  name: string;
  normalized_name: string;
  summary: string;
  labels: string;
  text_sha256: string;
  attributes: string | null;
}

interface NormalizedCandidate {
  name: string;
  normalizedName: string;
  labels: string[];
  summary: string;
  attributes: Record<string, JsonScalar> | null;
}

export function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export async function computeEntityTextSha256(name: string, summary: string): Promise<string> {
  return sha256Hex(`${name}\n${summary}`);
}

function cleanLabels(labels: readonly string[] | undefined): string[] {
  const cleaned: string[] = [];
  for (const label of labels ?? []) {
    const trimmed = label.trim();
    if (trimmed.length > 0 && !cleaned.includes(trimmed)) {
      cleaned.push(trimmed);
    }
  }
  return cleaned.length > 0 ? cleaned : ["Entity"];
}

function mergeLabelArrays(existing: readonly string[], incoming: readonly string[]): string[] {
  const merged: string[] = [];
  for (const label of [...existing, ...incoming]) {
    const trimmed = label.trim();
    if (trimmed.length > 0 && !merged.includes(trimmed)) {
      merged.push(trimmed);
    }
  }
  return merged.length > 0 ? merged : ["Entity"];
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return ["Entity"];
    }
    const labels = parsed.filter((item): item is string => typeof item === "string");
    return cleanLabels(labels);
  } catch {
    return ["Entity"];
  }
}

function parseAttributesJson(raw: string | null): Record<string, JsonScalar> | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, JsonScalar>;
  } catch {
    return null;
  }
}

function mergeAttributes(
  existing: Record<string, JsonScalar> | null,
  incoming: Record<string, JsonScalar> | null | undefined,
): Record<string, JsonScalar> | null {
  if (!existing && !incoming) {
    return null;
  }
  return {
    ...(existing ?? {}),
    ...(incoming ?? {}),
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function deduplicateBatchEntities(entities: readonly ExtractedEntity[]): NormalizedCandidate[] {
  const byNorm = new Map<string, NormalizedCandidate>();

  for (const entity of entities) {
    const trimmedName = entity.name.trim();
    const normalizedName = normalizeEntityName(trimmedName);
    if (normalizedName.length === 0) {
      continue;
    }

    const incomingLabels = cleanLabels(entity.labels);
    const incomingSummary = entity.summary.trim();
    const incomingAttributes = entity.attributes ?? null;

    const existing = byNorm.get(normalizedName);
    if (!existing) {
      byNorm.set(normalizedName, {
        name: trimmedName,
        normalizedName,
        labels: incomingLabels,
        summary: incomingSummary,
        attributes: incomingAttributes ? { ...incomingAttributes } : null,
      });
      continue;
    }

    existing.labels = mergeLabelArrays(existing.labels, incomingLabels);
    if (incomingSummary.length > existing.summary.length) {
      existing.summary = incomingSummary;
    }
    existing.attributes = mergeAttributes(existing.attributes, incomingAttributes);
  }

  return Array.from(byNorm.values());
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchEntitiesByNormalizedNames(
  db: D1Database,
  tenantId: string,
  groupId: string,
  normalizedNames: readonly string[],
): Promise<Map<string, EntityRow>> {
  const result = new Map<string, EntityRow>();
  if (normalizedNames.length === 0) {
    return result;
  }

  for (const chunk of chunkArray(normalizedNames, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const sql = `SELECT uuid, name, normalized_name, summary, labels, text_sha256, attributes
      FROM entities
      WHERE tenant_id = ? AND group_id = ? AND normalized_name IN (${placeholders})`;
    const queryResult = await db
      .prepare(sql)
      .bind(tenantId, groupId, ...chunk)
      .all<EntityRow>();

    for (const row of queryResult.results ?? []) {
      if (!result.has(row.normalized_name)) {
        result.set(row.normalized_name, row);
      }
    }
  }

  return result;
}

async function fetchEntitiesByUuids(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uuids: readonly string[],
): Promise<Map<string, EntityRow>> {
  const result = new Map<string, EntityRow>();
  if (uuids.length === 0) {
    return result;
  }

  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const sql = `SELECT uuid, name, normalized_name, summary, labels, text_sha256, attributes
      FROM entities
      WHERE tenant_id = ? AND group_id = ? AND uuid IN (${placeholders})`;
    const queryResult = await db
      .prepare(sql)
      .bind(tenantId, groupId, ...chunk)
      .all<EntityRow>();

    for (const row of queryResult.results ?? []) {
      result.set(row.uuid, row);
    }
  }

  return result;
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
    vectors.push(...batchVectors);
  }
  return vectors;
}

function createEntityUpsertStatement(
  db: D1Database,
  row: {
    tenantId: string;
    uuid: string;
    groupId: string;
    name: string;
    normalizedName: string;
    labelsJson: string;
    summary: string;
    textSha256: string;
    attributesJson: string | null;
    nowIso: string;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        labels = excluded.labels,
        summary = excluded.summary,
        text_sha256 = excluded.text_sha256,
        attributes = excluded.attributes,
        updated_at = excluded.updated_at`,
    )
    .bind(
      row.tenantId,
      row.uuid,
      row.groupId,
      row.name,
      row.normalizedName,
      row.labelsJson,
      row.summary,
      row.textSha256,
      row.attributesJson,
      row.nowIso,
      row.nowIso,
    );
}

function createEpisodeEntityStatement(
  db: D1Database,
  tenantId: string,
  groupId: string,
  episodeUuid: string,
  entityUuid: string,
  nowIso: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO episode_entities (
        tenant_id, group_id, episode_uuid, entity_uuid, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO NOTHING`,
    )
    .bind(tenantId, groupId, episodeUuid, entityUuid, nowIso);
}

export async function resolveEntityBatch(
  deps: ResolveEntityBatchDeps,
  input: ResolveEntityBatchInput,
): Promise<ResolveEntityBatchResult> {
  assertUtf8MaxBytes(input.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(input.groupId, "group_id", MAX_IDENTIFIER_BYTES);
  if (typeof input.episodeUuid !== "string" || input.episodeUuid.length === 0) {
    throw new AuthError(400, "invalid_input", "episodeUuid must be a non-empty string");
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const stats: ResolveEntityBatchStats = {
    exactMatches: 0,
    vectorAutoMerges: 0,
    decisionCalls: 0,
    created: 0,
    embeddingsComputed: 0,
  };
  const nameToUuid: Record<string, string> = {};

  const candidates = deduplicateBatchEntities(input.entities);
  if (candidates.length === 0) {
    return { nameToUuid, stats };
  }

  const existingByNorm = await fetchEntitiesByNormalizedNames(
    deps.db,
    input.tenantId,
    input.groupId,
    candidates.map((c) => c.normalizedName),
  );

  const unresolved: NormalizedCandidate[] = [];
  const episodeEntityUuids = new Set<string>();

  for (const candidate of candidates) {
    const exact = existingByNorm.get(candidate.normalizedName);
    if (exact) {
      nameToUuid[candidate.normalizedName] = exact.uuid;
      episodeEntityUuids.add(exact.uuid);
      stats.exactMatches += 1;
    } else {
      unresolved.push(candidate);
    }
  }

  const entityUpsertByUuid = new Map<string, D1PreparedStatement>();
  const vectorsToUpsertByUuid = new Map<string, VectorUpsertRecord>();

  if (unresolved.length > 0) {
    const embedTexts = unresolved.map((item) => `${item.name}\n${item.summary}`);
    const vectors = await embedInBatches(deps.embedding, embedTexts);
    stats.embeddingsComputed += unresolved.length;

    const scopedAuth: AuthContext = {
      kind: "api_key",
      tenantId: input.tenantId,
      keyId: "workflow-entity-resolution",
      scopes: ["read", "write"],
      allowedGroupIds: [input.groupId],
    };

    const matchLists = await Promise.all(
      vectors.map((vector) =>
        deps.vectorize.queryScoped(scopedAuth, {
          vector,
          kind: "entity",
          groupIds: [input.groupId],
          topK: ENTITY_VECTOR_TOP_K,
        }),
      ),
    );

    const candidateUuids: string[] = [];
    for (const matches of matchLists) {
      for (const match of matches) {
        candidateUuids.push(match.uuid);
      }
    }

    const existingByUuid = await fetchEntitiesByUuids(
      deps.db,
      input.tenantId,
      input.groupId,
      candidateUuids,
    );

    for (let i = 0; i < unresolved.length; i++) {
      const item = unresolved[i];
      const vector = vectors[i];
      const rawMatches = matchLists[i] ?? [];
      if (!item || !vector) {
        continue;
      }

      const topBackedMatch = rawMatches.find((m) => existingByUuid.has(m.uuid));
      const matchedRow = topBackedMatch ? existingByUuid.get(topBackedMatch.uuid) : undefined;

      let mergeTarget: EntityRow | undefined;

      if (topBackedMatch && matchedRow) {
        if (topBackedMatch.score >= ENTITY_AUTO_MERGE_SCORE) {
          mergeTarget = matchedRow;
          stats.vectorAutoMerges += 1;
        } else if (topBackedMatch.score >= ENTITY_DECISION_MIN_SCORE) {
          stats.decisionCalls += 1;
          const decision = await deps.decision.decideYesNo({
            instructions:
              "Determine whether the extracted entity refers to the same real-world entity as the existing knowledge graph entity.",
            input: JSON.stringify({
              extracted: {
                name: item.name,
                labels: item.labels,
                summary: item.summary,
              },
              existing: {
                name: matchedRow.name,
                labels: parseJsonStringArray(matchedRow.labels),
                summary: matchedRow.summary,
              },
              similarityScore: Number(topBackedMatch.score.toFixed(4)),
            }),
            trueCriteria:
              "Both records refer to the same underlying person, organization, system, concept, or object (including aliases, abbreviations, or updated summaries).",
            falseCriteria:
              "They are distinct entities despite partial semantic or lexical similarity.",
          });

          if (decision.answer) {
            mergeTarget = matchedRow;
          }
        }
      }

      if (mergeTarget) {
        nameToUuid[item.normalizedName] = mergeTarget.uuid;
        episodeEntityUuids.add(mergeTarget.uuid);

        const existingLabels = parseJsonStringArray(mergeTarget.labels);
        const mergedLabels = mergeLabelArrays(existingLabels, item.labels);
        const existingAttrs = parseAttributesJson(mergeTarget.attributes);
        const mergedAttrs = mergeAttributes(existingAttrs, item.attributes);
        const mergedSummary =
          item.summary.length > 0 && item.summary !== mergeTarget.summary
            ? item.summary
            : mergeTarget.summary;

        const nextTextSha256 = await computeEntityTextSha256(mergeTarget.name, mergedSummary);
        const textChanged = nextTextSha256 !== mergeTarget.text_sha256;
        const labelsChanged = !arraysEqual(existingLabels, mergedLabels);
        const attrsJson = mergedAttrs ? JSON.stringify(mergedAttrs) : null;
        const attrsChanged = attrsJson !== mergeTarget.attributes;

        if (textChanged || labelsChanged || attrsChanged) {
          entityUpsertByUuid.set(
            mergeTarget.uuid,
            createEntityUpsertStatement(deps.db, {
              tenantId: input.tenantId,
              uuid: mergeTarget.uuid,
              groupId: input.groupId,
              name: mergeTarget.name,
              normalizedName: mergeTarget.normalized_name,
              labelsJson: JSON.stringify(mergedLabels),
              summary: mergedSummary,
              textSha256: nextTextSha256,
              attributesJson: attrsJson,
              nowIso,
            }),
          );
        }

        if (textChanged) {
          vectorsToUpsertByUuid.set(mergeTarget.uuid, {
            kind: "e",
            uuid: mergeTarget.uuid,
            values: vector,
          });
          mergeTarget.summary = mergedSummary;
          mergeTarget.text_sha256 = nextTextSha256;
        }
        mergeTarget.labels = JSON.stringify(mergedLabels);
        mergeTarget.attributes = attrsJson;
      } else {
        const newUuid = crypto.randomUUID();
        const textSha256 = await computeEntityTextSha256(item.name, item.summary);
        const labelsJson = JSON.stringify(item.labels);
        const attributesJson = item.attributes ? JSON.stringify(item.attributes) : null;

        nameToUuid[item.normalizedName] = newUuid;
        episodeEntityUuids.add(newUuid);
        stats.created += 1;

        entityUpsertByUuid.set(
          newUuid,
          createEntityUpsertStatement(deps.db, {
            tenantId: input.tenantId,
            uuid: newUuid,
            groupId: input.groupId,
            name: item.name,
            normalizedName: item.normalizedName,
            labelsJson,
            summary: item.summary,
            textSha256,
            attributesJson,
            nowIso,
          }),
        );

        vectorsToUpsertByUuid.set(newUuid, {
          kind: "e",
          uuid: newUuid,
          values: vector,
        });
      }
    }
  }

  const d1Statements: D1PreparedStatement[] = Array.from(entityUpsertByUuid.values());
  for (const entityUuid of episodeEntityUuids) {
    d1Statements.push(
      createEpisodeEntityStatement(
        deps.db,
        input.tenantId,
        input.groupId,
        input.episodeUuid,
        entityUuid,
        nowIso,
      ),
    );
  }

  const vectorsToUpsert = Array.from(vectorsToUpsertByUuid.values());
  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }

  if (d1Statements.length > 0) {
    await deps.db.batch(d1Statements);
  }

  return { nameToUuid, stats };
}
