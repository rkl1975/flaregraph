import type { AppEnv } from "../../types/env";
import { AIProviderError } from "../errors";
import { postProviderJson } from "../http";
import { buildAllowedAiHosts } from "../ssrf";

import { assertNonEmptyOptions, buildChoiceDecision, buildYesNoDecision } from "./shared";
import type {
  ChoiceDecision,
  DecideChoiceParams,
  DecideYesNoParams,
  DecisionProvider,
  DecisionProviderOptions,
  YesNoDecision,
} from "./types";

const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;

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

    return postProviderJson({
      url: "https://generativelanguage.googleapis.com/v1beta/decisions",
      headers: { "x-goog-api-key": apiKey },
      body,
      providerName,
      label: "Gemini decisions",
      secrets: [apiKey],
      maxResponseBytes: MAX_AI_RESPONSE_BYTES,
      invalidJsonCode: "invalid_decision_output",
      allowlistedHosts,
      fetchImpl,
    });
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
