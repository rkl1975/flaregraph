import { assertUtf8MaxBytes } from "../auth/scopes";
import { AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { redactObject, redactText } from "../observability/redact";
import type { IngestionDlqRecord } from "./types";

export type { IngestionDlqRecord } from "./types";

const DEFAULT_DLQ_LIST_LIMIT = 50;
const MAX_DLQ_LIST_LIMIT = 200;

export interface RecordIngestionDlqInput {
  id?: string;
  tenantId: string;
  groupId: string;
  workflowId: string;
  episodeUuid?: string | null;
  stepName: string;
  error: unknown;
  payload: unknown;
  nowMs?: number;
}

export interface ListIngestionDlqOptions {
  groupIds?: string[] | null;
  includeReplayed?: boolean;
  limit?: number;
}

function formatAndRedactError(error: unknown): string {
  if (error instanceof Error) {
    const raw = error.message.trim().length > 0 ? error.message : error.name;
    return redactText(raw);
  }
  if (typeof error === "string") {
    return redactText(error);
  }
  if (error === null || error === undefined) {
    return "Unknown workflow error";
  }
  try {
    const serialized = JSON.stringify(redactObject(error));
    return redactText(serialized ?? String(error));
  } catch {
    return redactText(String(error));
  }
}

function serializeAndRedactPayload(payload: unknown): string {
  const safeValue = payload === undefined ? null : payload;
  try {
    const redacted = redactObject(safeValue);
    return JSON.stringify(redacted) ?? "null";
  } catch {
    return JSON.stringify({ note: redactText(String(safeValue)) });
  }
}

export async function recordIngestionDlq(
  db: D1Database,
  input: RecordIngestionDlqInput,
): Promise<IngestionDlqRecord> {
  assertUtf8MaxBytes(input.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(input.groupId, "group_id", MAX_IDENTIFIER_BYTES);

  if (typeof input.workflowId !== "string" || input.workflowId.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "workflowId must be a non-empty string");
  }
  if (typeof input.stepName !== "string" || input.stepName.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "stepName must be a non-empty string");
  }

  const id = input.id && input.id.trim().length > 0 ? input.id.trim() : crypto.randomUUID();
  const createdAt = input.nowMs ?? Date.now();
  if (!Number.isSafeInteger(createdAt)) {
    throw new AuthError(400, "invalid_input", "nowMs must be a safe integer");
  }

  const episodeUuid =
    input.episodeUuid && input.episodeUuid.trim().length > 0 ? input.episodeUuid.trim() : null;
  const errorMessage = formatAndRedactError(input.error);
  const payload = serializeAndRedactPayload(input.payload);

  const persisted = await db
    .prepare(
      `INSERT INTO ingestion_dlq (
        id, tenant_id, group_id, workflow_id, episode_uuid,
        step_name, error_message, payload, created_at, replayed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        step_name = excluded.step_name,
        error_message = excluded.error_message,
        payload = excluded.payload,
        replayed_at = NULL
      WHERE ingestion_dlq.tenant_id = excluded.tenant_id
        AND ingestion_dlq.group_id = excluded.group_id
      RETURNING id, tenant_id, group_id, workflow_id, episode_uuid,
                step_name, error_message, payload, created_at, replayed_at`,
    )
    .bind(
      id,
      input.tenantId,
      input.groupId,
      input.workflowId.trim(),
      episodeUuid,
      input.stepName.trim(),
      errorMessage,
      payload,
      createdAt,
    )
    .first<IngestionDlqRecord>();

  if (!persisted) {
    throw new AuthError(
      409,
      "dlq_id_conflict",
      "DLQ entry id already exists for another tenant or group",
    );
  }
  return persisted;
}

export async function getIngestionDlqById(
  db: D1Database,
  id: string,
  tenantId?: string,
): Promise<IngestionDlqRecord | null> {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "DLQ id must be a non-empty string");
  }
  if (tenantId !== undefined) {
    assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    const row = await db
      .prepare(
        `SELECT id, tenant_id, group_id, workflow_id, episode_uuid,
                step_name, error_message, payload, created_at, replayed_at
           FROM ingestion_dlq
          WHERE id = ? AND tenant_id = ?
          LIMIT 1`,
      )
      .bind(id.trim(), tenantId)
      .first<IngestionDlqRecord>();
    return row ?? null;
  }

  const row = await db
    .prepare(
      `SELECT id, tenant_id, group_id, workflow_id, episode_uuid,
              step_name, error_message, payload, created_at, replayed_at
         FROM ingestion_dlq
        WHERE id = ?
        LIMIT 1`,
    )
    .bind(id.trim())
    .first<IngestionDlqRecord>();
  return row ?? null;
}

export async function listIngestionDlq(
  db: D1Database,
  tenantId: string,
  options?: ListIngestionDlqOptions,
): Promise<IngestionDlqRecord[]> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);

  const groupIds = options?.groupIds;
  if (groupIds !== undefined && groupIds !== null) {
    if (groupIds.length === 0) {
      return [];
    }
    for (const gid of groupIds) {
      assertUtf8MaxBytes(gid, "group_id", MAX_IDENTIFIER_BYTES);
    }
  }

  const requestedLimit = options?.limit ?? DEFAULT_DLQ_LIST_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_DLQ_LIST_LIMIT)
    : DEFAULT_DLQ_LIST_LIMIT;

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (groupIds && groupIds.length > 0) {
    const uniqueGroups = Array.from(new Set(groupIds));
    const placeholders = uniqueGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...uniqueGroups);
  }

  if (!options?.includeReplayed) {
    conditions.push("replayed_at IS NULL");
  }

  bindings.push(limit);

  const sql = `SELECT id, tenant_id, group_id, workflow_id, episode_uuid,
                      step_name, error_message, payload, created_at, replayed_at
                 FROM ingestion_dlq
                WHERE ${conditions.join(" AND ")}
                ORDER BY created_at DESC, id ASC
                LIMIT ?`;

  const result = await db
    .prepare(sql)
    .bind(...bindings)
    .all<IngestionDlqRecord>();

  return result.results ?? [];
}

export async function claimDlqEntryForReplay(
  db: D1Database,
  tenantId: string,
  id: string,
  nowMs = Date.now(),
): Promise<IngestionDlqRecord | null> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "DLQ id must be a non-empty string");
  }
  if (!Number.isSafeInteger(nowMs)) {
    throw new AuthError(400, "invalid_input", "nowMs must be a safe integer");
  }

  const updateResult = await db
    .prepare(
      `UPDATE ingestion_dlq
          SET replayed_at = ?
        WHERE id = ?
          AND tenant_id = ?
          AND replayed_at IS NULL`,
    )
    .bind(nowMs, id.trim(), tenantId)
    .run();

  if ((updateResult.meta.changes ?? 0) !== 1) {
    return null;
  }

  const claimed = await db
    .prepare(
      `SELECT id, tenant_id, group_id, workflow_id, episode_uuid,
              step_name, error_message, payload, created_at, replayed_at
         FROM ingestion_dlq
        WHERE id = ? AND tenant_id = ?
        LIMIT 1`,
    )
    .bind(id.trim(), tenantId)
    .first<IngestionDlqRecord>();

  return claimed ?? null;
}

export async function releaseDlqEntryClaim(
  db: D1Database,
  tenantId: string,
  id: string,
  claimedAtMs: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE ingestion_dlq
          SET replayed_at = NULL
        WHERE id = ?
          AND tenant_id = ?
          AND replayed_at = ?`,
    )
    .bind(id.trim(), tenantId, claimedAtMs)
    .run();
}
