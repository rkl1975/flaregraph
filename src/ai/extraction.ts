import type { AppEnv } from "../types/env";
import { AIProviderError } from "./errors";
import { createGeminiExtractionProvider } from "./extraction/gemini";
import {
  createOpenAICompatExtractionProvider,
  createOpenAIExtractionProvider,
} from "./extraction/openai";
import type { ExtractionProvider, ExtractionProviderOptions } from "./extraction/types";
import { createWorkersAiExtractionProvider } from "./extraction/workers-ai";

export type * from "./extraction/types";

export function createExtractionProvider(
  providerName: string,
  env: AppEnv,
  options?: ExtractionProviderOptions,
): ExtractionProvider {
  const normalized = providerName.trim().toLowerCase();
  switch (normalized) {
    case "gemini":
      return createGeminiExtractionProvider(env, options);
    case "openai":
      return createOpenAIExtractionProvider(env, options);
    case "workers-ai":
      return createWorkersAiExtractionProvider(env);
    case "openai-compat":
      return createOpenAICompatExtractionProvider(env, options);
    default:
      throw new AIProviderError(
        "unsupported_provider",
        providerName,
        `Unsupported extraction provider '${providerName}'`,
      );
  }
}
