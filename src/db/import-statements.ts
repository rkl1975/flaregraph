import { chunkArray } from "../lib/collections";
import { D1_MAX_IN_PARAMS, sqlPlaceholders } from "./batch";

/**
 * Trust-boundary contract:
 * These D1 lookup and upsert statement builders assume callers have already enforced
 * `requireScope(auth, "admin")`, `resolveTargetTenantId`, and `assertGroupAllowed`
 * for the target tenant and every record's `group_id` (including referenced records).
 * Table selection is restricted to closed TypeScript string literal unions.
 */

// Single IN clause plus 1 extra binding (tenant_id) stays below D1's 100-parameter limit.
const D1_IMPORT_IN_CHUNK_SIZE = D1_MAX_IN_PARAMS;

export type ImportGroupLookupTable = "episodes" | "entities" | "edges";
export type ImportHashLookupTable = "entities" | "edges";

export interface PreparedImportEpisode {
  uuid: string;
  group_id: string;
  name: string;
  source: string;
  source_description?: string | null;
  content: string;
  content_sha256: string;
  reference_time: string;
  saga?: string | null;
  saga_previous_episode_uuid?: string | null;
  created_at: string;
}

export interface PreparedImportEntity {
  uuid: string;
  group_id: string;
  name: string;
  normalized_name: string;
  labels_json: string;
  summary: string;
  text_sha256: string;
  attributes_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface PreparedImportEpisodeEntity {
  group_id: string;
  episode_uuid: string;
  entity_uuid: string;
  created_at?: string | null;
}

export interface PreparedImportEdge {
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  text_sha256: string;
  episodes_json: string;
  created_at: string;
  valid_at?: string | null;
  invalid_at?: string | null;
  expired_at?: string | null;
  attributes_json: string | null;
}

export interface PreparedImportRecords {
  episodes: readonly PreparedImportEpisode[];
  entities: readonly PreparedImportEntity[];
  episode_entities: readonly PreparedImportEpisodeEntity[];
  edges: readonly PreparedImportEdge[];
}

export async function fetchExistingGroupsByUuid(
  db: D1Database,
  table: ImportGroupLookupTable,
  tenantId: string,
  uuids: readonly string[],
  allowedGroupsJson: string | null = null,
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = sqlPlaceholders(chunk.length);
    const res = await db
      .prepare(
        `SELECT uuid, group_id FROM ${table}
          WHERE tenant_id = ? AND uuid IN (${placeholders})
            AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?)))`,
      )
      .bind(tenantId, ...chunk, allowedGroupsJson, allowedGroupsJson)
      .all<{ uuid: string; group_id: string }>();
    for (const row of res.results ?? []) {
      existing.set(row.uuid, row.group_id);
    }
  }
  return existing;
}

export async function fetchExistingHashes(
  db: D1Database,
  table: ImportHashLookupTable,
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = sqlPlaceholders(chunk.length);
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

/**
 * Builds D1 upsert statements in strict FK order:
 * episodes -> entities -> episode_entities -> edges.
 */
export function buildImportUpsertStatements(
  db: D1Database,
  tenantId: string,
  nowIso: string,
  prepared: PreparedImportRecords,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];

  for (const ep of prepared.episodes) {
    statements.push(
      db
        .prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, source_description,
            content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = CASE WHEN episodes.group_id = excluded.group_id THEN episodes.group_id ELSE NULL END,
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
          tenantId,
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

  for (const entity of prepared.entities) {
    statements.push(
      db
        .prepare(
          `INSERT INTO entities (
            tenant_id, uuid, group_id, name, normalized_name, labels,
            summary, text_sha256, attributes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = CASE WHEN entities.group_id = excluded.group_id THEN entities.group_id ELSE NULL END,
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            labels = excluded.labels,
            summary = excluded.summary,
            text_sha256 = excluded.text_sha256,
            attributes = excluded.attributes,
            updated_at = excluded.updated_at`,
        )
        .bind(
          tenantId,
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

  for (const ee of prepared.episode_entities) {
    statements.push(
      db
        .prepare(
          `INSERT INTO episode_entities (
            tenant_id, group_id, episode_uuid, entity_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO NOTHING`,
        )
        .bind(tenantId, ee.group_id, ee.episode_uuid, ee.entity_uuid, ee.created_at ?? nowIso),
    );
  }

  for (const edge of prepared.edges) {
    statements.push(
      db
        .prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
            name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = CASE WHEN edges.group_id = excluded.group_id THEN edges.group_id ELSE NULL END,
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
          tenantId,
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

  return statements;
}
