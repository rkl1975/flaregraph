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

import { assertNonEmptyOptions, buildChoiceDecision, buildYesNoDecision } from "./shared";
import type {
  ChoiceDecision,
  DecideChoiceParams,
  DecideYesNoParams,
  DecisionProvider,
  DecisionProviderOptions,
  YesNoDecision,
} from "./types";

export function createGeminiDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.GEMINI_DECISION_MODEL || "gemini-decision-2";
  const providerName = "gemini";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  async function callDecisionsApi(body: Record<string, unknown>): Promise<unknown> {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "GEMINI_API_KEY is not configured",
      );
    }

    const res = await safeFetch(
      "https://generativelanguage.googleapis.com/v1beta/decisions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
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
        `Gemini decisions failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    try {
      return await readResponseJsonWithLimit(res, MAX_AI_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof ResponseBodyTooLargeError) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          "Gemini decisions response exceeded size limit",
          res.status,
          { cause: err },
        );
      }
      throw new AIProviderError(
        "invalid_decision_output",
        providerName,
        "Gemini decisions returned invalid JSON",
        res.status,
        { cause: err },
      );
    }
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const criteria: Record<string, string> = {};
      if (params.trueCriteria !== undefined) {
        criteria.true_description = params.trueCriteria;
      }
      if (params.falseCriteria !== undefined) {
        criteria.false_description = params.falseCriteria;
      }

      const question: Record<string, unknown> = {
        type: "noul",
        instructions: params.instructions,
      };
      if (Object.keys(criteria).length > 0) {
        question.criteria = criteria;
      }

      const payload = await callDecisionsApi({
        model,
        input: params.input,
        questions: { q: question },
      });

      const noulScore = (payload as { answers?: { q?: { noul?: unknown } } } | null)?.answers?.q
        ?.noul;
      return buildYesNoDecision(noulScore, providerName);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const payload = await callDecisionsApi({
        model,
        input: params.input,
        questions: {
          q: {
            type: "choice",
            instructions: params.instructions,
            criteria: params.options,
          },
        },
      });

      const answer = (
        payload as {
          answers?: { q?: { choice?: unknown; probabilities?: unknown } };
        } | null
      )?.answers?.q;

      return buildChoiceDecision(answer?.choice, answer?.probabilities, optionKeys, providerName);
    },
  };
}
