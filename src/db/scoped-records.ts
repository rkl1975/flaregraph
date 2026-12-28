import { type AuthContext, AuthError } from "../auth/types";
import { resolveTargetTenantId } from "./tenants";
import type { EdgeRecord, EpisodeRecord } from "./types";

interface ScopedRecordLookup {
  tenantId: string;
  /** JSON array of allowed group IDs, or null when the caller may read every group. */
  allowedGroupsJson: string | null;
}

/**
 * Resolves the tenant and an allowed-group predicate so lookups never distinguish a missing
 * UUID from a UUID that exists in a group the caller cannot access (both return null).
 */
async function resolveScopedRecordLookup(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<ScopedRecordLookup> {
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new AuthError(400, "invalid_input", "uuid must be a non-empty string");
  }
  if (
    auth.kind !== "bootstrap" &&
    auth.allowedGroupIds !== null &&
    auth.allowedGroupIds.length === 0
  ) {
    throw new AuthError(403, "group_forbidden", "API key denies all groups");
  }

  const tenantId = await resolveTargetTenantId(db, auth, requestedTenantId);
  const allowedGroupsJson =
    auth.kind === "bootstrap" || auth.allowedGroupIds === null
      ? null
      : JSON.stringify(auth.allowedGroupIds);
  return { tenantId, allowedGroupsJson };
}

export async function getEpisodeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EpisodeRecord | null> {
  const scope = await resolveScopedRecordLookup(db, auth, uuid, requestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id, content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at FROM episodes WHERE tenant_id = ? AND uuid = ? AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?))) LIMIT 1",
    )
    .bind(scope.tenantId, uuid, scope.allowedGroupsJson, scope.allowedGroupsJson)
    .first<EpisodeRecord>();

  return row ?? null;
}

export async function getEdgeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EdgeRecord | null> {
  const scope = await resolveScopedRecordLookup(db, auth, uuid, requestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes FROM edges WHERE tenant_id = ? AND uuid = ? AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?))) LIMIT 1",
    )
    .bind(scope.tenantId, uuid, scope.allowedGroupsJson, scope.allowedGroupsJson)
    .first<EdgeRecord>();

  return row ?? null;
}
