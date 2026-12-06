import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import type { EmbeddingProvider } from "../ai/embeddings";
import type { ExtractionProvider } from "../ai/extraction";
import { AIProviderError, resolveAIProviders } from "../ai/provider";
import { assertUtf8MaxBytes, MAX_IDENTIFIER_BYTES, sha256Hex } from "../auth/keys";
import { getTenantById } from "../db/tenants";
import { createLogger } from "../observability/logger";
import type { AppEnv } from "../types/env";
import { TenantVectorizeClient } from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";

export const COMMUNITY_SUMMARIZE_BATCH_SIZE = 5;
export const LABEL_PROPAGATION_MAX_ITERATIONS = 20;
const D1_MAX_IN_PARAMS = 90;
const D1_BATCH_STATEMENT_LIMIT = 50;
const MAX_PROMPT_ENTITIES = 50;
const MAX_PROMPT_FACTS = 80;

export type BuildCommunitiesParams = {
  tenantId: string;
  groupId: string;
};

export type ClusterGraphResult = {
  communityUuids: string[];
  totalCommunities: number;
};

export type SummarizeCommunityBatchResult = {
  updatedCount: number;
};

export type BuildCommunitiesResult = {
  tenantId: string;
  groupId: string;
  communityUuids: string[];
  totalCommunities: number;
  summarizedCount: number;
};

export interface WorkflowStepRunner {
  do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface BuildCommunitiesPipelineDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  extraction: ExtractionProvider;
  embedding: EmbeddingProvider;
  step: WorkflowStepRunner;
  now?: () => Date;
}

interface EntityUuidRow {
  uuid: string;
}

interface ActiveEdgePairRow {
  source_node_uuid: string;
  target_node_uuid: string;
}

interface CommunityUuidRow {
  uuid: string;
}

interface CommunityMemberRow {
  uuid: string;
  member_entity_uuids: string;
}

interface EntityDetailRow {
  uuid: string;
  name: string;
  labels: string;
  summary: string;
}

interface ActiveEdgeDetailRow {
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
}

const CommunitySummarySchema = z.object({
  name: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1),
});

