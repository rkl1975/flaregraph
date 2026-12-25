import type { z } from "zod";
import type { AppEnv } from "../../types/env";
import { AIProviderError } from "../errors";
import { parseStructuredOutput, toOpenAIJsonSchema } from "../structured-output";
import {
  assertNonEmptyOptions,
  buildChoiceClassifierPrompt,
  buildChoiceDecision,
  buildChoiceSchema,
  buildYesNoClassifierPrompt,
  buildYesNoDecision,
  YES_NO_SCHEMA,
} from "./shared";
import {
  type ChoiceDecision,
  DEFAULT_DECISION_MAX_OUTPUT_TOKENS,
  type DecideChoiceParams,
  type DecideYesNoParams,
  type DecisionProvider,
  type RerankResult,
  type YesNoDecision,
} from "./types";

export function createWorkersAiDecisionProvider(env: AppEnv): DecisionProvider {
  const model = env.CLOUDFLARE_AI_DECISION_MODEL || "@cf/meta/llama-4-scout-17b-16e-instruct";
  const rerankerModel = env.CLOUDFLARE_AI_RERANKER_MODEL || "@cf/baai/bge-reranker-base";
  const providerName = "workers-ai";

  async function runWorkersAiSchema<T>(params: {
    system: string;
    user: string;
    schema: z.ZodType<T>;
  }): Promise<T> {
    if (!env.AI || typeof env.AI.run !== "function") {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "Workers AI binding (AI) is not configured",
      );
    }

    let result: unknown;
    try {
      result = await env.AI.run(model as "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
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
      });
    } catch (err) {
      if (err instanceof AIProviderError) {
        throw err;
      }
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `Workers AI decision failed: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        { cause: err },
      );
    }

    const rawResponse = (result as { response?: unknown } | null | undefined)?.response;
    return parseStructuredOutput(rawResponse, params.schema, providerName);
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const { system, user } = buildYesNoClassifierPrompt(params);

      const parsed = await runWorkersAiSchema({
        system,
        user,
        schema: YES_NO_SCHEMA,
      });
      return buildYesNoDecision(parsed.yesProbability, providerName);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const schema = buildChoiceSchema(optionKeys);
      const { system, user } = buildChoiceClassifierPrompt(params);

      const parsed = await runWorkersAiSchema({
        system,
        user,
        schema,
      });
      return buildChoiceDecision(parsed.choice, parsed.probabilities, optionKeys, providerName);
    },
    async rerank(query: string, documents: string[]): Promise<RerankResult[]> {
      if (documents.length === 0) {
        return [];
      }
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "Workers AI binding (AI) is not configured",
        );
      }

      let result: unknown;
      try {
        const runAi = env.AI.run as (
          modelName: string,
          inputs: Record<string, unknown>,
        ) => Promise<unknown>;
        result = await runAi(rerankerModel, {
          query,
          contexts: documents.map((text) => ({ text })),
        });
      } catch (err) {
        if (err instanceof AIProviderError) {
          throw err;
        }
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `Workers AI reranker failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          { cause: err },
        );
      }

      const items = (result as { response?: Array<{ id?: unknown; score?: unknown }> } | null)
        ?.response;
      if (!Array.isArray(items)) {
        throw new AIProviderError(
          "invalid_decision_output",
          providerName,
          "Workers AI reranker returned invalid response",
        );
      }

      const mapped: RerankResult[] = [];
      for (const item of items) {
        if (
          typeof item?.id === "number" &&
          Number.isInteger(item.id) &&
          typeof item?.score === "number" &&
          Number.isFinite(item.score)
        ) {
          mapped.push({ index: item.id, score: item.score });
        }
      }
      return mapped.sort((a, b) => b.score - a.score);
    },
  };
}
