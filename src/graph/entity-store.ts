import { D1_MAX_IN_PARAMS, sqlPlaceholders } from "../db/batch";
import { chunkArray } from "../lib/collections";

// Single IN clause plus 2 extra bindings (tenant_id, group_id) stays below D1's 100-parameter limit.
const D1_IN_CLAUSE_CHUNK_SIZE = D1_MAX_IN_PARAMS;

export interface EntityRow {
  uuid: string;
  name: string;
  normalized_name: string;
  summary: string;
  labels: string;
  text_sha256: string;
  attributes: string | null;
}

export async function fetchEntitiesByNormalizedNames(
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
    const placeholders = sqlPlaceholders(chunk.length);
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

export async function fetchEntitiesByUuids(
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
    const placeholders = sqlPlaceholders(chunk.length);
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

export function createEntityUpsertStatement(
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
        group_id = CASE
          WHEN entities.group_id = excluded.group_id THEN entities.group_id
          ELSE NULL
        END,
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

export function createEpisodeEntityStatement(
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
