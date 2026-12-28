import { assertIngestKeyAuthorized } from "../auth/keys";
import { AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { recordIngestionDlq } from "../db/dlq";
import { canonicalJson } from "../lib/canonical-json";
import { sha256Hex } from "../lib/crypto";
import { createLogger, type StructuredLogger } from "../observability/logger";
import { assertNoEpisodeConflict, ServiceError } from "../services/errors";
import type { AppEnv } from "../types/env";
import type { AddEpisodeParams } from "../types/workflows";

const QUEUE_RETRY_BASE_DELAY_SECONDS = 10;
const QUEUE_RETRY_MAX_DELAY_SECONDS = 300;
const QUEUE_RETRY_JITTER_RATIO = 0.2;
export const CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES = 128_000;
export const QUEUE_MESSAGE_METADATA_RESERVE_BYTES = 512;
// Cloudflare Queues caps sendBatch() at 256 KB total; chunk conservatively at 200 KB.
export const MAX_SEND_BATCH_BYTES = 200_000;

const queueMessageSizeEncoder = new TextEncoder();

export function serializedQueueMessageBytes(params: AddEpisodeParams): number {
  return queueMessageSizeEncoder.encode(JSON.stringify(params)).byteLength;
}

export function fitsCloudflareQueueMessage(params: AddEpisodeParams): boolean {
  return (
    serializedQueueMessageBytes(params) + QUEUE_MESSAGE_METADATA_RESERVE_BYTES <=
    CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES
  );
}

export interface PartitionedIngestQueueBatch {
  chunks: Array<Array<{ body: AddEpisodeParams }>>;
  directParams: Set<AddEpisodeParams>;
}

export function partitionIngestQueueBatch(
  prepared: readonly AddEpisodeParams[],
): PartitionedIngestQueueBatch {
  const directParams = new Set<AddEpisodeParams>();
  const chunks: Array<Array<{ body: AddEpisodeParams }>> = [];
  let chunk: Array<{ body: AddEpisodeParams }> = [];
  let chunkBytes = 0;

  for (const body of prepared) {
    const msgBytes = serializedQueueMessageBytes(body) + QUEUE_MESSAGE_METADATA_RESERVE_BYTES;
    if (msgBytes > CLOUDFLARE_QUEUE_MESSAGE_MAX_BYTES) {
      directParams.add(body);
      continue;
    }
    if (chunk.length > 0 && chunkBytes + msgBytes > MAX_SEND_BATCH_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push({ body });
    chunkBytes += msgBytes;
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return { chunks, directParams };
}

/**
 * Derives a deterministic, tenant-, group-, episode-, and content-scoped,
 * Cloudflare-Workflow-safe instance ID (`ep_<32-hex>`, 35 chars, strictly
 * `[a-z0-9_]`, <= 100 chars) so cross-tenant, cross-group, or conflicting-content
 * in-flight writes never collide in Workflows (SEC-016).
 */
export async function deriveIngestWorkflowId(
  tenantId: string,
  groupId: string,
  episodeUuid: string,
  contentSha256: string,
): Promise<string> {
  const hash = await sha256Hex(`${tenantId}\0${groupId}\0${episodeUuid}\0${contentSha256}`);
  return `ep_${hash.slice(0, 32)}`;
}

export interface QueueBatchSummary {
  total: number;
  acked: number;
  deduplicated: number;
  rejected: number;
  retried: number;
}

export function computeRetryDelaySeconds(
  attempts: number,
  jitterFn: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempts || 1));
  const base = Math.min(
    QUEUE_RETRY_MAX_DELAY_SECONDS,
    QUEUE_RETRY_BASE_DELAY_SECONDS * 2 ** (safeAttempt - 1),
  );
  const rawJitter = jitterFn();
  const clampedJitter = Number.isFinite(rawJitter) ? Math.min(Math.max(rawJitter, 0), 1) : 0;
  const jitterSeconds = Math.round(base * QUEUE_RETRY_JITTER_RATIO * clampedJitter);
  return Math.min(QUEUE_RETRY_MAX_DELAY_SECONDS, base + jitterSeconds);
}

export function isDuplicateWorkflowError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already exists|duplicate|instance_already_exists/i.test(msg);
}

export interface EpisodeWorkflowCreateResult {
  workflowId: string;
  deduplicated: boolean;
}

