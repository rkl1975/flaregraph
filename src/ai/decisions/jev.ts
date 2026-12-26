import { choice, type Fetch, noul, TypeSafeClient } from "@typesafe-ai/sdk";
import { limitResponseBody, ResponseBodyTooLargeError } from "../../lib/http";
import type { AppEnv } from "../../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "../errors";
import { buildAllowedAiHosts, safeFetch } from "../ssrf";

const MAX_JEV_RESPONSE_BYTES = 2 * 1024 * 1024;

import { assertNonEmptyOptions, buildChoiceDecision, buildYesNoDecision } from "./shared";
import type {
  ChoiceDecision,
  DecideChoiceParams,
  DecideYesNoParams,
  DecisionProvider,
  DecisionProviderOptions,
  YesNoDecision,
} from "./types";

function unwrapAIProviderError(err: unknown): AIProviderError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (current instanceof AIProviderError) {
      return current;
    }
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

export function createJevDecisionProvider(
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const model = env.JEV_DECISION_MODEL || "jev-latest";
  const providerName = "jev";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  function createClient(): TypeSafeClient {
    const apiKey = env.TYPESAFE_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "TYPESAFE_API_KEY is not configured",
      );
    }

    const ssrfGuardedFetch: Fetch = async (input, init) => {
      const res = await safeFetch(input, init, allowlistedHosts, fetchImpl, providerName);
      try {
        return limitResponseBody(res, MAX_JEV_RESPONSE_BYTES);
      } catch (err) {
        if (err instanceof ResponseBodyTooLargeError) {
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            "Jev decision response exceeded size limit",
            res.status,
            { cause: err },
          );
        }
        throw err;
      }
    };

    return new TypeSafeClient({
      apiKey,
      fetch: ssrfGuardedFetch,
      compression: false,
      retry: { maxRetries: 0 },
      logLevel: "off",
    });
  }

  function throwJevProviderError(err: unknown, label: string): never {
    const aiErr = unwrapAIProviderError(err);
    if (aiErr) {
      throw aiErr;
    }
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : undefined;
    throw new AIProviderError(
      "provider_request_failed",
      providerName,
      redactConfiguredSecretValues(
        `${label}: ${err instanceof Error ? err.message : String(err)}`,
        [env.TYPESAFE_API_KEY],
      ),
      status,
      { cause: err },
    );
  }

  return {
    providerName,
    model,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      const client = createClient();
      const criteria =
        params.trueCriteria !== undefined || params.falseCriteria !== undefined
          ? {
              ...(params.trueCriteria !== undefined ? { true: params.trueCriteria } : {}),
              ...(params.falseCriteria !== undefined ? { false: params.falseCriteria } : {}),
            }
          : undefined;

      try {
        const res = await client.systemOne({
          model,
          state: { input: params.input },
          questions: {
            q: noul(params.instructions, criteria),
          },
        });
        return buildYesNoDecision(res.answers.q.noul, providerName);
      } catch (err) {
        throwJevProviderError(err, "Jev decision failed");
      }
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      const optionKeys = assertNonEmptyOptions(params.options, providerName);
      const client = createClient();

      try {
        const res = await client.systemOne({
          model,
          state: { input: params.input },
          questions: {
            q: choice(params.instructions, params.options),
          },
        });
        return buildChoiceDecision(
          res.answers.q.choice,
          res.answers.q.probabilities,
          optionKeys,
          providerName,
        );
      } catch (err) {
        throwJevProviderError(err, "Jev choice decision failed");
      }
    },
  };
}
