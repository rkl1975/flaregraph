import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { type AIProviderBundle, resolveAIProviders } from "../ai/provider";
import { assertUtf8MaxBytes } from "../auth/scopes";
import { AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { getTenantById } from "../db/tenants";
import type { TenantRecord } from "../db/types";
import { createLogger } from "../observability/logger";
import type { AppEnv } from "../types/env";
import type { BuildCommunitiesParams } from "../types/workflows";
import { TenantVectorizeClient } from "../vector/client";
import {
  type BuildCommunitiesResult,
  runBuildCommunitiesPipeline,
} from "./build-communities-pipeline";

export class BuildCommunitiesWorkflow extends WorkflowEntrypoint<AppEnv, BuildCommunitiesParams> {
  protected resolveProviders(tenant: TenantRecord | null): AIProviderBundle {
    return resolveAIProviders(this.env, { tenant });
  }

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

    if (!this.env.DB) {
      throw new AuthError(503, "server_misconfigured", "DB binding is not configured");
    }
    if (!this.env.VECTORIZE) {
      throw new AuthError(503, "server_misconfigured", "VECTORIZE binding is not configured");
    }

    const tenant = await getTenantById(this.env.DB, params.tenantId);
    const providers = this.resolveProviders(tenant);
    const vectorize = new TenantVectorizeClient(this.env.VECTORIZE);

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
