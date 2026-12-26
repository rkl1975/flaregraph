import type { z } from "zod";
import {
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../../lib/http";
import type { AppEnv } from "../../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "../errors";
import { buildAllowedAiHosts, safeFetch } from "../ssrf";

const MAX_AI_ERROR_BODY_BYTES = 64 * 1024;
const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;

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
  type DecisionProviderOptions,
  type YesNoDecision,
} from "./types";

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

    const res = await safeFetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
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
        }),
      },
      allowlistedHosts,
      fetchImpl,
      providerName,
    );

    if (!res.ok) {
      const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch((err) =>
        err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
      );
      const errBody = redactConfiguredSecretValues(rawErr, [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `OpenAI decision failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    let payload: unknown;
    try {
      payload = await readResponseJsonWithLimit(res, MAX_AI_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof ResponseBodyTooLargeError) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          "OpenAI decision response exceeded size limit",
          res.status,
          { cause: err },
        );
      }
      throw new AIProviderError(
        "invalid_decision_output",
        providerName,
        "OpenAI decision returned invalid JSON envelope",
        res.status,
        { cause: err },
      );
    }

    const content = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)
      ?.choices?.[0]?.message?.content;

    return parseStructuredOutput(content, params.schema, providerName);
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const { system, user } = buildYesNoClassifierPrompt(params);

      const parsed = await callOpenAISchema({
        system,
        user,
        schemaName: "yes_no_decision",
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

      const parsed = await callOpenAISchema({
        system,
        user,
        schemaName: "choice_decision",
        schema,
      });
      return buildChoiceDecision(parsed.choice, parsed.probabilities, optionKeys, providerName);
    },
  };
}