const COMMUNITY_SUMMARY_SYSTEM_PROMPT =
  "You summarize knowledge-graph communities. Return a concise, descriptive community name and a factual summary grounded strictly in the provided entities and active facts.";

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function clusterEntitiesWithLabelPropagation(
  entityUuids: readonly string[],
  edges: ReadonlyArray<{ source_node_uuid: string; target_node_uuid: string }>,
  maxIterations = LABEL_PROPAGATION_MAX_ITERATIONS,
): string[][] {
  const sortedUuids = Array.from(new Set(entityUuids)).sort(compareLex);
  if (sortedUuids.length === 0) {
    return [];
  }

  const entitySet = new Set(sortedUuids);
  const neighbors = new Map<string, string[]>();
  for (const uuid of sortedUuids) {
    neighbors.set(uuid, []);
  }

  for (const edge of edges) {
    const src = edge.source_node_uuid;
    const dst = edge.target_node_uuid;
    if (src === dst) {
      continue;
    }
    if (!entitySet.has(src) || !entitySet.has(dst)) {
      continue;
    }
    neighbors.get(src)?.push(dst);
    neighbors.get(dst)?.push(src);
  }

  const labels = new Map<string, string>();
  for (const uuid of sortedUuids) {
    labels.set(uuid, uuid);
  }

  const iterations = Math.max(1, maxIterations);
  for (let iter = 0; iter < iterations; iter++) {
    let changed = false;

    for (const uuid of sortedUuids) {
      const adj = neighbors.get(uuid);
      if (!adj || adj.length === 0) {
        continue;
      }

      const counts = new Map<string, number>();
      for (const neighborUuid of adj) {
        const neighborLabel = labels.get(neighborUuid);
        if (neighborLabel !== undefined) {
          counts.set(neighborLabel, (counts.get(neighborLabel) ?? 0) + 1);
        }
      }

      let bestLabel: string | null = null;
      let bestCount = -1;
      for (const [candidateLabel, count] of counts.entries()) {
        if (
          count > bestCount ||
          (count === bestCount && (bestLabel === null || candidateLabel < bestLabel))
        ) {
          bestLabel = candidateLabel;
          bestCount = count;
        }
      }

      if (bestLabel !== null && bestLabel !== labels.get(uuid)) {
        labels.set(uuid, bestLabel);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  const clustersByLabel = new Map<string, string[]>();
  for (const uuid of sortedUuids) {
    const finalLabel = labels.get(uuid) ?? uuid;
    const existing = clustersByLabel.get(finalLabel);
    if (existing) {
      existing.push(uuid);
    } else {
      clustersByLabel.set(finalLabel, [uuid]);
    }
  }

  const clusters = Array.from(clustersByLabel.values());
  clusters.sort((a, b) => compareLex(a[0] ?? "", b[0] ?? ""));
  return clusters;
}

function parseMemberEntityUuids(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0 && !out.includes(item)) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function buildCommunityPrompt(
  members: readonly EntityDetailRow[],
  facts: readonly ActiveEdgeDetailRow[],
  entityNameByUuid: ReadonlyMap<string, string>,
): string {
  const sortedMembers = [...members].sort(
    (a, b) => compareLex(a.name, b.name) || compareLex(a.uuid, b.uuid),
  );
  const memberLines = sortedMembers.slice(0, MAX_PROMPT_ENTITIES).map((member) => {
    const summaryText = member.summary.trim() || "(no summary)";
    return `- ${member.name} [${member.labels}]: ${summaryText}`;
  });

  const factLines = facts.slice(0, MAX_PROMPT_FACTS).map((edge) => {
    const srcName = entityNameByUuid.get(edge.source_node_uuid) ?? edge.source_node_uuid;
    const dstName = entityNameByUuid.get(edge.target_node_uuid) ?? edge.target_node_uuid;
    return `- (${srcName}) -[${edge.name}]-> (${dstName}): ${edge.fact}`;
  });

  return [
    "Entities in community:",
    memberLines.length > 0 ? memberLines.join("\n") : "- (none)",
    "",
    "Active connecting facts:",
    factLines.length > 0 ? factLines.join("\n") : "- (none)",
    "",
    'Return JSON with fields "name" (short descriptive title) and "summary" (concise synthesis).',
  ].join("\n");
}

async function generateCommunitySummary(
  extraction: ExtractionProvider,
  members: readonly EntityDetailRow[],
  facts: readonly ActiveEdgeDetailRow[],
  entityNameByUuid: ReadonlyMap<string, string>,
): Promise<{ name: string; summary: string }> {
  const prompt = buildCommunityPrompt(members, facts, entityNameByUuid);

  try {
    return await extraction.extractStructured({
      system: COMMUNITY_SUMMARY_SYSTEM_PROMPT,
      prompt,
      schema: CommunitySummarySchema,
      schemaName: "community_summary",
    });
  } catch (err) {
    // Default createMockAIProviders() returns { entities: [], facts: [] } for extractStructured.
    if (
      err instanceof AIProviderError &&
      err.provider === "mock" &&
      err.code === "malformed_structured_output"
    ) {
      const text = await extraction.generateText({
        system: COMMUNITY_SUMMARY_SYSTEM_PROMPT,
        prompt,
      });
      const fallbackName =
        members
          .slice(0, 3)
          .map((m) => m.name)
          .join(", ") || "Community";
      return {
        name: fallbackName.slice(0, 160),
        summary: text.trim() || `Community covering ${fallbackName}`,
      };
    }
    throw err;
  }
}

async function loadEntitiesForUuids(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uuids: readonly string[],
): Promise<Map<string, EntityDetailRow>> {
  const entityMap = new Map<string, EntityDetailRow>();
  if (uuids.length === 0) {
    return entityMap;
  }

  for (const chunk of chunkArray(uuids, D1_MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, name, labels, summary
           FROM entities
          WHERE tenant_id = ?
            AND group_id = ?
            AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, groupId, ...chunk)
      .all<EntityDetailRow>();

    for (const row of res.results) {
      entityMap.set(row.uuid, row);
    }
  }

  return entityMap;
}

async function loadActiveConnectingEdges(
  db: D1Database,
  tenantId: string,
  groupId: string,
  uniqueMemberUuids: readonly string[],
): Promise<ActiveEdgeDetailRow[]> {
  if (uniqueMemberUuids.length === 0) {
    return [];
  }

  if (uniqueMemberUuids.length <= 45) {
    const placeholders = uniqueMemberUuids.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT source_node_uuid, target_node_uuid, name, fact
           FROM edges
          WHERE tenant_id = ?
            AND group_id = ?
            AND invalid_at IS NULL
            AND source_node_uuid IN (${placeholders})
            AND target_node_uuid IN (${placeholders})
          ORDER BY uuid ASC`,
      )
      .bind(tenantId, groupId, ...uniqueMemberUuids, ...uniqueMemberUuids)
      .all<ActiveEdgeDetailRow>();
    return res.results;
  }

  const res = await db
    .prepare(
      `SELECT source_node_uuid, target_node_uuid, name, fact
         FROM edges
        WHERE tenant_id = ?
          AND group_id = ?
          AND invalid_at IS NULL
        ORDER BY uuid ASC`,
    )
    .bind(tenantId, groupId)
    .all<ActiveEdgeDetailRow>();

  const memberSet = new Set(uniqueMemberUuids);
  return res.results.filter(
    (edge) => memberSet.has(edge.source_node_uuid) && memberSet.has(edge.target_node_uuid),
  );
}

export async function runBuildCommunitiesPipeline(
  deps: BuildCommunitiesPipelineDeps,
  params: BuildCommunitiesParams,
): Promise<BuildCommunitiesResult> {
  assertUtf8MaxBytes(params.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(params.groupId, "group_id", MAX_IDENTIFIER_BYTES);

  const nowFn = deps.now ?? (() => new Date());

  const clusterResult = await deps.step.do(
    "cluster-graph",
    async (): Promise<ClusterGraphResult> => {
      const entitiesRes = await deps.db
        .prepare("SELECT uuid FROM entities WHERE tenant_id = ? AND group_id = ? ORDER BY uuid ASC")
        .bind(params.tenantId, params.groupId)
        .all<EntityUuidRow>();

      const edgesRes = await deps.db
        .prepare(
          `SELECT source_node_uuid, target_node_uuid
           FROM edges
          WHERE tenant_id = ?
            AND group_id = ?
            AND invalid_at IS NULL
          ORDER BY uuid ASC`,
        )
        .bind(params.tenantId, params.groupId)
        .all<ActiveEdgePairRow>();

      const clusters = clusterEntitiesWithLabelPropagation(
        entitiesRes.results.map((r) => r.uuid),
        edgesRes.results,
        LABEL_PROPAGATION_MAX_ITERATIONS,
      );

      const existingCommunities = await deps.db
        .prepare("SELECT uuid FROM communities WHERE tenant_id = ? AND group_id = ?")
        .bind(params.tenantId, params.groupId)
        .all<CommunityUuidRow>();

      if (existingCommunities.results.length > 0) {
        await deps.vectorize.deleteByRecords(
          params.tenantId,
          existingCommunities.results.map((row) => ({ kind: "c" as const, uuid: row.uuid })),
        );
      }

      await deps.db
        .prepare("DELETE FROM communities WHERE tenant_id = ? AND group_id = ?")
        .bind(params.tenantId, params.groupId)
        .run();

      if (clusters.length === 0) {
        return { communityUuids: [], totalCommunities: 0 };
      }

      const nowIso = nowFn().toISOString();
      const communityUuids: string[] = [];
      const statements: D1PreparedStatement[] = [];

      for (let idx = 0; idx < clusters.length; idx++) {
        const members = clusters[idx] ?? [];
        const communityUuid = crypto.randomUUID();
        communityUuids.push(communityUuid);

        statements.push(
          deps.db
            .prepare(
              `INSERT INTO communities (
              tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              params.tenantId,
              communityUuid,
              params.groupId,
              `Community ${idx + 1}`,
              "",
              JSON.stringify(members),
              "",
              nowIso,
              nowIso,
            ),
        );
      }

      for (const stmtBatch of chunkArray(statements, D1_BATCH_STATEMENT_LIMIT)) {
        await deps.db.batch(stmtBatch);
      }

      return {
        communityUuids,
        totalCommunities: communityUuids.length,
      };
    },
  );

  if (clusterResult.communityUuids.length === 0) {
    return {
      tenantId: params.tenantId,
      groupId: params.groupId,
      communityUuids: [],
      totalCommunities: 0,
      summarizedCount: 0,
    };
  }

  let summarizedCount = 0;
  const batches = chunkArray(clusterResult.communityUuids, COMMUNITY_SUMMARIZE_BATCH_SIZE);

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batchUuids = batches[batchIdx] ?? [];
    if (batchUuids.length === 0) {
      continue;
    }

    const batchRes = await deps.step.do(
      `summarize-community-batch-${batchIdx}`,
      async (): Promise<SummarizeCommunityBatchResult> => {
        const placeholders = batchUuids.map(() => "?").join(", ");
        const communitiesRes = await deps.db
          .prepare(
            `SELECT uuid, member_entity_uuids
               FROM communities
              WHERE tenant_id = ?
                AND group_id = ?
                AND uuid IN (${placeholders})`,
          )
          .bind(params.tenantId, params.groupId, ...batchUuids)
          .all<CommunityMemberRow>();

        const communityByUuid = new Map(communitiesRes.results.map((row) => [row.uuid, row]));
        const orderedCommunities: Array<{ uuid: string; memberUuids: string[] }> = [];
        const uniqueMembers = new Set<string>();

        for (const uuid of batchUuids) {
          const row = communityByUuid.get(uuid);
          if (!row) {
            continue;
          }
          const memberUuids = parseMemberEntityUuids(row.member_entity_uuids);
          orderedCommunities.push({ uuid: row.uuid, memberUuids });
          for (const memberUuid of memberUuids) {
            uniqueMembers.add(memberUuid);
          }
        }

        if (orderedCommunities.length === 0) {
          return { updatedCount: 0 };
        }

        const uniqueMemberList = Array.from(uniqueMembers).sort(compareLex);
        const entityMap = await loadEntitiesForUuids(
          deps.db,
          params.tenantId,
          params.groupId,
          uniqueMemberList,
        );
        const activeEdges = await loadActiveConnectingEdges(
          deps.db,
          params.tenantId,
          params.groupId,
          uniqueMemberList,
        );

        const entityNameByUuid = new Map<string, string>();
        for (const [uuid, entity] of entityMap.entries()) {
          entityNameByUuid.set(uuid, entity.name);
        }

        const summarized: Array<{
          uuid: string;
          name: string;
          summary: string;
          textSha256: string;
          embedText: string;
        }> = [];

        for (const community of orderedCommunities) {
          const memberSet = new Set(community.memberUuids);
          const members: EntityDetailRow[] = [];
          for (const memberUuid of community.memberUuids) {
            const entity = entityMap.get(memberUuid);
            if (entity) {
              members.push(entity);
            }
          }

          const connectingFacts = activeEdges.filter(
            (edge) => memberSet.has(edge.source_node_uuid) && memberSet.has(edge.target_node_uuid),
          );

          const generated = await generateCommunitySummary(
            deps.extraction,
            members,
            connectingFacts,
            entityNameByUuid,
          );

          const embedText = `${generated.name}\n${generated.summary}`;
          const textSha256 = await sha256Hex(embedText);
          summarized.push({
            uuid: community.uuid,
            name: generated.name,
            summary: generated.summary,
            textSha256,
            embedText,
          });
        }

        const vectors = await deps.embedding.embed(summarized.map((item) => item.embedText));
        const updatedAt = nowFn().toISOString();

        const updateStatements = summarized.map((item) =>
          deps.db
            .prepare(
              `UPDATE communities
                  SET name = ?, summary = ?, text_sha256 = ?, updated_at = ?
                WHERE tenant_id = ?
                  AND uuid = ?
                  AND group_id = ?`,
            )
            .bind(
              item.name,
              item.summary,
              item.textSha256,
              updatedAt,
              params.tenantId,
              item.uuid,
              params.groupId,
            ),
        );

        await deps.db.batch(updateStatements);

        await deps.vectorize.upsertRecords(
          params.tenantId,
          params.groupId,
          summarized.map((item, idx) => ({
            kind: "c" as const,
            uuid: item.uuid,
            values: vectors[idx] ?? [],
          })),
        );

        return { updatedCount: summarized.length };
      },
    );

    summarizedCount += batchRes.updatedCount;
  }

  return {
    tenantId: params.tenantId,
    groupId: params.groupId,
    communityUuids: clusterResult.communityUuids,
    totalCommunities: clusterResult.totalCommunities,
    summarizedCount,
  };
}

