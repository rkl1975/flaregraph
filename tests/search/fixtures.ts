export const SEARCH_TEST_NOW_ISO = "2026-12-06T00:00:00.000Z";

export async function insertEntity(
  db: D1Database,
  input: {
    tenantId: string;
    uuid: string;
    groupId: string;
    name: string;
    summary: string;
    nowIso?: string;
  },
): Promise<void> {
  const nowIso = input.nowIso ?? SEARCH_TEST_NOW_ISO;
  await db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      input.name.trim().toLowerCase(),
      '["Entity"]',
      input.summary,
      `sha-${input.uuid}`,
      nowIso,
      nowIso,
    )
    .run();
}

export async function insertEdge(
  db: D1Database,
  input: {
    tenantId: string;
    uuid: string;
    groupId: string;
    sourceNodeUuid: string;
    targetNodeUuid: string;
    name: string;
    fact: string;
    validAt?: string | null;
    invalidAt?: string | null;
    nowIso?: string;
  },
): Promise<void> {
  const nowIso = input.nowIso ?? SEARCH_TEST_NOW_ISO;
  await db
    .prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.sourceNodeUuid,
      input.targetNodeUuid,
      input.name,
      input.fact,
      `sha-${input.uuid}`,
      '["ep-1"]',
      nowIso,
      input.validAt ?? nowIso,
      input.invalidAt ?? null,
    )
    .run();
}
