import { assertGroupAllowed } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { resolveTargetTenantId } from "./tenants";
import type { EdgeRecord, EpisodeRecord } from "./types";

export function assertRecordGroupAccess(auth: AuthContext, rowGroupId: string): void {
  assertGroupAllowed(auth, rowGroupId);
}

async function resolveScopedRecordTenantId(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<string> {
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

  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  return resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
}

export async function getEpisodeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EpisodeRecord | null> {
  const tenantId = await resolveScopedRecordTenantId(db, auth, uuid, requestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id, content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
    )
    .bind(tenantId, uuid)
    .first<EpisodeRecord>();

  if (!row) {
    return null;
  }

  assertRecordGroupAccess(auth, row.group_id);
  return row;
}

export async function getEdgeWithGroupCheck(
  db: D1Database,
  auth: AuthContext,
  uuid: string,
  requestedTenantId?: string,
): Promise<EdgeRecord | null> {
  const tenantId = await resolveScopedRecordTenantId(db, auth, uuid, requestedTenantId);

  const row = await db
    .prepare(
      "SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes FROM edges WHERE tenant_id = ? AND uuid = ? LIMIT 1",
    )
    .bind(tenantId, uuid)
    .first<EdgeRecord>();

  if (!row) {
    return null;
  }

  assertRecordGroupAccess(auth, row.group_id);
  return row;
}
