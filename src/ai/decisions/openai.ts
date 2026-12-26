import type { z } from "zod";
import type { AppEnv } from "../../types/env";
import { AIProviderError } from "../errors";
import { postProviderJson } from "../http";
import { buildAllowedAiHosts } from "../ssrf";

import { parseStructuredOutput, toOpenAIJsonSchema } from "../structured-output";
import { createSchemaDecisionProvider } from "./shared";
import {
  DEFAULT_DECISION_MAX_OUTPUT_TOKENS,
  type DecisionProvider,
  type DecisionProviderOptions,
} from "./types";

const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;

export function createOpenAIDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.OPENAI_DECISION_MODEL || "gpt-5-mini";
  const providerName = "openai";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  async function callOpenAISchema<T>(params: {
    system: string;
    user: string;
    schemaName: string;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "OPENAI_API_KEY is not configured",
      );
    }

    const payload = await postProviderJson({
      url: "https://api.openai.com/v1/chat/completions",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model,
        max_completion_tokens: Math.max(DEFAULT_DECISION_MAX_OUTPUT_TOKENS, 1024),
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.user },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: params.schemaName,
            strict: true,
            schema: toOpenAIJsonSchema(params.schema),
          },
        },
      },
      providerName,
      label: "OpenAI decision",
      secrets: [apiKey],
      maxResponseBytes: MAX_AI_RESPONSE_BYTES,
      invalidJsonCode: "invalid_decision_output",
      allowlistedHosts,
      fetchImpl,
    });
    const content = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)
      ?.choices?.[0]?.message?.content;

    return parseStructuredOutput(content, params.schema, providerName);
  }

  return createSchemaDecisionProvider(providerName, model, callOpenAISchema);
}
