import type { AppEnv } from "../types/env";
import { createDecisionProvider, type DecisionProvider } from "./decisions";
import { createEmbeddingProvider, type EmbeddingProvider } from "./embeddings";
import { AIProviderError } from "./errors";
import { createExtractionProvider, type ExtractionProvider } from "./extraction";

export { AIProviderError };

export interface AIProviderBundle {
  embedding: EmbeddingProvider;
  extraction: ExtractionProvider;
  decision: DecisionProvider;
}

export interface TenantAIProviderConfig {
  llm_provider?: string | null;
  embedding_provider?: string | null;
  decision_provider?: string | null;
}

export interface ResolveAIProvidersOverrides {
  llmProvider?: string | null;
  extractionProvider?: string | null;
  embeddingProvider?: string | null;
  decisionProvider?: string | null;
  tenant?: TenantAIProviderConfig | null;
  fetchImpl?: typeof fetch;
  customProviders?: Partial<AIProviderBundle>;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function resolveAIProviders(
  env: AppEnv,
  overrides?: ResolveAIProvidersOverrides,
): AIProviderBundle {
  const customEmbedding = overrides?.customProviders?.embedding;
  const customExtraction = overrides?.customProviders?.extraction;
  const customDecision = overrides?.customProviders?.decision;

  const embeddingName =
    firstNonEmpty(
      overrides?.embeddingProvider,
      overrides?.tenant?.embedding_provider,
      env.DEFAULT_EMBEDDING_PROVIDER,
    ) ?? "gemini";

  const extractionName =
    firstNonEmpty(
      overrides?.extractionProvider,
      overrides?.llmProvider,
      overrides?.tenant?.llm_provider,
      env.DEFAULT_EXTRACTION_PROVIDER,
    ) ?? "gemini";

  const decisionName =
    firstNonEmpty(
      overrides?.decisionProvider,
      overrides?.tenant?.decision_provider,
      env.DEFAULT_DECISION_PROVIDER,
    ) ?? "gemini";

  const fetchImpl = overrides?.fetchImpl ?? fetch;

  return {
    embedding: customEmbedding ?? createEmbeddingProvider(embeddingName, env, { fetchImpl }),
    extraction: customExtraction ?? createExtractionProvider(extractionName, env, { fetchImpl }),
    decision: customDecision ?? createDecisionProvider(decisionName, env, { fetchImpl }),
  };
}
