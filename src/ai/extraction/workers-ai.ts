import type { AppEnv } from "../../types/env";
import { AIProviderError } from "../errors";
import { parseStructuredOutput, toOpenAIJsonSchema } from "../structured-output";
import { runWorkersAi } from "../workers-ai";
import {
  DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
  DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
  type ExtractionProvider,
  type ExtractStructuredParams,
  type GenerateTextParams,
} from "./types";

export function createWorkersAiExtractionProvider(env: AppEnv): ExtractionProvider {
  const model = env.CLOUDFLARE_AI_EXTRACTION_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const providerName = "workers-ai";

  return {
    providerName,
    model,
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      const result = await runWorkersAi(
        env,
        model,
        {
          messages: [
            { role: "system", content: params.system },
            { role: "user", content: params.prompt },
          ],
          temperature: 0,
          max_tokens: params.maxTokens ?? DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
          response_format: {
            type: "json_schema",
            json_schema: toOpenAIJsonSchema(params.schema),
          },
        },
        "extraction",
      );

      const rawResponse = (result as { response?: unknown } | null | undefined)?.response;
      return parseStructuredOutput(rawResponse, params.schema, providerName);
    },
    async generateText(params: GenerateTextParams): Promise<string> {
      const result = await runWorkersAi(
        env,
        model,
        {
          messages: [
            { role: "system", content: params.system },
            { role: "user", content: params.prompt },
          ],
          max_tokens: params.maxTokens ?? DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
        },
        "text generation",
      );

      const text = (result as { response?: unknown } | null | undefined)?.response;
      if (typeof text !== "string" || text.trim().length === 0) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          "Workers AI returned empty text response",
        );
      }
      return text.trim();
    },
  };
}
