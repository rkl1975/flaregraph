import { type AuthContext, AuthError } from "../auth/types";
import type { EdgeRecord, EntityRecord } from "../db/types";
import type { ResolvedEntityDraft } from "./triplet-validation";

function readableGroupsJson(auth: AuthContext): string | null {
  return auth.kind === "bootstrap" || auth.allowedGroupIds === null
    ? null
    : JSON.stringify(auth.allowedGroupIds);
}

const entityUpsertSql = `
  INSERT INTO entities (
    tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(tenant_id, uuid) DO UPDATE SET
    group_id = CASE WHEN entities.group_id = excluded.group_id THEN entities.group_id ELSE NULL END,
    name = excluded.name,
    normalized_name = excluded.normalized_name,
    labels = excluded.labels,
    summary = excluded.summary,
    text_sha256 = excluded.text_sha256,
    attributes = excluded.attributes,
    updated_at = excluded.updated_at
`;

export async function lookupEntityInD1(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
  uuid: string | undefined,
  normalizedName: string,
): Promise<EntityRecord | null> {
  if (uuid !== undefined) {
    const allowedGroups = readableGroupsJson(auth);
    const row = await db
      .prepare(
        `SELECT tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
         FROM entities
         WHERE tenant_id = ? AND uuid = ?
           AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?)))
         LIMIT 1`,
      )
      .bind(tenantId, uuid, allowedGroups, allowedGroups)
      .first<EntityRecord>();

    if (!row) {
      return null;
    }

    if (row.group_id !== groupId) {
      throw new AuthError(
        400,
        "invalid_input",
        `Entity '${uuid}' belongs to group '${row.group_id}', not '${groupId}'`,
      );
    }
    return row;
  }

  const row = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
       FROM entities
       WHERE tenant_id = ? AND group_id = ? AND normalized_name = ?
       ORDER BY created_at ASC, uuid ASC
       LIMIT 1`,
    )
    .bind(tenantId, groupId, normalizedName)
    .first<EntityRecord>();

  return row ?? null;
}

export async function readEdgeByUuidInD1(
  db: D1Database,
  tenantId: string,
  uuid: string,
): Promise<EdgeRecord | null> {
  const row = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
       FROM edges
       WHERE tenant_id = ? AND uuid = ?
       LIMIT 1`,
    )
    .bind(tenantId, uuid)
    .first<EdgeRecord>();

  return row ?? null;
}

export async function lookupEdgeInD1(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
  uuid: string,
): Promise<EdgeRecord | null> {
  const allowedGroups = readableGroupsJson(auth);
  const row = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
       FROM edges
       WHERE tenant_id = ? AND uuid = ?
         AND (? IS NULL OR group_id IN (SELECT value FROM json_each(?)))
       LIMIT 1`,
    )
    .bind(tenantId, uuid, allowedGroups, allowedGroups)
    .first<EdgeRecord>();

  if (!row) {
    return null;
  }

  if (row.group_id !== groupId) {
    throw new AuthError(
      400,
      "invalid_input",
      `Edge '${uuid}' belongs to group '${row.group_id}', not '${groupId}'`,
    );
  }
  return row;
}

export function createTripletEntityUpsertStatement(
  db: D1Database,
  tenantId: string,
  groupId: string,
  draft: ResolvedEntityDraft,
): D1PreparedStatement {
  return db
    .prepare(entityUpsertSql)
    .bind(
      tenantId,
      draft.uuid,
      groupId,
      draft.name,
      draft.normalizedName,
      draft.labelsJson,
      draft.summary,
      draft.textSha256,
      draft.attributesJson,
      draft.createdAt,
      draft.updatedAt,
    );
}

export function createTripletEdgeInsertStatement(
  db: D1Database,
  edge: {
    tenantId: string;
    uuid: string;
    groupId: string;
    sourceNodeUuid: string;
    targetNodeUuid: string;
    name: string;
    fact: string;
    textSha256: string;
    episodesJson: string;
    createdAt: string;
    validAt: string | null;
    invalidAt: string | null;
    expiredAt: string | null;
    attributesJson: string | null;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        group_id = CASE WHEN edges.group_id = excluded.group_id THEN edges.group_id ELSE NULL END
      WHERE edges.group_id != excluded.group_id`,
    )
    .bind(
      edge.tenantId,
      edge.uuid,
      edge.groupId,
      edge.sourceNodeUuid,
      edge.targetNodeUuid,
      edge.name,
      edge.fact,
      edge.textSha256,
      edge.episodesJson,
      edge.createdAt,
      edge.validAt,
      edge.invalidAt,
      edge.expiredAt,
      edge.attributesJson,
    );
}
