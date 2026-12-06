import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { EmbeddingProvider } from "../ai/embeddings";
import { resolveAIProviders } from "../ai/provider";
import { assertUtf8MaxBytes, MAX_IDENTIFIER_BYTES, sha256Hex } from "../auth/keys";
import { getTenantById } from "../db/tenants";
import type { AppEnv } from "../types/env";
import { TenantVectorizeClient, type VectorUpsertRecord } from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";

export const REEMBED_BATCH_SIZE = 50;
const D1_BATCH_STATEMENT_LIMIT = 50;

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
}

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

export async function runReembedGraphPipeline(
  deps: ReembedGraphPipelineDeps,
  params: ReembedGraphParams,
): Promise<ReembedGraphResult> {
  assertUtf8MaxBytes(params.tenantId, "tenantId", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(params.groupId, "groupId", MAX_IDENTIFIER_BYTES);

  const counts = await deps.step.do("count-reembed-targets", async () => {
    const [entRow, edgeRow, commRow] = await Promise.all([
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?")
        .bind(params.tenantId, params.groupId)
        .first<{ count: number }>(),
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND group_id = ?")
        .bind(params.tenantId, params.groupId)
        .first<{ count: number }>(),
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ? AND group_id = ?")
        .bind(params.tenantId, params.groupId)
        .first<{ count: number }>(),
    ]);
    return {
      entities: Number(entRow?.count ?? 0),
      edges: Number(edgeRow?.count ?? 0),
      communities: Number(commRow?.count ?? 0),
    };
  });

  let entitiesReembedded = 0;
  const entityBatches = Math.ceil(counts.entities / REEMBED_BATCH_SIZE);
  for (let batchIdx = 0; batchIdx < entityBatches; batchIdx++) {
    const offset = batchIdx * REEMBED_BATCH_SIZE;
    const processed = await deps.step.do(`reembed-entities-batch-${batchIdx + 1}`, async () => {
      const res = await deps.db
        .prepare(
          `SELECT uuid, name, summary, text_sha256
             FROM entities
            WHERE tenant_id = ? AND group_id = ?
            ORDER BY uuid ASC
            LIMIT ? OFFSET ?`,
        )
        .bind(params.tenantId, params.groupId, REEMBED_BATCH_SIZE, offset)
        .all<EntityReembedRow>();
      const rows = res.results ?? [];
      if (rows.length === 0) {
        return 0;
      }

      const texts = rows.map((r) => (r.summary ? `${r.name}: ${r.summary}` : r.name));
      const vectors = await deps.embedding.embed(texts);
      const upserts: VectorUpsertRecord[] = [];
      const hashUpdates: D1PreparedStatement[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const vec = vectors[i];
        const text = texts[i];
        if (!row || !vec || text === undefined) continue;

        upserts.push({
          kind: "e",
          uuid: row.uuid,
          values: vec,
        });

        const nextHash = await sha256Hex(text);
        if (nextHash !== row.text_sha256) {
          hashUpdates.push(
            deps.db
              .prepare("UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND uuid = ?")
              .bind(nextHash, params.tenantId, row.uuid),
          );
        }
      }

      await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
      await runD1Batches(deps.db, hashUpdates);
      return upserts.length;
    });
    entitiesReembedded += processed;
  }

  let edgesReembedded = 0;
  const edgeBatches = Math.ceil(counts.edges / REEMBED_BATCH_SIZE);
  for (let batchIdx = 0; batchIdx < edgeBatches; batchIdx++) {
    const offset = batchIdx * REEMBED_BATCH_SIZE;
    const processed = await deps.step.do(`reembed-edges-batch-${batchIdx + 1}`, async () => {
      const res = await deps.db
        .prepare(
          `SELECT uuid, name, fact, text_sha256
             FROM edges
            WHERE tenant_id = ? AND group_id = ?
            ORDER BY uuid ASC
            LIMIT ? OFFSET ?`,
        )
        .bind(params.tenantId, params.groupId, REEMBED_BATCH_SIZE, offset)
        .all<EdgeReembedRow>();
      const rows = res.results ?? [];
      if (rows.length === 0) {
        return 0;
      }

      const texts = rows.map((r) => `${r.name}: ${r.fact}`);
      const vectors = await deps.embedding.embed(texts);
      const upserts: VectorUpsertRecord[] = [];
      const hashUpdates: D1PreparedStatement[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const vec = vectors[i];
        const text = texts[i];
        if (!row || !vec || text === undefined) continue;

        upserts.push({
          kind: "f",
          uuid: row.uuid,
          values: vec,
        });

        const nextHash = await sha256Hex(text);
        if (nextHash !== row.text_sha256) {
          hashUpdates.push(
            deps.db
              .prepare("UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND uuid = ?")
              .bind(nextHash, params.tenantId, row.uuid),
          );
        }
      }

      await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
      await runD1Batches(deps.db, hashUpdates);
      return upserts.length;
    });
    edgesReembedded += processed;
  }

  let communitiesReembedded = 0;
  const communityBatches = Math.ceil(counts.communities / REEMBED_BATCH_SIZE);
  for (let batchIdx = 0; batchIdx < communityBatches; batchIdx++) {
    const offset = batchIdx * REEMBED_BATCH_SIZE;
    const processed = await deps.step.do(`reembed-communities-batch-${batchIdx + 1}`, async () => {
      const res = await deps.db
        .prepare(
          `SELECT uuid, name, summary
             FROM communities
            WHERE tenant_id = ? AND group_id = ?
            ORDER BY uuid ASC
            LIMIT ? OFFSET ?`,
        )
        .bind(params.tenantId, params.groupId, REEMBED_BATCH_SIZE, offset)
        .all<CommunityReembedRow>();
      const rows = res.results ?? [];
      if (rows.length === 0) {
        return 0;
      }

      const texts = rows.map((r) => (r.summary ? `${r.name}: ${r.summary}` : r.name));
      const vectors = await deps.embedding.embed(texts);
      const upserts: VectorUpsertRecord[] = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const vec = vectors[i];
        if (!row || !vec) continue;

        upserts.push({
          kind: "c",
          uuid: row.uuid,
          values: vec,
        });
      }

      await deps.vectorize.upsertRecords(params.tenantId, params.groupId, upserts);
      return upserts.length;
    });
    communitiesReembedded += processed;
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
  async run(
    event: WorkflowEvent<ReembedGraphParams>,
    step: WorkflowStep,
  ): Promise<ReembedGraphResult> {
    const tenant = await getTenantById(this.env.DB, event.payload.tenantId);
    const ai = resolveAIProviders(this.env, { tenant });
    const vectorize = new TenantVectorizeClient(
      resolveVectorizeBinding({
        binding: this.env.VECTORIZE,
        fallbackMock: getSharedMockVectorize(),
        useMock: !this.env.VECTORIZE,
      }),
    );

    return runReembedGraphPipeline(
      {
        db: this.env.DB,
        vectorize,
        embedding: ai.embedding,
        step: step as unknown as WorkflowStepRunner,
      },
      event.payload,
    );
  }
}