export async function createOrRecoverEpisodeWorkflow(
  db: D1Database,
  workflowBinding: Workflow<AddEpisodeParams>,
  params: AddEpisodeParams,
): Promise<EpisodeWorkflowCreateResult> {
  const incomingSha = await sha256Hex(params.content);
  const workflowId = await deriveIngestWorkflowId(
    params.tenantId,
    params.groupId,
    params.episodeUuid,
    incomingSha,
  );
  try {
    const instance = await workflowBinding.create({ id: workflowId, params });
    return { workflowId: instance.id, deduplicated: false };
  } catch (err) {
    if (!isDuplicateWorkflowError(err)) {
      throw err;
    }

    const existingRow = await db
      .prepare(
        "SELECT group_id, content_sha256 FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
      )
      .bind(params.tenantId, params.episodeUuid)
      .first<{ group_id: string; content_sha256: string }>();

    if (existingRow) {
      assertNoEpisodeConflict(
        params.episodeUuid,
        existingRow.group_id,
        params.groupId,
        existingRow.content_sha256 === incomingSha,
        { exposeExistingGroup: false },
      );
    }

    const baseInstance = await getWorkflowInstance(workflowBinding, workflowId);
    const baseStatus = baseInstance ? await readInstanceStatus(baseInstance) : undefined;
    const recoverBase =
      baseInstance !== null &&
      baseStatus !== undefined &&
      (await shouldRecoverInstance(db, {
        params,
        contentSha256: incomingSha,
        instStatus: baseStatus,
        hasStoredRow: existingRow !== null,
      }));
    if (!baseInstance || !recoverBase) {
      return { workflowId, deduplicated: true };
    }

    // Recover with a deterministic ID derived from the full incoming params hash, so
    // retried/edited metadata is honored without ever spawning random duplicate IDs.
    const recoveryId = await deriveRecoveryWorkflowId(workflowId, params);
    try {
      const recovery = await workflowBinding.create({ id: recoveryId, params });
      return { workflowId: recovery.id, deduplicated: false };
    } catch (recoveryErr) {
      if (!isDuplicateWorkflowError(recoveryErr)) {
        throw recoveryErr;
      }
    }

    const recoveryInstance = await getWorkflowInstance(workflowBinding, recoveryId);
    const recoveryStatus = recoveryInstance
      ? await readInstanceStatus(recoveryInstance)
      : undefined;
    const shouldRestartRecovery =
      recoveryInstance !== null &&
      recoveryStatus !== undefined &&
      (await shouldRecoverInstance(db, {
        params,
        contentSha256: incomingSha,
        instStatus: recoveryStatus,
        hasStoredRow: existingRow !== null,
      }));
    if (!recoveryInstance || !shouldRestartRecovery) {
      return { workflowId: recoveryId, deduplicated: true };
    }

    try {
      await recoveryInstance.restart();
    } catch (restartErr) {
      const latest = await readInstanceStatus(recoveryInstance);
      if (latest && !RESTARTABLE_STATUSES.has(latest)) {
        return { workflowId: recoveryId, deduplicated: true };
      }
      throw restartErr;
    }
    return { workflowId: recoveryId, deduplicated: false };
  }
}

async function deriveRecoveryWorkflowId(
  baseWorkflowId: string,
  params: AddEpisodeParams,
): Promise<string> {
  // Auto-generated default referenceTime changes on every retry; exclude it so the
  // same logical retry stays on one deterministic recovery ID.
  const { referenceTime: _referenceTime, ...stableParams } = params;
  const paramsHash = await sha256Hex(canonicalJson(stableParams));
  const hash = await sha256Hex(`${baseWorkflowId}\0${paramsHash}`);
  return `ep_${hash.slice(0, 32)}`;
}

const RESTARTABLE_STATUSES: ReadonlySet<string> = new Set(["errored", "terminated", "complete"]);

async function getWorkflowInstance(
  workflowBinding: Workflow<AddEpisodeParams>,
  workflowId: string,
): Promise<WorkflowInstance | null> {
  try {
    return await workflowBinding.get(workflowId);
  } catch {
    return null;
  }
}

async function readInstanceStatus(instance: WorkflowInstance): Promise<string | undefined> {
  try {
    return (await instance.status()).status;
  } catch {
    return undefined;
  }
}

/**
 * `errored`/`terminated` instances restart in place. A `complete` instance with
 * no stored row either content-deduplicated onto another episode UUID (no-op)
 * or had its episode deleted since (restart to re-ingest).
 */
