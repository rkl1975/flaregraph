import type { AuthContext } from "../auth/types";
import type { EdgeRecord, EntityRecord } from "../db/types";
import {
  clampBoundedInt,
  normalizeIsoTimestampForComparison,
  resolveSearchScope,
  validateAndDeduplicateEdgeTypes,
} from "./common";

export const DEFAULT_FTS_MAX_TOKENS = 16;
export const MAX_FTS_TOKEN_LENGTH = 64;
export const DEFAULT_FTS_LIMIT = 30;
export const MAX_FTS_LIMIT = 100;

const FTS5_OPERATOR_KEYWORDS = new Set(["AND", "OR", "NOT", "NEAR"]);
const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

export interface EntityFtsHit extends EntityRecord {
  bm25_score: number;
}

export interface EdgeFtsHit extends EdgeRecord {
  bm25_score: number;
}

export interface SearchEntitiesFtsParams {
  query: string;
  groupIds?: string[];
  limit?: number;
  tenantId?: string;
}

export interface SearchEdgesFtsParams {
  query: string;
  groupIds?: string[];
  edgeTypes?: string[];
  onlyActive?: boolean;
  validAt?: string;
  invalidAt?: string;
  limit?: number;
  tenantId?: string;
}

/**
 * Sanitizes an untrusted user query string into a safe FTS5 MATCH expression:
 * - Splits into Unicode alphanumeric subword tokens (matching FTS5 unicode61 splitting on `_`)
 * - Drops standalone FTS5 operator keywords (AND, OR, NOT, NEAR)
 * - Caps individual token length at <= 64 chars
 * - Deduplicates while preserving token order and caps at <= 16 tokens
 * - Quotes each token safely and joins with ` OR `
 * Returns "" if no valid tokens remain.
 */
export function sanitizeFtsQuery(raw: string, maxTokens = DEFAULT_FTS_MAX_TOKENS): string {
  if (typeof raw !== "string") {
    return "";
  }
  const effectiveMax = clampBoundedInt(
    maxTokens,
    DEFAULT_FTS_MAX_TOKENS,
    DEFAULT_FTS_MAX_TOKENS,
    0,
  );
  if (effectiveMax === 0) {
    return "";
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const seen = new Set<string>();
  const tokens: string[] = [];

  for (const match of trimmed.matchAll(TOKEN_PATTERN)) {
    const rawToken = match[0];
    if (!rawToken) {
      continue;
    }
    const token =
      rawToken.length > MAX_FTS_TOKEN_LENGTH ? rawToken.slice(0, MAX_FTS_TOKEN_LENGTH) : rawToken;
    if (FTS5_OPERATOR_KEYWORDS.has(token)) {
      continue;
    }
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    tokens.push(`"${token.replaceAll('"', '""')}"`);
    if (tokens.length >= effectiveMax) {
      break;
    }
  }

  return tokens.join(" OR ");
}

export async function searchEntitiesFts(
  db: D1Database,
  auth: AuthContext,
  params: SearchEntitiesFtsParams,
): Promise<EntityFtsHit[]> {
  const { tenantId, allowedGroups } = await resolveSearchScope(
    db,
    auth,
    params.groupIds,
    params.tenantId,
  );

  const ftsQuery = sanitizeFtsQuery(params.query);
  if (ftsQuery.length === 0) {
    return [];
  }

  const limit = clampBoundedInt(params.limit, DEFAULT_FTS_LIMIT, MAX_FTS_LIMIT);
  const conditions = ["entities_fts MATCH ?", "e.tenant_id = ?"];
  const bindings: unknown[] = [ftsQuery, tenantId];

  if (allowedGroups !== null) {
    conditions.push("e.group_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(allowedGroups));
  }

  bindings.push(limit);

  const sql = `
    SELECT
      e.tenant_id,
      e.uuid,
      e.group_id,
      e.name,
      e.normalized_name,
      e.labels,
      e.summary,
      e.text_sha256,
      e.attributes,
      e.created_at,
      e.updated_at,
      bm25(entities_fts) AS bm25_score
    FROM entities_fts
    JOIN entities e ON e.rowid = entities_fts.rowid
    WHERE ${conditions.join(" AND ")}
    ORDER BY bm25(entities_fts) ASC, e.uuid ASC
    LIMIT ?
  `;

  const result = await db
    .prepare(sql)
    .bind(...bindings)
    .all<EntityFtsHit>();
  return result.results;
}

export async function searchEdgesFts(
  db: D1Database,
  auth: AuthContext,
  params: SearchEdgesFtsParams,
): Promise<EdgeFtsHit[]> {
  const { tenantId, allowedGroups } = await resolveSearchScope(
    db,
    auth,
    params.groupIds,
    params.tenantId,
  );

  const normalizedEdgeTypes = validateAndDeduplicateEdgeTypes(params.edgeTypes);

  const ftsQuery = sanitizeFtsQuery(params.query);
  if (ftsQuery.length === 0) {
    return [];
  }

  const limit = clampBoundedInt(params.limit, DEFAULT_FTS_LIMIT, MAX_FTS_LIMIT);
  const conditions = ["edges_fts MATCH ?", "ed.tenant_id = ?"];
  const bindings: unknown[] = [ftsQuery, tenantId];

  if (allowedGroups !== null) {
    conditions.push("ed.group_id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(allowedGroups));
  }

  if (normalizedEdgeTypes && normalizedEdgeTypes.length > 0) {
    conditions.push("ed.name IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(normalizedEdgeTypes));
  }

  if (params.onlyActive === true) {
    conditions.push("ed.invalid_at IS NULL");
  }

  if (params.validAt !== undefined && params.validAt.length > 0) {
    conditions.push("ed.valid_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', ed.valid_at) >= ?");
    bindings.push(normalizeIsoTimestampForComparison(params.validAt));
  }

  if (params.invalidAt !== undefined && params.invalidAt.length > 0) {
    conditions.push(
      "ed.invalid_at IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ', ed.invalid_at) <= ?",
    );
    bindings.push(normalizeIsoTimestampForComparison(params.invalidAt));
  }

  bindings.push(limit);

  const sql = `
    SELECT
      ed.tenant_id,
      ed.uuid,
      ed.group_id,
      ed.source_node_uuid,
      ed.target_node_uuid,
      ed.name,
      ed.fact,
      ed.text_sha256,
      ed.episodes,
      ed.created_at,
      ed.valid_at,
      ed.invalid_at,
      ed.expired_at,
      ed.attributes,
      bm25(edges_fts) AS bm25_score
    FROM edges_fts
    JOIN edges ed ON ed.rowid = edges_fts.rowid
    WHERE ${conditions.join(" AND ")}
    ORDER BY bm25(edges_fts) ASC, ed.uuid ASC
    LIMIT ?
  `;

  const result = await db
    .prepare(sql)
    .bind(...bindings)
    .all<EdgeFtsHit>();
  return result.results;
}
