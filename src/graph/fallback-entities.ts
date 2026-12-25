import type { EmbeddingProvider } from "../ai/embeddings";
import { AuthError } from "../auth/types";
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
    }
  }

  const stillMissing: Array<{ norm: string; name: string }> = [];
  for (const [norm, name] of missingByNorm.entries()) {
    if (!getOwnString(resolvedNameToUuid, norm)) {
      stillMissing.push({ norm, name });
    }
  }

  let createdCount = 0;
  let embeddingsComputed = 0;
  const vectorsToUpsert: VectorUpsertRecord[] = [];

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
          textSha256,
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
    }
  }

  if (vectorsToUpsert.length > 0) {
    await deps.vectorize.upsertRecords(input.tenantId, input.groupId, vectorsToUpsert);
  }
  if (d1Statements.length > 0) {
    await deps.db.batch(d1Statements);
  }

  return { createdCount, embeddingsComputed };
}