async function shouldRecoverInstance(
  db: D1Database,
  input: {
    params: AddEpisodeParams;
    contentSha256: string;
    instStatus: string;
    hasStoredRow: boolean;
  },
): Promise<boolean> {
  const { params, contentSha256, instStatus, hasStoredRow } = input;
  if (instStatus === "errored" || instStatus === "terminated") {
    return true;
  }
  if (instStatus !== "complete" || hasStoredRow) {
    return false;
  }
  const sameContent = await db
    .prepare(
      "SELECT uuid FROM episodes WHERE tenant_id = ? AND group_id = ? AND content_sha256 = ? AND uuid != ? LIMIT 1",
    )
    .bind(params.tenantId, params.groupId, contentSha256, params.episodeUuid)
    .first<{ uuid: string }>();
  return sameContent === null;
}

function ackRejected(
  msg: { id: string; ack(): void },
  logger: StructuredLogger,
  level: "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  logger[level](event, { messageId: msg.id, ...fields });
  msg.ack();
}

function scheduleRetry(
  msg: { id: string; attempts: number; retry(options?: { delaySeconds?: number }): void },
  logger: StructuredLogger,
  jitterFn: () => number,
  level: "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
  logger[level](event, {
    messageId: msg.id,
    ...fields,
    attempts: msg.attempts,
    delaySeconds,
  });
  msg.retry({ delaySeconds });
}

export async function handleIngestQueueBatch(
  batch: MessageBatch<AddEpisodeParams>,
  env: AppEnv,
  options?: {
    logger?: StructuredLogger;
    jitterFn?: () => number;
    nowMs?: () => number;
  },
): Promise<QueueBatchSummary> {
  const logger = options?.logger ?? createLogger({ component: "ingest-queue" });
  const jitterFn = options?.jitterFn ?? Math.random;
  const workflowBinding = env.ADD_EPISODE_WORKFLOW;

  let acked = 0;
  let deduplicated = 0;
  let rejected = 0;
  let retried = 0;

  for (const msg of batch.messages) {
    const params = msg.body;
    if (
      !params ||
      typeof params.episodeUuid !== "string" ||
      params.episodeUuid.length === 0 ||
      typeof params.tenantId !== "string" ||
      params.tenantId.trim().length === 0 ||
      typeof params.groupId !== "string" ||
      params.groupId.trim().length === 0
    ) {
      ackRejected(msg, logger, "error", "ingest_queue_invalid_message", {});
      acked += 1;
      continue;
    }

    if (!workflowBinding) {
      scheduleRetry(msg, logger, jitterFn, "error", "ingest_queue_missing_workflow_binding", {
        episodeUuid: params.episodeUuid,
      });
      retried += 1;
      continue;
    }

    if (!env.DB) {
      scheduleRetry(msg, logger, jitterFn, "error", "ingest_queue_missing_db_binding", {
        episodeUuid: params.episodeUuid,
      });
      retried += 1;
      continue;
    }

    const authorizingKeyId = params.authorizedByKeyId ?? params.createdByKeyId;
    try {
      await assertIngestKeyAuthorized(env.DB, {
        tenantId: params.tenantId,
        groupId: params.groupId,
        keyId: authorizingKeyId,
        nowMs: options?.nowMs?.() ?? Date.now(),
      });

      const result = await createOrRecoverEpisodeWorkflow(env.DB, workflowBinding, params);
      msg.ack();
      acked += 1;
      if (result.deduplicated) {
        deduplicated += 1;
      }
    } catch (err) {
      if (err instanceof AuthError && (err.status === 401 || err.status === 403)) {
        ackRejected(msg, logger, "warn", "ingest_queue_auth_rejected", {
          keyId: authorizingKeyId ?? null,
          code: err.code,
          tenantId: params.tenantId,
          groupId: params.groupId,
          episodeUuid: params.episodeUuid,
        });
        acked += 1;
        rejected += 1;
        continue;
      }

      if (err instanceof ServiceError && err.status === 409) {
        ackRejected(msg, logger, "warn", "ingest_queue_conflict_rejected", {
          code: err.code,
          tenantId: params.tenantId,
          groupId: params.groupId,
          episodeUuid: params.episodeUuid,
        });
        acked += 1;
        rejected += 1;
        continue;
      }

      if (isDuplicateWorkflowError(err)) {
        msg.ack();
        acked += 1;
        deduplicated += 1;
        continue;
      }

      scheduleRetry(msg, logger, jitterFn, "warn", "ingest_queue_retry_scheduled", {
        episodeUuid: params.episodeUuid,
        tenantId: params.tenantId,
        groupId: params.groupId,
        error: err instanceof Error ? err.message : String(err),
      });
      retried += 1;
    }
  }

  logger.info("ingest_queue_batch_completed", {
    queue: batch.queue,
    total: batch.messages.length,
    acked,
    deduplicated,
    rejected,
    retried,
  });

  return {
    total: batch.messages.length,
    acked,
    deduplicated,
    rejected,
    retried,
  };
}

