import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { resolveAIProviders } from "../ai/provider";
import { AuthError } from "../auth/types";
import { getTenantById } from "../db/tenants";
import { createLogger } from "../observability/logger";
import type { AppEnv } from "../types/env";
import type { ReembedGraphParams } from "../types/workflows";
import { TenantVectorizeClient } from "../vector/client";
import { type ReembedGraphResult, runReembedGraphPipeline } from "./reembed-graph-pipeline";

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

    if (!this.env.DB) {
      throw new AuthError(503, "server_misconfigured", "DB binding is not configured");
    }
    if (!this.env.VECTORIZE) {
      throw new AuthError(503, "server_misconfigured", "VECTORIZE binding is not configured");
    }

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

    const ai = resolveAIProviders(this.env, { tenant });
    const vectorize = new TenantVectorizeClient(this.env.VECTORIZE);

    const result = await runReembedGraphPipeline(
      {
        db: this.env.DB,
        vectorize,
        embedding: ai.embedding,
        step,
        enqueueContinuation: async (nextParams) => {
          if (!this.env.REEMBED_GRAPH_WORKFLOW) {
            throw new Error("REEMBED_GRAPH_WORKFLOW binding is required for continuation");
          }
          const inst = await this.env.REEMBED_GRAPH_WORKFLOW.create({ params: nextParams });
          return inst.id;
        },
      },
      event.payload,
    );
    logger.info("reembed_workflow_completed", {
      entities: result.entitiesReembedded,
      edges: result.edgesReembedded,
      communities: result.communitiesReembedded,
      total_vectors: result.totalVectors,
      ...(result.continued
        ? { continued: true, continuation_id: result.continuationWorkflowId }
        : {}),
    });
    return result;
  }
}
