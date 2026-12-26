import { D1_MAX_IN_PARAMS, sqlPlaceholders } from "../db/batch";
import type { EdgeRecord } from "../db/types";
import { chunkArray } from "../lib/collections";

// Single IN clause plus up to 2 extra bindings (tenant_id, group_id) stays below D1's 100-parameter limit.
const D1_IN_CLAUSE_CHUNK_SIZE = D1_MAX_IN_PARAMS;
export const MAX_ACTIVE_PAIR_EDGES_FETCH = 200;

export interface ExistingSelfEdgeRow {
  uuid: string;
  text_sha256: string;
}

export async function fetchActiveEdgesForEntitySet(
  db: D1Database,
  tenantId: string,
  groupId: string,
  entityUuids: readonly string[],
): Promise<EdgeRecord[]> {
  if (entityUuids.length === 0) {
    return [];
  }

  const uniqueUuidsJson = JSON.stringify(Array.from(new Set(entityUuids)));
  const res = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
              name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
         FROM edges
        WHERE tenant_id = ?
          AND group_id = ?
          AND invalid_at IS NULL
          AND source_node_uuid IN (SELECT value FROM json_each(?))
          AND target_node_uuid IN (SELECT value FROM json_each(?))
        ORDER BY COALESCE(valid_at, created_at) DESC, created_at DESC, uuid ASC
        LIMIT ?`,
    )
    .bind(tenantId, groupId, uniqueUuidsJson, uniqueUuidsJson, MAX_ACTIVE_PAIR_EDGES_FETCH)
    .all<EdgeRecord>();

  return res.results ?? [];
}

export async function fetchActiveEdgesByUuids(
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
    const placeholders = sqlPlaceholders(chunk.length);
    const sql = `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
              name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
         FROM edges
        WHERE tenant_id = ?
          AND group_id = ?
          AND invalid_at IS NULL
          AND uuid IN (${placeholders})`;
    const res = await db
      .prepare(sql)
      .bind(tenantId, groupId, ...chunk)
      .all<EdgeRecord>();

    for (const row of res.results ?? []) {
      result.set(row.uuid, row);
    }
  }

  return result;
}

export async function fetchExistingSelfEdges(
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
    const placeholders = sqlPlaceholders(chunk.length);
    const sql = `SELECT uuid, text_sha256
         FROM edges
        WHERE tenant_id = ?
          AND uuid IN (${placeholders})`;
    const res = await db
      .prepare(sql)
      .bind(tenantId, ...chunk)
      .all<ExistingSelfEdgeRow>();

    for (const row of res.results ?? []) {
      result.set(row.uuid, row);
    }
  }

  return result;
}

export function createInvalidateEdgeStatement(
  db: D1Database,
  tenantId: string,
  groupId: string,
  edgeUuid: string,
  invalidAt: string,
  expiredAt: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE edges
          SET invalid_at = ?,
              expired_at = ?
        WHERE tenant_id = ?
          AND group_id = ?
          AND uuid = ?
          AND invalid_at IS NULL`,
    )
    .bind(invalidAt, expiredAt, tenantId, groupId, edgeUuid);
}

export function createEdgeUpsertStatement(db: D1Database, edge: EdgeRecord): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        group_id = CASE
          WHEN edges.group_id = excluded.group_id THEN edges.group_id
          ELSE NULL
        END,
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
      edge.tenant_id,
      edge.uuid,
      edge.group_id,
      edge.source_node_uuid,
      edge.target_node_uuid,
      edge.name,
      edge.fact,
      edge.text_sha256,
      edge.episodes,
      edge.created_at,
      edge.valid_at,
      edge.invalid_at,
      edge.expired_at,
      edge.attributes,
    );
}
