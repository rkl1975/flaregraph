import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { AppEnv } from "../types/env";

export type WorkflowStubParams = Record<string, unknown>;

export class AddEpisodeWorkflow extends WorkflowEntrypoint<AppEnv, WorkflowStubParams> {
  override async run(
    _event: Readonly<WorkflowEvent<WorkflowStubParams>>,
    _step: WorkflowStep,
  ): Promise<{ status: string }> {
    return { status: "stub" };
  }
}

export class BuildCommunitiesWorkflow extends WorkflowEntrypoint<AppEnv, WorkflowStubParams> {
  override async run(
    _event: Readonly<WorkflowEvent<WorkflowStubParams>>,
    _step: WorkflowStep,
  ): Promise<{ status: string }> {
    return { status: "stub" };
  }
}
