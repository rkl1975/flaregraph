import { type AuthContext, AuthError, resolveReadableGroupIds } from "../auth/keys";
import { resolveTargetTenantId } from "../db/tenants";
import type { EdgeRecord, EntityRecord } from "../db/types";

export type { EntityRecord } from "../db/types";

export const DEFAULT_FTS_MAX_TOKENS = 16;
export const DEFAULT_FTS_LIMIT = 30;
export const MAX_FTS_LIMIT = 100;

const FTS5_OPERATOR_KEYWORDS = new Set(["AND", "OR", "NOT", "NEAR"]);
const TOKEN_PATTERN = /[\p{L}\p{N}_]+/gu;
const PURE_UNDERSCORE_PATTERN = /^_+$/;

export function normalizeIsoTimestampForComparison(value: string): string {
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs)) {
    throw new AuthError(400, "invalid_input", "Temporal filter must be a valid ISO-8601 timestamp");
  }
  return new Date(parsedMs).toISOString();
}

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
 * - Splits into Unicode alphanumeric/underscore tokens (stripping :, *, ^, (), ", -, +, etc.)
 * - Drops standalone FTS5 operator keywords (AND, OR, NOT, NEAR) and pure-underscore tokens
 * - Deduplicates while preserving token order and caps at <= 16 tokens
 * - Quotes each token safely and joins with ` OR `
 * Returns "" if no valid tokens remain.
 */
export function sanitizeFtsQuery(raw: string, maxTokens = DEFAULT_FTS_MAX_TOKENS): string {
  if (typeof raw !== "string") {
    return "";
  }
  const effectiveMax = Number.isFinite(maxTokens)
    ? Math.max(0, Math.min(DEFAULT_FTS_MAX_TOKENS, Math.floor(maxTokens)))
    : DEFAULT_FTS_MAX_TOKENS;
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
    const token = match[0];
    if (!token || PURE_UNDERSCORE_PATTERN.test(token)) {
      continue;
    }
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

function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_FTS_LIMIT;
  }
  return Math.min(Math.max(1, Math.floor(limit)), MAX_FTS_LIMIT);
}

async function resolveSearchScope(
  db: D1Database,
  auth: AuthContext,
  requestedGroupIds?: string[],
  requestedTenantId?: string,
): Promise<{ tenantId: string; allowedGroups: string[] | null }> {
  const allowedGroups = resolveReadableGroupIds(auth, requestedGroupIds);
  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
  return { tenantId, allowedGroups };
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

  const limit = clampLimit(params.limit);
  const conditions = ["entities_fts MATCH ?", "e.tenant_id = ?"];
  const bindings: unknown[] = [ftsQuery, tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`e.group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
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

  if (params.edgeTypes !== undefined) {
    for (const edgeType of params.edgeTypes) {
      if (typeof edgeType !== "string" || edgeType.length === 0) {
        throw new AuthError(400, "invalid_input", "edgeTypes entries must be non-empty strings");
      }
    }
  }

  const ftsQuery = sanitizeFtsQuery(params.query);
  if (ftsQuery.length === 0) {
    return [];
  }

  const limit = clampLimit(params.limit);
  const conditions = ["edges_fts MATCH ?", "ed.tenant_id = ?"];
  const bindings: unknown[] = [ftsQuery, tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`ed.group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  if (params.edgeTypes && params.edgeTypes.length > 0) {
    const uniqueEdgeTypes = Array.from(new Set(params.edgeTypes));
    const placeholders = uniqueEdgeTypes.map(() => "?").join(", ");
    conditions.push(`ed.name IN (${placeholders})`);
    bindings.push(...uniqueEdgeTypes);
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
