import { redactText } from "../observability/logger";
import type { AppEnv } from "../types/env";
import { createDecisionProvider, type DecisionProvider } from "./decisions";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
  EXPECTED_EMBEDDING_DIMENSIONS,
} from "./embeddings";
import { createExtractionProvider, type ExtractionProvider } from "./extraction";

export type AIProviderErrorCode =
  | "ssrf_blocked"
  | "ssrf_redirect_blocked"
  | "invalid_embedding_dimensions"
  | "malformed_structured_output"
  | "invalid_decision_output"
  | "provider_misconfigured"
  | "provider_request_failed"
  | "unsupported_provider";

export class AIProviderError extends Error {
  readonly code: AIProviderErrorCode;
  readonly provider: string;
  readonly status?: number;

  constructor(
    code: AIProviderErrorCode,
    provider: string,
    message: string,
    status?: number,
    options?: ErrorOptions,
  ) {
    super(redactText(message), options);
    this.name = "AIProviderError";
    this.code = code;
    this.provider = provider;
    this.status = status;
  }
}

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

export type TestAIProvidersHook =
  | Partial<AIProviderBundle>
  | ((env: AppEnv) => Partial<AIProviderBundle>);

let globalTestAIProvidersHook: TestAIProvidersHook | null = null;

export function setTestAIProvidersHook(hook: TestAIProvidersHook | null): void {
  globalTestAIProvidersHook = hook;
}

export function getTestAIProvidersHook(): TestAIProvidersHook | null {
  return globalTestAIProvidersHook;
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
  const hookProviders =
    typeof globalTestAIProvidersHook === "function"
      ? globalTestAIProvidersHook(env)
      : (globalTestAIProvidersHook ?? undefined);

  const customEmbedding = overrides?.customProviders?.embedding ?? hookProviders?.embedding;
  const customExtraction = overrides?.customProviders?.extraction ?? hookProviders?.extraction;
  const customDecision = overrides?.customProviders?.decision ?? hookProviders?.decision;

  const embeddingName =
    firstNonEmpty(
      overrides?.embeddingProvider,
      overrides?.tenant?.embedding_provider,
      env.DEFAULT_EMBEDDING_PROVIDER,
    ) ?? "workers-ai";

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
    ) ?? "workers-ai";

  const fetchImpl = overrides?.fetchImpl ?? fetch;

  return {
    embedding: customEmbedding ?? createEmbeddingProvider(embeddingName, env, { fetchImpl }),
    extraction: customExtraction ?? createExtractionProvider(extractionName, env, { fetchImpl }),
    decision: customDecision ?? createDecisionProvider(decisionName, env, { fetchImpl }),
  };
}

function deterministicUnitVector(text: string): number[] {
  const vec = new Array<number>(EXPECTED_EMBEDDING_DIMENSIONS).fill(0);
  let seed = 2166136261;
  for (let i = 0; i < text.length; i++) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
    const idx = Math.abs(seed) % EXPECTED_EMBEDDING_DIMENSIONS;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  if (text.length === 0) {
    vec[0] = 1;
  }
  let normSq = 0;
  for (const val of vec) {
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((val) => val / norm);
}

export function createMockAIProviders(overrides?: Partial<AIProviderBundle>): AIProviderBundle {
  const defaultEmbedding: EmbeddingProvider = {
    providerName: "mock",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => deterministicUnitVector(text));
    },
  };

  const defaultExtraction: ExtractionProvider = {
    providerName: "mock",
    model: "mock-extraction",
    async extractStructured<T>(params: {
      system: string;
      prompt: string;
      schema: import("zod").ZodType<T>;
      schemaName: string;
    }): Promise<T> {
      const candidate = { entities: [], facts: [] };
      const parsed = params.schema.safeParse(candidate);
      if (parsed.success) {
        return parsed.data;
      }
      throw new AIProviderError(
        "malformed_structured_output",
        "mock",
        `Mock extraction provider could not satisfy schema '${params.schemaName}'`,
      );
    },
    async generateText(params: {
      system: string;
      prompt: string;
      maxTokens?: number;
    }): Promise<string> {
      return `Summary: ${params.prompt.slice(0, params.maxTokens ?? 120)}`;
    },
  };

  const defaultDecision: DecisionProvider = {
    providerName: "mock",
    model: "mock-decision",
    async decideYesNo(): Promise<{ answer: boolean; confidence: number; yesProbability: number }> {
      const yesProbability = 0.5;
      return {
        answer: true,
        confidence: 0.5,
        yesProbability,
      };
    },
    async decideChoice<K extends string>(params: {
      input: string;
      instructions: string;
      options: Record<K, string>;
    }): Promise<{ choice: K; confidence: number; probabilities: Record<K, number> }> {
      const keys = Object.keys(params.options) as K[];
      const firstKey = keys[0];
      if (!firstKey) {
        throw new AIProviderError(
          "invalid_decision_output",
          "mock",
          "decideChoice requires at least one option",
        );
      }
      const prob = 1 / keys.length;
      const probabilities = {} as Record<K, number>;
      for (const key of keys) {
        probabilities[key] = prob;
      }
      return {
        choice: firstKey,
        confidence: prob,
        probabilities,
      };
    },
  };

  return {
    embedding: overrides?.embedding ?? defaultEmbedding,
    extraction: overrides?.extraction ?? defaultExtraction,
    decision: overrides?.decision ?? defaultDecision,
  };
}
