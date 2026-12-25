import type { EmbeddingProvider } from "../ai/embeddings";
import { assertUtf8MaxBytes } from "../auth/scopes";
import { MAX_IDENTIFIER_BYTES } from "../auth/types";
import { runD1Batches } from "../db/batch";
import { sha256Hex } from "../lib/crypto";
import type { ReembedGraphParams, WorkflowStepLike } from "../types/workflows";
import type { TenantVectorizeClient, VectorKind, VectorUpsertRecord } from "../vector/client";

export const REEMBED_BATCH_SIZE = 50;
const MAX_REEMBED_BATCHES_PER_KIND = 500;

export type ReembedGraphResult = {
  tenantId: string;
  groupId: string;
  entitiesReembedded: number;
  edgesReembedded: number;
  communitiesReembedded: number;
  totalVectors: number;
};

export interface ReembedGraphPipelineDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
  step: WorkflowStepLike;
}

interface ReembedRow {
  uuid: string;
  text_sha256: string | null;
}

interface EntityReembedRow extends ReembedRow {
  name: string;
  summary: string;
  text_sha256: string;
}

interface EdgeReembedRow extends ReembedRow {
  name: string;
  fact: string;
  text_sha256: string;
}

interface CommunityReembedRow extends ReembedRow {
  name: string;
  summary: string;
}

type KeysetBatchResult = {
  processed: number;
  lastUuid: string;
  hasMore: boolean;
};

interface ReembedKindConfig<TRow extends ReembedRow> {
  kind: "entities" | "edges" | "communities";
  vectorKind: VectorKind;
  fetchBatch: (cursor: string) => Promise<TRow[]>;
  formatText: (row: TRow) => string;
  prepareHashUpdate: (uuid: string, nextHash: string) => D1PreparedStatement;
}

async function reembedKindBatches<TRow extends ReembedRow>(
  deps: ReembedGraphPipelineDeps,
  params: ReembedGraphParams,
  config: ReembedKindConfig<TRow>,
): Promise<number> {
  let totalProcessed = 0;
  let cursor = "";

  for (let batchIdx = 1; batchIdx <= MAX_REEMBED_BATCHES_PER_KIND; batchIdx++) {
    const batchCursor = cursor;
    const res = await deps.step.do<KeysetBatchResult>(
      `reembed-${config.kind}-batch-${batchIdx}`,
      async () => {
        const rows = await config.fetchBatch(batchCursor);
        if (rows.length === 0) {
          return { processed: 0, lastUuid: batchCursor, hasMore: false };
        }

        const texts = rows.map(config.formatText);
        const vectors = await deps.embedding.embed(texts);
        if (vectors.length !== rows.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vectors for ${rows.length} ${config.kind}`,
          );
        }

        const upserts: VectorUpsertRecord[] = [];
        const hashUpdates: D1PreparedStatement[] = [];

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const vec = vectors[i];
          const text = texts[i];
          if (!row || !vec || text === undefined) continue;

          upserts.push({ kind: config.vectorKind, uuid: row.uuid, values: vec });

          const nextHash = await sha256Hex(text);
          if (nextHash !== row.text_sha256) {
            hashUpdates.push(config.prepareHashUpdate(row.uuid, nextHash));
          }
        }

        await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
        await runD1Batches(deps.db, hashUpdates);
        const lastUuid = rows[rows.length - 1]?.uuid ?? batchCursor;
        return {
          processed: upserts.length,
          lastUuid,
          hasMore: rows.length === REEMBED_BATCH_SIZE,
        };
      },
    );

    totalProcessed += res.processed;
    cursor = res.lastUuid;
    if (!res.hasMore) break;
  }

  return totalProcessed;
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

  const entitiesReembedded = await reembedKindBatches<EntityReembedRow>(deps, params, {
    kind: "entities",
    vectorKind: "e",
    fetchBatch: async (cursor) => {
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
      return query.results ?? [];
    },
    formatText: (row) => `${row.name}\n${row.summary}`,
    prepareHashUpdate: (uuid, nextHash) =>
      deps.db
        .prepare(
          "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(nextHash, params.tenantId, params.groupId, uuid),
  });

  const edgesReembedded = await reembedKindBatches<EdgeReembedRow>(deps, params, {
    kind: "edges",
    vectorKind: "f",
    fetchBatch: async (cursor) => {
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
      return query.results ?? [];
    },
    formatText: (row) => `${row.name}\n${row.fact}`,
    prepareHashUpdate: (uuid, nextHash) =>
      deps.db
        .prepare(
          "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(nextHash, params.tenantId, params.groupId, uuid),
  });

  const communitiesReembedded = await reembedKindBatches<CommunityReembedRow>(deps, params, {
    kind: "communities",
    vectorKind: "c",
    fetchBatch: async (cursor) => {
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
      return query.results ?? [];
    },
    formatText: (row) => `${row.name}\n${row.summary}`,
    prepareHashUpdate: (uuid, nextHash) =>
      deps.db
        .prepare(
          "UPDATE communities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(nextHash, params.tenantId, params.groupId, uuid),
  });

  return {
    tenantId: params.tenantId,
    groupId: params.groupId,
    entitiesReembedded,
    edgesReembedded,
    communitiesReembedded,
    totalVectors: entitiesReembedded + edgesReembedded + communitiesReembedded,
  };
}