const dlqTextEncoder = new TextEncoder();

export async function handleIngestDlqBatch(
  batch: MessageBatch<unknown>,
  env: AppEnv,
  options?: {
    logger?: StructuredLogger;
    jitterFn?: () => number;
    nowMs?: () => number;
  },
): Promise<QueueBatchSummary> {
  const logger = options?.logger ?? createLogger({ component: "ingest-dlq" });
  const jitterFn = options?.jitterFn ?? Math.random;
  let acked = 0;
  let rejected = 0;
  let retried = 0;

  for (const msg of batch.messages) {
    if (!env.DB) {
      scheduleRetry(msg, logger, jitterFn, "error", "ingest_dlq_missing_db_binding", {
        queue: batch.queue,
      });
      retried += 1;
      continue;
    }

    const body =
      msg.body && typeof msg.body === "object" ? (msg.body as Record<string, unknown>) : {};
    const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    const episodeUuid =
      typeof body.episodeUuid === "string" && body.episodeUuid.trim().length > 0
        ? body.episodeUuid.trim()
        : null;
    const rawContent = typeof body.content === "string" ? body.content : null;

    if (
      tenantId.length === 0 ||
      groupId.length === 0 ||
      dlqTextEncoder.encode(tenantId).byteLength > MAX_IDENTIFIER_BYTES ||
      dlqTextEncoder.encode(groupId).byteLength > MAX_IDENTIFIER_BYTES
    ) {
      ackRejected(msg, logger, "error", "ingest_dlq_invalid_message", {
        queue: batch.queue,
        hasTenantId: tenantId.length > 0,
        hasGroupId: groupId.length > 0,
      });
      acked += 1;
      rejected += 1;
      continue;
    }

    try {
      const workflowId =
        episodeUuid && rawContent !== null
          ? await deriveIngestWorkflowId(
              tenantId,
              groupId,
              episodeUuid,
              await sha256Hex(rawContent),
            )
          : `queue-dlq:${msg.id}`;
      const dlqId = `dlq_${(
        await sha256Hex(`${tenantId}\0${groupId}\0${workflowId}\0${msg.id}`)
      ).slice(0, 32)}`;
      await recordIngestionDlq(env.DB, {
        id: dlqId,
        tenantId,
        groupId,
        workflowId,
        episodeUuid,
        stepName: "queue-dlq",
        error: `Ingest queue message exhausted retries on ${batch.queue}`,
        payload: msg.body,
        nowMs: options?.nowMs?.() ?? Date.now(),
      });
      msg.ack();
      acked += 1;
    } catch (err) {
      if (err instanceof AuthError && (err.status === 400 || err.status === 409)) {
        ackRejected(msg, logger, "error", "ingest_dlq_record_rejected", {
          queue: batch.queue,
          code: err.code,
          tenantId,
          groupId,
        });
        acked += 1;
        rejected += 1;
        continue;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (/FOREIGN KEY constraint failed/i.test(errMsg)) {
        ackRejected(msg, logger, "error", "ingest_dlq_unknown_tenant", {
          queue: batch.queue,
          tenantId,
          groupId,
        });
        acked += 1;
        rejected += 1;
        continue;
      }
      scheduleRetry(msg, logger, jitterFn, "warn", "ingest_dlq_retry_scheduled", {
        queue: batch.queue,
        tenantId,
        groupId,
        error: errMsg,
      });
      retried += 1;
    }
  }

  logger.info("ingest_dlq_batch_completed", {
    queue: batch.queue,
    total: batch.messages.length,
    acked,
    rejected,
    retried,
  });

  return {
    total: batch.messages.length,
    acked,
    deduplicated: 0,
    rejected,
    retried,
  };
}
