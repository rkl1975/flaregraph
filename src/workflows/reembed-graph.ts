import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { EmbeddingProvider } from "../ai/embeddings";
import { resolveAIProviders } from "../ai/provider";
import { assertUtf8MaxBytes, MAX_IDENTIFIER_BYTES, sha256Hex } from "../auth/keys";
import { getTenantById } from "../db/tenants";
import { createLogger } from "../observability/logger";
import type { AppEnv } from "../types/env";
import { TenantVectorizeClient, type VectorUpsertRecord } from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";

export const REEMBED_BATCH_SIZE = 50;
const D1_BATCH_STATEMENT_LIMIT = 50;
const MAX_REEMBED_BATCHES_PER_KIND = 500;

export type ReembedGraphParams = {
  tenantId: string;
  groupId: string;
};

export type ReembedGraphResult = {
  tenantId: string;
  groupId: string;
  entitiesReembedded: number;
  edgesReembedded: number;
  communitiesReembedded: number;
  totalVectors: number;
};

export interface WorkflowStepRunner {
  do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface ReembedGraphPipelineDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  step: WorkflowStepRunner;
}

interface EntityReembedRow {
  uuid: string;
  name: string;
  summary: string;
  text_sha256: string;
}

interface EdgeReembedRow {
  uuid: string;
  name: string;
  fact: string;
  text_sha256: string;
}

interface CommunityReembedRow {
  uuid: string;
  name: string;
  summary: string;
  text_sha256: string | null;
}

type KeysetBatchResult = {
  processed: number;
  lastUuid: string;
  hasMore: boolean;
};

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function runD1Batches(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  for (const batch of chunkArray(statements, D1_BATCH_STATEMENT_LIMIT)) {
    await db.batch(batch);
  }
}

/**
 * Re-embeds all entities, edges, and communities for (tenantId, groupId) using
 * keyset pagination (uuid > cursor) to avoid O(N^2) OFFSET scans and concurrent
 * mutation drift, preserving canonical `\n` embed/hash formatting across the codebase.
 */
