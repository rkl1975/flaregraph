export function entityHashStamp(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uuid: string,
  textSha256: string,
): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
    )
    .bind(textSha256, tenantId, groupId, uuid);
}

export function edgeHashStamp(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uuid: string,
  textSha256: string,
): D1PreparedStatement {
  return db
    .prepare("UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?")
    .bind(textSha256, tenantId, groupId, uuid);
}
