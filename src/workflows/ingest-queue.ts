import { assertIngestKeyAuthorized } from "../auth/keys";
import { AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { recordIngestionDlq } from "../db/dlq";
import { sha256Hex } from "../lib/crypto";
import { createLogger, type StructuredLogger } from "../observability/logger";
import { ServiceError } from "../services/errors";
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
      if (existingRow.group_id !== params.groupId) {
        throw new ServiceError(
          409,
          "episode_group_conflict",
          `Episode '${params.episodeUuid}' already exists in group '${existingRow.group_id}'`,
        );
      }
      if (existingRow.content_sha256 !== incomingSha) {
        throw new ServiceError(
          409,
          "episode_conflict",
          `Episode '${params.episodeUuid}' already exists with different content`,
        );
      }
    }

    let instStatus: string | undefined;
    if (typeof workflowBinding.get === "function") {
      try {
        const existingInstance = await workflowBinding.get(workflowId);
        if (existingInstance && typeof existingInstance.status === "function") {
          const statusObj = await existingInstance.status();
          instStatus = statusObj?.status;
        }
      } catch {
        instStatus = undefined;
      }
    }

    if (
      instStatus === "errored" ||
      instStatus === "terminated" ||
      (!existingRow && instStatus === "complete")
    ) {
      const fresh = await workflowBinding.create({ params });
      return { workflowId: fresh.id, deduplicated: false };
    }

    return { workflowId, deduplicated: true };
  }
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
      logger.error("ingest_queue_invalid_message", { messageId: msg.id });
      msg.ack();
      acked += 1;
      continue;
    }

    if (!workflowBinding) {
      const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
      logger.error("ingest_queue_missing_workflow_binding", {
        messageId: msg.id,
        episodeUuid: params.episodeUuid,
        attempts: msg.attempts,
        delaySeconds,
      });
      msg.retry({ delaySeconds });
      retried += 1;
      continue;
    }

    if (!env.DB) {
      const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
      logger.error("ingest_queue_missing_db_binding", {
        messageId: msg.id,
        episodeUuid: params.episodeUuid,
        attempts: msg.attempts,
        delaySeconds,
      });
      msg.retry({ delaySeconds });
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
        logger.warn("ingest_queue_auth_rejected", {
          messageId: msg.id,
          keyId: authorizingKeyId ?? null,
          code: err.code,
          tenantId: params.tenantId,
          groupId: params.groupId,
          episodeUuid: params.episodeUuid,
        });
        msg.ack();
        acked += 1;
        rejected += 1;
        continue;
      }

      if (err instanceof ServiceError && err.status === 409) {
        logger.warn("ingest_queue_conflict_rejected", {
          messageId: msg.id,
          code: err.code,
          tenantId: params.tenantId,
          groupId: params.groupId,
          episodeUuid: params.episodeUuid,
        });
        msg.ack();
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

      const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
      logger.warn("ingest_queue_retry_scheduled", {
        messageId: msg.id,
        episodeUuid: params.episodeUuid,
        tenantId: params.tenantId,
        groupId: params.groupId,
        attempts: msg.attempts,
        delaySeconds,
        error: err instanceof Error ? err.message : String(err),
      });
      msg.retry({ delaySeconds });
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
      const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
      logger.error("ingest_dlq_missing_db_binding", {
        queue: batch.queue,
        messageId: msg.id,
        attempts: msg.attempts,
        delaySeconds,
      });
      msg.retry({ delaySeconds });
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
      logger.error("ingest_dlq_invalid_message", {
        queue: batch.queue,
        messageId: msg.id,
        hasTenantId: tenantId.length > 0,
        hasGroupId: groupId.length > 0,
      });
      msg.ack();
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
        logger.error("ingest_dlq_record_rejected", {
          queue: batch.queue,
          messageId: msg.id,
          code: err.code,
          tenantId,
          groupId,
        });
        msg.ack();
        acked += 1;
        rejected += 1;
        continue;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (/FOREIGN KEY constraint failed/i.test(errMsg)) {
        logger.error("ingest_dlq_unknown_tenant", {
          queue: batch.queue,
          messageId: msg.id,
          tenantId,
          groupId,
        });
        msg.ack();
        acked += 1;
        rejected += 1;
        continue;
      }
      const delaySeconds = computeRetryDelaySeconds(msg.attempts, jitterFn);
      logger.warn("ingest_dlq_retry_scheduled", {
        queue: batch.queue,
        messageId: msg.id,
        tenantId,
        groupId,
        attempts: msg.attempts,
        delaySeconds,
        error: errMsg,
      });
      msg.retry({ delaySeconds });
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
