import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { runD1Batches } from "../db/batch";
import { getTenantById } from "../db/tenants";
import { computeEdgeTextSha256, computeEntityTextSha256, normalizeEntityName } from "../graph/text";
import { chunkArray } from "../lib/collections";
import { sha256Hex } from "../lib/crypto";
import { ImportRecordsSchema } from "../schemas/admin";
import type { VectorUpsertRecord } from "../vector/client";
import { parseInput, ServiceError } from "./errors";
import { resolveAiForTenant, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

export interface ImportRecordsResult {
  tenant_id: string;
  imported: {
    episodes: number;
    entities: number;
    episode_entities: number;
    edges: number;
  };
  embedded_count: number;
  vector_count: number;
}

const D1_IMPORT_IN_CHUNK_SIZE = 40;

async function fetchExistingGroupsByUuid(
  db: D1Database,
  table: "episodes" | "entities" | "edges",
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, group_id FROM ${table} WHERE tenant_id = ? AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, ...chunk)
      .all<{ uuid: string; group_id: string }>();
    for (const row of res.results ?? []) {
      existing.set(row.uuid, row.group_id);
    }
  }
  return existing;
}

async function fetchExistingHashes(
  db: D1Database,
  table: "entities" | "edges",
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, text_sha256 FROM ${table} WHERE tenant_id = ? AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, ...chunk)
      .all<{ uuid: string; text_sha256: string }>();
    for (const row of res.results ?? []) {
      existing.set(row.uuid, row.text_sha256);
    }
  }
  return existing;
}

