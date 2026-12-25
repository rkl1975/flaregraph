import type { AppEnv } from "../types/env";
import { createGeminiDecisionProvider } from "./decisions/gemini";
import { createJevDecisionProvider } from "./decisions/jev";
import { createOpenAIDecisionProvider } from "./decisions/openai";
import type { DecisionProvider, DecisionProviderOptions } from "./decisions/types";
import { createWorkersAiDecisionProvider } from "./decisions/workers-ai";
import { AIProviderError } from "./errors";

export type * from "./decisions/types";

export function createDecisionProvider(
  providerName: string,
  env: AppEnv,
  options?: DecisionProviderOptions,
): DecisionProvider {
  const normalized = providerName.trim().toLowerCase();
  switch (normalized) {
    case "jev":
      return createJevDecisionProvider(env, options);
    case "workers-ai":
      return createWorkersAiDecisionProvider(env);
    case "gemini":
      return createGeminiDecisionProvider(env, options);
    case "openai":
      return createOpenAIDecisionProvider(env, options);
    default:
      throw new AIProviderError(
        "unsupported_provider",
        providerName,
        `Unsupported decision provider '${providerName}'`,
      );
  }
}