export class BuildCommunitiesWorkflow extends WorkflowEntrypoint<AppEnv, BuildCommunitiesParams> {
  override async run(
    event: Readonly<WorkflowEvent<BuildCommunitiesParams>>,
    step: WorkflowStep,
  ): Promise<BuildCommunitiesResult> {
    const params = event.payload;
    assertUtf8MaxBytes(params.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    assertUtf8MaxBytes(params.groupId, "group_id", MAX_IDENTIFIER_BYTES);

    const logger = createLogger({
      component: "BuildCommunitiesWorkflow",
      tenant_id: params.tenantId,
      group_id: params.groupId,
    });
    logger.info("build_communities_workflow_started", {});

    if (!this.env.VECTORIZE && !this.env.TEST_MIGRATIONS) {
      throw new Error("VECTORIZE binding is not configured");
    }

    const tenant = await getTenantById(this.env.DB, params.tenantId);
    const providers = resolveAIProviders(this.env, { tenant });
    const vectorizeBinding = resolveVectorizeBinding({
      binding: this.env.VECTORIZE,
      fallbackMock: getSharedMockVectorize(),
    });
    const vectorize = new TenantVectorizeClient(vectorizeBinding);

    const result = await runBuildCommunitiesPipeline(
      {
        db: this.env.DB,
        vectorize,
        extraction: providers.extraction,
        embedding: providers.embedding,
        step,
      },
      params,
    );
    logger.info("build_communities_workflow_completed", {
      total_communities: result.totalCommunities,
      summarized_count: result.summarizedCount,
    });
    return result;
  }
}
