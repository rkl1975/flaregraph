import type { EdgeRecord, EntityRecord } from "../db/types";
import { normalizeIsoTimestampForComparison } from "./common";
import type { EdgeFtsHit, EntityFtsHit } from "./fts";

export interface EdgeHydrationFilters {
  edgeTypes?: string[];
  onlyActive?: boolean;
  validAt?: string;
  invalidAt?: string;
}

export function stripEdgeBm25Score(hit: EdgeFtsHit): EdgeRecord {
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

export function stripEntityBm25Score(hit: EntityFtsHit): EntityRecord {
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

export async function hydrateFilteredEdges(
  db: D1Database,
  tenantId: string,
  uuids: string[],
  allowedGroups: string[] | null,
  filters: EdgeHydrationFilters,
): Promise<Map<string, EdgeRecord>> {
  const hydrated = new Map<string, EdgeRecord>();
  if (uuids.length === 0) {
    return hydrated;
  }

  const conditions = ["tenant_id = ?", "uuid IN (SELECT value FROM json_each(?))"];
  const bindings: unknown[] = [tenantId, JSON.stringify(uuids)];

  if (allowedGroups !== null) {
    conditions.push("group_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(allowedGroups));
  }

  if (filters.edgeTypes && filters.edgeTypes.length > 0) {
    conditions.push("name IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(filters.edgeTypes));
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

  return hydrated;
}

export async function hydrateFilteredEntities(
  db: D1Database,
  tenantId: string,
  uuids: string[],
  allowedGroups: string[] | null,
): Promise<Map<string, EntityRecord>> {
  const hydrated = new Map<string, EntityRecord>();
  if (uuids.length === 0) {
    return hydrated;
  }

  const conditions = ["tenant_id = ?", "uuid IN (SELECT value FROM json_each(?))"];
  const bindings: unknown[] = [tenantId, JSON.stringify(uuids)];

  if (allowedGroups !== null) {
    conditions.push("group_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(allowedGroups));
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

  return hydrated;
}
