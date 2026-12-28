import type { EmbeddingProvider } from "../ai/embeddings";
import type { ExtractionProvider } from "../ai/extraction";
import { assertUtf8MaxBytes } from "../auth/scopes";
import { MAX_IDENTIFIER_BYTES } from "../auth/types";
import { chunkArray } from "../lib/collections";
import { ServiceError } from "../services/errors";
import type { BuildCommunitiesParams, WorkflowStepLike } from "../types/workflows";
import type { TenantVectorizeClient } from "../vector/client";
import {
  type ClusterGraphResult,
  executeClusterGraphStep,
  executePruneReplacedCommunitiesStep,
  executeSummarizeCommunityBatchStep,
  MAX_COMMUNITIES_PER_BUILD,
  MAX_COMMUNITY_BUILD_ACTIVE_EDGES,
  MAX_COMMUNITY_BUILD_ENTITIES,
  type PruneReplacedCommunitiesResult,
  type SummarizeCommunityBatchResult,
} from "./build-communities-steps";

export const COMMUNITY_SUMMARIZE_BATCH_SIZE = 5;

export type BuildCommunitiesResult = {
  tenantId: string;
  groupId: string;
  communityUuids: string[];
  totalCommunities: number;
  summarizedCount: number;
};

export interface BuildCommunitiesPipelineDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  extraction: ExtractionProvider;
  embedding: EmbeddingProvider;
  step: WorkflowStepLike;
  now?: () => Date;
}

export function communityBuildTooLargeError(
  limit: "entities" | "active_edges" | "communities",
): ServiceError {
  const max =
    limit === "entities"
      ? MAX_COMMUNITY_BUILD_ENTITIES
      : limit === "active_edges"
        ? MAX_COMMUNITY_BUILD_ACTIVE_EDGES
        : MAX_COMMUNITIES_PER_BUILD;
  const label =
    limit === "entities"
      ? "entities"
      : limit === "active_edges"
        ? "active edges"
        : "existing communities";
  return new ServiceError(
    413,
    "community_build_too_large",
    `Group exceeds the community build limit of ${max} ${label}`,
    { limit, max },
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
    (): Promise<ClusterGraphResult> => executeClusterGraphStep(deps.db, deps.vectorize, params),
  );

  // Thrown outside step.do so oversized groups fail once instead of retrying (SEC-002).
  if (clusterResult.limitExceeded !== undefined) {
    throw communityBuildTooLargeError(clusterResult.limitExceeded);
  }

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
  const batches = chunkArray(clusterResult.clusters, COMMUNITY_SUMMARIZE_BATCH_SIZE);

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batchClusters = batches[batchIdx] ?? [];
    if (batchClusters.length === 0) {
      continue;
    }

    const batchRes = await deps.step.do(
      `summarize-community-batch-${batchIdx}`,
      (): Promise<SummarizeCommunityBatchResult> =>
        executeSummarizeCommunityBatchStep(deps, params, batchClusters, nowFn),
    );

    summarizedCount += batchRes.updatedCount;
  }

  if (clusterResult.previousCommunityUuids.length > 0) {
    await deps.step.do(
      "prune-replaced-communities",
      (): Promise<PruneReplacedCommunitiesResult> =>
        executePruneReplacedCommunitiesStep(
          deps.db,
          deps.vectorize,
          params,
          clusterResult.previousCommunityUuids,
        ),
    );
  }

  return {
    tenantId: params.tenantId,
    groupId: params.groupId,
    communityUuids: clusterResult.communityUuids,
    totalCommunities: clusterResult.totalCommunities,
    summarizedCount,
  };
}