export async function runReembedGraphPipeline(
  deps: ReembedGraphPipelineDeps,
  params: ReembedGraphParams,
): Promise<ReembedGraphResult> {
  assertUtf8MaxBytes(params.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(params.groupId, "group_id", MAX_IDENTIFIER_BYTES);

  let entitiesReembedded = 0;
  let entityCursor = "";
  for (let batchIdx = 1; batchIdx <= MAX_REEMBED_BATCHES_PER_KIND; batchIdx++) {
    const cursor = entityCursor;
    const res = await deps.step.do<KeysetBatchResult>(
      `reembed-entities-batch-${batchIdx}`,
      async () => {
        const query = await deps.db
          .prepare(
            `SELECT uuid, name, summary, text_sha256
               FROM entities
              WHERE tenant_id = ? AND group_id = ? AND uuid > ?
              ORDER BY uuid ASC
              LIMIT ?`,
          )
          .bind(params.tenantId, params.groupId, cursor, REEMBED_BATCH_SIZE)
          .all<EntityReembedRow>();
        const rows = query.results ?? [];
        if (rows.length === 0) {
          return { processed: 0, lastUuid: cursor, hasMore: false };
        }

        const texts = rows.map((r) => `${r.name}\n${r.summary}`);
        const vectors = await deps.embedding.embed(texts);
        if (vectors.length !== rows.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vectors for ${rows.length} entities`,
          );
        }

        const upserts: VectorUpsertRecord[] = [];
        const hashUpdates: D1PreparedStatement[] = [];

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const vec = vectors[i];
          const text = texts[i];
          if (!row || !vec || text === undefined) continue;

          upserts.push({ kind: "e", uuid: row.uuid, values: vec });

          const nextHash = await sha256Hex(text);
          if (nextHash !== row.text_sha256) {
            hashUpdates.push(
              deps.db
                .prepare(
                  "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
                )
                .bind(nextHash, params.tenantId, params.groupId, row.uuid),
            );
          }
        }

        await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
        await runD1Batches(deps.db, hashUpdates);
        const lastUuid = rows[rows.length - 1]?.uuid ?? cursor;
        return {
          processed: upserts.length,
          lastUuid,
          hasMore: rows.length === REEMBED_BATCH_SIZE,
        };
      },
    );

    entitiesReembedded += res.processed;
    entityCursor = res.lastUuid;
    if (!res.hasMore) break;
  }

  let edgesReembedded = 0;
  let edgeCursor = "";
  for (let batchIdx = 1; batchIdx <= MAX_REEMBED_BATCHES_PER_KIND; batchIdx++) {
    const cursor = edgeCursor;
    const res = await deps.step.do<KeysetBatchResult>(
      `reembed-edges-batch-${batchIdx}`,
      async () => {
        const query = await deps.db
          .prepare(
            `SELECT uuid, name, fact, text_sha256
               FROM edges
              WHERE tenant_id = ? AND group_id = ? AND uuid > ?
              ORDER BY uuid ASC
              LIMIT ?`,
          )
          .bind(params.tenantId, params.groupId, cursor, REEMBED_BATCH_SIZE)
          .all<EdgeReembedRow>();
        const rows = query.results ?? [];
        if (rows.length === 0) {
          return { processed: 0, lastUuid: cursor, hasMore: false };
        }

        const texts = rows.map((r) => `${r.name}\n${r.fact}`);
        const vectors = await deps.embedding.embed(texts);
        if (vectors.length !== rows.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vectors for ${rows.length} edges`,
          );
        }

        const upserts: VectorUpsertRecord[] = [];
        const hashUpdates: D1PreparedStatement[] = [];

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const vec = vectors[i];
          const text = texts[i];
          if (!row || !vec || text === undefined) continue;

          upserts.push({ kind: "f", uuid: row.uuid, values: vec });

          const nextHash = await sha256Hex(text);
          if (nextHash !== row.text_sha256) {
            hashUpdates.push(
              deps.db
                .prepare(
                  "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
                )
                .bind(nextHash, params.tenantId, params.groupId, row.uuid),
            );
          }
        }

        await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
        await runD1Batches(deps.db, hashUpdates);
        const lastUuid = rows[rows.length - 1]?.uuid ?? cursor;
        return {
          processed: upserts.length,
          lastUuid,
          hasMore: rows.length === REEMBED_BATCH_SIZE,
        };
      },
    );

    edgesReembedded += res.processed;
    edgeCursor = res.lastUuid;
    if (!res.hasMore) break;
  }

  let communitiesReembedded = 0;
  let communityCursor = "";
  for (let batchIdx = 1; batchIdx <= MAX_REEMBED_BATCHES_PER_KIND; batchIdx++) {
    const cursor = communityCursor;
    const res = await deps.step.do<KeysetBatchResult>(
      `reembed-communities-batch-${batchIdx}`,
      async () => {
        const query = await deps.db
          .prepare(
            `SELECT uuid, name, summary, text_sha256
               FROM communities
              WHERE tenant_id = ? AND group_id = ? AND uuid > ?
              ORDER BY uuid ASC
              LIMIT ?`,
          )
          .bind(params.tenantId, params.groupId, cursor, REEMBED_BATCH_SIZE)
          .all<CommunityReembedRow>();
        const rows = query.results ?? [];
        if (rows.length === 0) {
          return { processed: 0, lastUuid: cursor, hasMore: false };
        }

        const texts = rows.map((r) => `${r.name}\n${r.summary}`);
        const vectors = await deps.embedding.embed(texts);
        if (vectors.length !== rows.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vectors for ${rows.length} communities`,
          );
        }

        const upserts: VectorUpsertRecord[] = [];
        const hashUpdates: D1PreparedStatement[] = [];

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const vec = vectors[i];
          const text = texts[i];
          if (!row || !vec || text === undefined) continue;

          upserts.push({ kind: "c", uuid: row.uuid, values: vec });

          const nextHash = await sha256Hex(text);
          if (nextHash !== row.text_sha256) {
            hashUpdates.push(
              deps.db
                .prepare(
                  "UPDATE communities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
                )
                .bind(nextHash, params.tenantId, params.groupId, row.uuid),
            );
          }
        }

        await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
        await runD1Batches(deps.db, hashUpdates);
        const lastUuid = rows[rows.length - 1]?.uuid ?? cursor;
        return {
          processed: upserts.length,
          lastUuid,
          hasMore: rows.length === REEMBED_BATCH_SIZE,
        };
      },
    );

    communitiesReembedded += res.processed;
    communityCursor = res.lastUuid;
    if (!res.hasMore) break;
  }

  return {
    tenantId: params.tenantId,
    groupId: params.groupId,
    entitiesReembedded,
    edgesReembedded,
    communitiesReembedded,
    totalVectors: entitiesReembedded + edgesReembedded + communitiesReembedded,
  };
}

export class ReembedGraphWorkflow extends WorkflowEntrypoint<AppEnv, ReembedGraphParams> {
  override async run(
    event: WorkflowEvent<ReembedGraphParams>,
    step: WorkflowStep,
  ): Promise<ReembedGraphResult> {
    const logger = createLogger({
      component: "reembed-graph-workflow",
      tenant_id: event.payload.tenantId,
      group_id: event.payload.groupId,
    });
    logger.info("reembed_workflow_started", {});

    const tenant = await getTenantById(this.env.DB, event.payload.tenantId);
    if (!tenant) {
      logger.warn("reembed_workflow_tenant_missing", {});
      return {
        tenantId: event.payload.tenantId,
        groupId: event.payload.groupId,
        entitiesReembedded: 0,
        edgesReembedded: 0,
        communitiesReembedded: 0,
        totalVectors: 0,
      };
    }

    if (!this.env.VECTORIZE && !this.env.TEST_MIGRATIONS) {
      throw new Error("VECTORIZE binding is not configured");
    }

    const ai = resolveAIProviders(this.env, { tenant });
    const vectorize = new TenantVectorizeClient(
      resolveVectorizeBinding({
        binding: this.env.VECTORIZE,
        fallbackMock: getSharedMockVectorize(),
      }),
    );

    const result = await runReembedGraphPipeline(
      {
        db: this.env.DB,
        vectorize,
        embedding: ai.embedding,
        step,
      },
      event.payload,
    );
    logger.info("reembed_workflow_completed", {
      entities: result.entitiesReembedded,
      edges: result.edgesReembedded,
      communities: result.communitiesReembedded,
      total_vectors: result.totalVectors,
    });
    return result;
  }
}
