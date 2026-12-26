import type { EmbeddingProvider } from "../ai/embeddings";
import { AuthError } from "../auth/types";
import { ServiceError } from "../services/errors";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";
import {
  createEntityUpsertStatement,
  createEpisodeEntityStatement,
  fetchEntitiesByNormalizedNames,
} from "./entity-store";
import type { ExtractedFact } from "./extraction-schema";
import { computeEntityTextSha256, getOwnString, normalizeEntityName, setOwnString } from "./text";

export interface ResolveMissingFactEntitiesDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
}

export interface ResolveMissingFactEntitiesInput {
  tenantId: string;
  groupId: string;
  episodeUuid: string;
  facts: readonly ExtractedFact[];
  nowIso: string;
}

export async function resolveMissingFactEntities(
  deps: ResolveMissingFactEntitiesDeps,
  input: ResolveMissingFactEntitiesInput,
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
      if (!getOwnString(resolvedNameToUuid, norm) && !missingByNorm.has(norm)) {
        missingByNorm.set(norm, trimmed);
      }
    }
  }

  if (missingByNorm.size === 0) {
    return { createdCount: 0, embeddingsComputed: 0 };
  }

  const missingNorms = Array.from(missingByNorm.keys());
  const d1Statements: D1PreparedStatement[] = [];
  const existingByNorm = await fetchEntitiesByNormalizedNames(
    deps.db,
    input.tenantId,
    input.groupId,
    missingNorms,
  );

  let createdCount = 0;
  let embeddingsComputed = 0;
  const vectorsToUpsert: VectorUpsertRecord[] = [];
  const pendingHashStamps: Array<{ uuid: string; textSha256: string }> = [];
  const pendingExistingRows: Array<{ uuid: string; name: string; summary: string }> = [];

  for (const [norm, row] of existingByNorm.entries()) {
    if (!getOwnString(resolvedNameToUuid, norm)) {
      setOwnString(resolvedNameToUuid, norm, row.uuid);
      d1Statements.push(
        createEpisodeEntityStatement(
          deps.db,
          input.tenantId,
          input.groupId,
          input.episodeUuid,
          row.uuid,
          input.nowIso,
        ),
      );
      if (row.text_sha256 === "") {
        pendingExistingRows.push({ uuid: row.uuid, name: row.name, summary: row.summary });
      }
    }
  }

  if (pendingExistingRows.length > 0) {
    const pendingVectors = await deps.embedding.embed(
      pendingExistingRows.map((item) => `${item.name}\n${item.summary}`),
    );
    embeddingsComputed += pendingExistingRows.length;
    for (let i = 0; i < pendingExistingRows.length; i++) {
      const item = pendingExistingRows[i];
      const vector = pendingVectors[i];
      if (!item || !vector) {
        continue;
      }
      vectorsToUpsert.push({
        kind: "e",
        uuid: item.uuid,
        values: vector,
      });
      pendingHashStamps.push({
        uuid: item.uuid,
        textSha256: await computeEntityTextSha256(item.name, item.summary),
      });
    }
  }

  const stillMissing: Array<{ norm: string; name: string }> = [];
  for (const [norm, name] of missingByNorm.entries()) {
    if (!getOwnString(resolvedNameToUuid, norm)) {
      stillMissing.push({ norm, name });
    }
  }

  if (stillMissing.length > 0) {
    const embedTexts = stillMissing.map((item) => `${item.name}\n`);
    const vectors = await deps.embedding.embed(embedTexts);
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
      setOwnString(resolvedNameToUuid, item.norm, newUuid);
      createdCount += 1;

      d1Statements.push(
        createEntityUpsertStatement(deps.db, {
          tenantId: input.tenantId,
          uuid: newUuid,
          groupId: input.groupId,
          name: item.name,
          normalizedName: item.norm,
          labelsJson: defaultLabelsJson,
          summary: "",
          textSha256: "",
          attributesJson: null,
          nowIso: input.nowIso,
        }),
      );

      d1Statements.push(
        createEpisodeEntityStatement(
          deps.db,
          input.tenantId,
          input.groupId,
          input.episodeUuid,
          newUuid,
          input.nowIso,
        ),
      );

      vectorsToUpsert.push({
        kind: "e",
        uuid: newUuid,
        values: vector,
      });
      pendingHashStamps.push({
        uuid: newUuid,
        textSha256,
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
          "Concurrent cross-group conflict detected while creating fallback entities",
        );
      }
      throw err;
    }
  }
  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }
  if (pendingHashStamps.length > 0) {
    await deps.db.batch(
      pendingHashStamps.map((stamp) =>
        deps.db
          .prepare(
            "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
          )
          .bind(stamp.textSha256, input.tenantId, input.groupId, stamp.uuid),
      ),
    );
  }

  return { createdCount, embeddingsComputed };
}