export async function importRecordsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<ImportRecordsResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ImportRecordsSchema, input);
  resolveReadableGroupIds(auth);

  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  for (const ep of parsed.episodes) {
    assertGroupAllowed(auth, ep.group_id);
  }
  for (const entity of parsed.entities) {
    assertGroupAllowed(auth, entity.group_id);
  }
  for (const ee of parsed.episode_entities) {
    assertGroupAllowed(auth, ee.group_id);
  }
  for (const edge of parsed.edges) {
    assertGroupAllowed(auth, edge.group_id);
  }

  const totalCount =
    parsed.episodes.length +
    parsed.entities.length +
    parsed.episode_entities.length +
    parsed.edges.length;

  if (totalCount === 0) {
    return {
      tenant_id: targetTenantId,
      imported: {
        episodes: 0,
        entities: 0,
        episode_entities: 0,
        edges: 0,
      },
      embedded_count: 0,
      vector_count: 0,
    };
  }

  const incomingEpisodeGroups = new Map<string, string>();
  for (const ep of parsed.episodes) {
    const prior = incomingEpisodeGroups.get(ep.uuid);
    if (prior !== undefined && prior !== ep.group_id) {
      throw new ServiceError(
        409,
        "group_conflict",
        `Conflicting group_id values for episode '${ep.uuid}' in import batch`,
      );
    }
    incomingEpisodeGroups.set(ep.uuid, ep.group_id);
  }

  const incomingEntityGroups = new Map<string, string>();
  for (const entity of parsed.entities) {
    const prior = incomingEntityGroups.get(entity.uuid);
    if (prior !== undefined && prior !== entity.group_id) {
      throw new ServiceError(
        409,
        "group_conflict",
        `Conflicting group_id values for entity '${entity.uuid}' in import batch`,
      );
    }
    incomingEntityGroups.set(entity.uuid, entity.group_id);
  }

  const neededEpisodeUuids = new Set<string>(parsed.episodes.map((ep) => ep.uuid));
  for (const ee of parsed.episode_entities) {
    neededEpisodeUuids.add(ee.episode_uuid);
  }

  const neededEntityUuids = new Set<string>(parsed.entities.map((e) => e.uuid));
  for (const ee of parsed.episode_entities) {
    neededEntityUuids.add(ee.entity_uuid);
  }
  for (const edge of parsed.edges) {
    neededEntityUuids.add(edge.source_node_uuid);
    neededEntityUuids.add(edge.target_node_uuid);
  }

  const [existingEpisodeGroups, existingEntityGroups, existingEdgeGroups] = await Promise.all([
    fetchExistingGroupsByUuid(deps.db, "episodes", targetTenantId, Array.from(neededEpisodeUuids)),
    fetchExistingGroupsByUuid(deps.db, "entities", targetTenantId, Array.from(neededEntityUuids)),
    fetchExistingGroupsByUuid(
      deps.db,
      "edges",
      targetTenantId,
      parsed.edges.map((e) => e.uuid),
    ),
  ]);

  for (const ep of parsed.episodes) {
    const existingGroup = existingEpisodeGroups.get(ep.uuid);
    if (existingGroup !== undefined && existingGroup !== ep.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing episode '${ep.uuid}' across groups`,
      );
    }
  }

  for (const entity of parsed.entities) {
    const existingGroup = existingEntityGroups.get(entity.uuid);
    if (existingGroup !== undefined && existingGroup !== entity.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing entity '${entity.uuid}' across groups`,
      );
    }
  }

  for (const edge of parsed.edges) {
    const existingGroup = existingEdgeGroups.get(edge.uuid);
    if (existingGroup !== undefined && existingGroup !== edge.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing edge '${edge.uuid}' across groups`,
      );
    }
  }

  const resolvedEpisodeGroups = new Map<string, string>(existingEpisodeGroups);
  for (const [uuid, groupId] of incomingEpisodeGroups.entries()) {
    resolvedEpisodeGroups.set(uuid, groupId);
  }

  const resolvedEntityGroups = new Map<string, string>(existingEntityGroups);
  for (const [uuid, groupId] of incomingEntityGroups.entries()) {
    resolvedEntityGroups.set(uuid, groupId);
  }

  for (const ee of parsed.episode_entities) {
    const epGroup = resolvedEpisodeGroups.get(ee.episode_uuid);
    const entGroup = resolvedEntityGroups.get(ee.entity_uuid);
    if (!epGroup || !entGroup) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Referenced episode or entity does not exist",
      );
    }
    assertGroupAllowed(auth, epGroup);
    assertGroupAllowed(auth, entGroup);
    if (epGroup !== ee.group_id || entGroup !== ee.group_id) {
      throw new ServiceError(
        403,
        "group_forbidden",
        "Cannot link episode_entities across different groups",
      );
    }
  }

  for (const edge of parsed.edges) {
    const srcGroup = resolvedEntityGroups.get(edge.source_node_uuid);
    const tgtGroup = resolvedEntityGroups.get(edge.target_node_uuid);
    if (!srcGroup || !tgtGroup) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Referenced source or target entity does not exist",
      );
    }
    assertGroupAllowed(auth, srcGroup);
    assertGroupAllowed(auth, tgtGroup);
    if (srcGroup !== edge.group_id || tgtGroup !== edge.group_id) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Edge endpoints must belong to the same group as the edge",
      );
    }
  }

  const nowIso = new Date(deps.nowMs?.() ?? Date.now()).toISOString();

  const [existingEntityHashes, existingEdgeHashes] = await Promise.all([
    fetchExistingHashes(
      deps.db,
      "entities",
      targetTenantId,
      parsed.entities.map((e) => e.uuid),
    ),
    fetchExistingHashes(
      deps.db,
      "edges",
      targetTenantId,
      parsed.edges.map((e) => e.uuid),
    ),
  ]);

  const preparedEpisodes = await Promise.all(
    parsed.episodes.map(async (ep) => ({
      ...ep,
      content_sha256: ep.content_sha256 ?? (await sha256Hex(ep.content)),
      created_at: ep.created_at ?? nowIso,
    })),
  );

  const embedItems: Array<{
    kind: "e" | "f";
    uuid: string;
    groupId: string;
    text: string;
  }> = [];

  const preparedEntities = await Promise.all(
    parsed.entities.map(async (entity) => {
      const textSha256 =
        entity.text_sha256 ?? (await computeEntityTextSha256(entity.name, entity.summary));
      const existingSha = existingEntityHashes.get(entity.uuid);
      if (existingSha !== textSha256) {
        embedItems.push({
          kind: "e",
          uuid: entity.uuid,
          groupId: entity.group_id,
          text: `${entity.name}\n${entity.summary}`,
        });
      }
      return {
        ...entity,
        normalized_name: entity.normalized_name ?? normalizeEntityName(entity.name),
        labels_json: JSON.stringify(entity.labels),
        text_sha256: textSha256,
        attributes_json: entity.attributes ? JSON.stringify(entity.attributes) : null,
        created_at: entity.created_at ?? nowIso,
        updated_at: entity.updated_at ?? nowIso,
      };
    }),
  );

  const preparedEdges = await Promise.all(
    parsed.edges.map(async (edge) => {
      const textSha256 = edge.text_sha256 ?? (await computeEdgeTextSha256(edge.name, edge.fact));
      const existingSha = existingEdgeHashes.get(edge.uuid);
      if (existingSha !== textSha256) {
        embedItems.push({
          kind: "f",
          uuid: edge.uuid,
          groupId: edge.group_id,
          text: `${edge.name}\n${edge.fact}`,
        });
      }
      return {
        ...edge,
        text_sha256: textSha256,
        episodes_json: JSON.stringify(edge.episodes),
        attributes_json: edge.attributes ? JSON.stringify(edge.attributes) : null,
        created_at: edge.created_at ?? nowIso,
      };
    }),
  );

  // Batch-embed changed entities/edges at 768-dim before mutating D1/Vectorize
  const vectorsByGroup = new Map<string, VectorUpsertRecord[]>();
  if (embedItems.length > 0) {
    const tenantAi = resolveAiForTenant(deps, tenant);
    const vectors = await tenantAi.embedding.embed(embedItems.map((item) => item.text));
    if (vectors.length !== embedItems.length) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vectors for ${embedItems.length} import records`,
      );
    }
    for (let i = 0; i < embedItems.length; i++) {
      const item = embedItems[i];
      const values = vectors[i];
      if (!item || !values) {
        continue;
      }
      const groupList = vectorsByGroup.get(item.groupId) ?? [];
      groupList.push({
        kind: item.kind,
        uuid: item.uuid,
        values,
      });
      vectorsByGroup.set(item.groupId, groupList);
    }
  }

  // Strict FK order: episodes -> entities -> episode_entities -> edges
  const statements: D1PreparedStatement[] = [];

  for (const ep of preparedEpisodes) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, source_description,
            content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            name = excluded.name,
            source = excluded.source,
            source_description = excluded.source_description,
            content = excluded.content,
            content_sha256 = excluded.content_sha256,
            reference_time = excluded.reference_time,
            saga = excluded.saga,
            saga_previous_episode_uuid = excluded.saga_previous_episode_uuid`,
        )
        .bind(
          targetTenantId,
          ep.uuid,
          ep.group_id,
          ep.name,
          ep.source,
          ep.source_description ?? null,
          ep.content,
          ep.content_sha256,
          ep.reference_time,
          ep.saga ?? null,
          ep.saga_previous_episode_uuid ?? null,
          ep.created_at,
        ),
    );
  }

  for (const entity of preparedEntities) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO entities (
            tenant_id, uuid, group_id, name, normalized_name, labels,
            summary, text_sha256, attributes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            labels = excluded.labels,
            summary = excluded.summary,
            text_sha256 = excluded.text_sha256,
            attributes = excluded.attributes,
            updated_at = excluded.updated_at`,
        )
        .bind(
          targetTenantId,
          entity.uuid,
          entity.group_id,
          entity.name,
          entity.normalized_name,
          entity.labels_json,
          entity.summary,
          entity.text_sha256,
          entity.attributes_json,
          entity.created_at,
          entity.updated_at,
        ),
    );
  }

  for (const ee of parsed.episode_entities) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO episode_entities (
            tenant_id, group_id, episode_uuid, entity_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO UPDATE SET
            group_id = excluded.group_id`,
        )
        .bind(
          targetTenantId,
          ee.group_id,
          ee.episode_uuid,
          ee.entity_uuid,
          ee.created_at ?? nowIso,
        ),
    );
  }

  for (const edge of preparedEdges) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
            name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            source_node_uuid = excluded.source_node_uuid,
            target_node_uuid = excluded.target_node_uuid,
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
          targetTenantId,
          edge.uuid,
          edge.group_id,
          edge.source_node_uuid,
          edge.target_node_uuid,
          edge.name,
          edge.fact,
          edge.text_sha256,
          edge.episodes_json,
          edge.created_at,
          edge.valid_at ?? null,
          edge.invalid_at ?? null,
          edge.expired_at ?? null,
          edge.attributes_json,
        ),
    );
  }

  let upsertedVectorCount = 0;
  for (const [groupId, records] of vectorsByGroup.entries()) {
    const res = await deps.vectorize.upsertRecords(targetTenantId, groupId, records);
    upsertedVectorCount += res.count;
  }

  await runD1Batches(deps.db, statements);

  return {
    tenant_id: targetTenantId,
    imported: {
      episodes: preparedEpisodes.length,
      entities: preparedEntities.length,
      episode_entities: parsed.episode_entities.length,
      edges: preparedEdges.length,
    },
    embedded_count: embedItems.length,
    vector_count: upsertedVectorCount,
  };
}
