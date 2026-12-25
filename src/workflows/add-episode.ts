import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { AppEnv } from "../types/env";
import type { AddEpisodeParams } from "../types/workflows";
import { type AddEpisodeResult, runAddEpisodePipeline } from "./add-episode-pipeline";

export class AddEpisodeWorkflow extends WorkflowEntrypoint<AppEnv, AddEpisodeParams> {
  override async run(
    event: Readonly<WorkflowEvent<AddEpisodeParams>>,
    step: WorkflowStep,
  ): Promise<AddEpisodeResult> {
    return runAddEpisodePipeline(event.payload, step, this.env, {
      workflowId: event.instanceId,
      createNonRetryableError: (message, name) => new NonRetryableError(message, name),
    });
  }
}
