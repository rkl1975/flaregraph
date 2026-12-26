import type { z } from "zod";
import type { AppEnv } from "../../types/env";
import { parseStructuredOutput, toOpenAIJsonSchema } from "../structured-output";
import { runWorkersAi } from "../workers-ai";
import { createSchemaDecisionProvider } from "./shared";
import { DEFAULT_DECISION_MAX_OUTPUT_TOKENS, type DecisionProvider } from "./types";

export function createWorkersAiDecisionProvider(env: AppEnv): DecisionProvider {
  const model = env.CLOUDFLARE_AI_DECISION_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const providerName = "workers-ai";

  async function runWorkersAiSchema<T>(params: {
    system: string;
    user: string;
    schemaName: string;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const result = await runWorkersAi(
      env,
      model,
      {
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.user },
        ],
        temperature: 0,
        max_tokens: DEFAULT_DECISION_MAX_OUTPUT_TOKENS,
        response_format: {
          type: "json_schema",
          json_schema: toOpenAIJsonSchema(params.schema),
        },
      },
      "decision",
    );

    const rawResponse = (result as { response?: unknown } | null | undefined)?.response;
    return parseStructuredOutput(rawResponse, params.schema, providerName);
  }

  return createSchemaDecisionProvider(providerName, model, runWorkersAiSchema);
}
