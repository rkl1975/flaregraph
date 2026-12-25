import type {
  ChoiceDecision,
  DecideChoiceParams,
  DecideYesNoParams,
  DecisionProvider,
  RerankResult,
  YesNoDecision,
} from "../../src/ai/decisions";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import { AIProviderError } from "../../src/ai/errors";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import { makeDeterministicVector } from "./vectors";

export function createMockAIProviders(overrides?: Partial<AIProviderBundle>): AIProviderBundle {
  const defaultEmbedding: EmbeddingProvider = {
    providerName: "mock",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => makeDeterministicVector(text));
    },
  };

  const defaultExtraction: ExtractionProvider = {
    providerName: "mock",
    model: "mock-extraction",
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      const trimmedPrompt = params.prompt.trim();
      const candidates: unknown[] = [
        { entities: [], facts: [] },
        {
          name: "Mock Community",
          summary:
            trimmedPrompt.length > 0
              ? `Summary: ${trimmedPrompt.slice(0, 120)}`
              : "Mock community summary",
        },
      ];
      for (const candidate of candidates) {
        const parsed = params.schema.safeParse(candidate);
        if (parsed.success) {
          return parsed.data;
        }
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
    async decideYesNo(): Promise<YesNoDecision> {
      const yesProbability = 0.5;
      return {
        answer: true,
        confidence: 0.5,
        yesProbability,
      };
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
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

export interface MockEmbeddingProviderOptions {
  providerName?: string;
  model?: string;
  /** Exact text -> 768-dim vector lookup map. */
  vectors?: Record<string, number[]>;
  /** Fallback vector when `vectors` does not contain a text (defaults to `makeDeterministicVector(text)`). */
  fallbackVector?: number[];
  /** Custom embed implementation taking precedence over `vectors` / deterministic fallback. */
  embed?: (texts: string[]) => Promise<number[][]> | number[][];
}

export interface RecordedMockEmbeddingProvider extends EmbeddingProvider {
  readonly calls: string[][];
}

export function createMockEmbeddingProvider(
  options: MockEmbeddingProviderOptions = {},
): RecordedMockEmbeddingProvider {
  const calls: string[][] = [];

  return {
    providerName: options.providerName ?? "mock-embed",
    model: options.model ?? "mock-768",
    calls,
    async embed(texts: string[]): Promise<number[][]> {
      calls.push([...texts]);
      if (options.embed) {
        return await options.embed(texts);
      }
      return texts.map((text) => {
        if (options.vectors && Object.hasOwn(options.vectors, text)) {
          const mapped = options.vectors[text];
          if (mapped) {
            return [...mapped];
          }
        }
        if (options.fallbackVector) {
          return [...options.fallbackVector];
        }
        return makeDeterministicVector(text);
      });
    },
  };
}

export interface MockExtractionProviderOptions {
  providerName?: string;
  model?: string;
  extractStructured?: <T>(params: ExtractStructuredParams<T>) => Promise<T> | T;
  generateText?: (params: {
    system: string;
    prompt: string;
    maxTokens?: number;
  }) => Promise<string> | string;
}

export interface RecordedMockExtractionProvider extends ExtractionProvider {
  readonly structuredCalls: Array<{ schemaName: string; system: string; prompt: string }>;
  readonly textCalls: Array<{ system: string; prompt: string; maxTokens?: number }>;
}

export function createMockExtractionProvider(
  options: MockExtractionProviderOptions = {},
): RecordedMockExtractionProvider {
  const defaults = createMockAIProviders().extraction;
  const structuredCalls: Array<{ schemaName: string; system: string; prompt: string }> = [];
  const textCalls: Array<{ system: string; prompt: string; maxTokens?: number }> = [];

  return {
    providerName: options.providerName ?? "mock-extract",
    model: options.model ?? "mock-extraction",
    structuredCalls,
    textCalls,
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      structuredCalls.push({
        schemaName: params.schemaName,
        system: params.system,
        prompt: params.prompt,
      });
      if (options.extractStructured) {
        return await options.extractStructured(params);
      }
      return defaults.extractStructured(params);
    },
    async generateText(params: {
      system: string;
      prompt: string;
      maxTokens?: number;
    }): Promise<string> {
      textCalls.push({
        system: params.system,
        prompt: params.prompt,
        maxTokens: params.maxTokens,
      });
      if (options.generateText) {
        return await options.generateText(params);
      }
      return defaults.generateText(params);
    },
  };
}

export interface MockDecisionProviderOptions {
  providerName?: string;
  model?: string;
  defaultYesNo?: YesNoDecision;
  decideYesNo?: (params: DecideYesNoParams) => Promise<YesNoDecision> | YesNoDecision;
  decideChoice?: <K extends string>(
    params: DecideChoiceParams<K>,
  ) => Promise<ChoiceDecision<K>> | ChoiceDecision<K>;
  rerank?: (query: string, documents: string[]) => Promise<RerankResult[]> | RerankResult[];
}

export interface RecordedMockDecisionProvider extends DecisionProvider {
  readonly yesNoCalls: DecideYesNoParams[];
  readonly choiceCalls: Array<DecideChoiceParams<string>>;
}

export function createMockDecisionProvider(
  options: MockDecisionProviderOptions = {},
): RecordedMockDecisionProvider {
  const defaults = createMockAIProviders().decision;
  const yesNoCalls: DecideYesNoParams[] = [];
  const choiceCalls: Array<DecideChoiceParams<string>> = [];

  const provider: RecordedMockDecisionProvider = {
    providerName: options.providerName ?? "mock-decision",
    model: options.model ?? "mock-decision",
    yesNoCalls,
    choiceCalls,
    async decideYesNo(params: DecideYesNoParams): Promise<YesNoDecision> {
      yesNoCalls.push(params);
      if (options.decideYesNo) {
        return await options.decideYesNo(params);
      }
      if (options.defaultYesNo) {
        return { ...options.defaultYesNo };
      }
      return defaults.decideYesNo(params);
    },
    async decideChoice<K extends string>(
      params: DecideChoiceParams<K>,
    ): Promise<ChoiceDecision<K>> {
      choiceCalls.push(params as DecideChoiceParams<string>);
      if (options.decideChoice) {
        return await options.decideChoice(params);
      }
      return defaults.decideChoice(params);
    },
  };

  if (options.rerank) {
    const rerankFn = options.rerank;
    provider.rerank = async (query: string, documents: string[]) => rerankFn(query, documents);
  }

  return provider;
}

export interface TestAIProvidersOptions {
  embedding?: EmbeddingProvider | MockEmbeddingProviderOptions;
  extraction?: ExtractionProvider | MockExtractionProviderOptions;
  decision?: DecisionProvider | MockDecisionProviderOptions;
}

function isEmbeddingProvider(
  value: EmbeddingProvider | MockEmbeddingProviderOptions | undefined,
): value is EmbeddingProvider {
  return (
    value !== undefined &&
    "embed" in value &&
    typeof value.embed === "function" &&
    "providerName" in value &&
    "model" in value
  );
}

function isExtractionProvider(
  value: ExtractionProvider | MockExtractionProviderOptions | undefined,
): value is ExtractionProvider {
  return (
    value !== undefined &&
    "extractStructured" in value &&
    typeof value.extractStructured === "function" &&
    "generateText" in value &&
    typeof value.generateText === "function" &&
    "providerName" in value &&
    "model" in value
  );
}

function isDecisionProvider(
  value: DecisionProvider | MockDecisionProviderOptions | undefined,
): value is DecisionProvider {
  return (
    value !== undefined &&
    "decideYesNo" in value &&
    typeof value.decideYesNo === "function" &&
    "decideChoice" in value &&
    typeof value.decideChoice === "function" &&
    "providerName" in value &&
    "model" in value
  );
}

/**
 * Builds a deterministic `AIProviderBundle` wrapping `createMockAIProviders`.
 * Each slot accepts either a full provider instance or a mock builder options object.
 */
export function createTestAIProviders(options: TestAIProvidersOptions = {}): AIProviderBundle {
  const embedding = isEmbeddingProvider(options.embedding)
    ? options.embedding
    : options.embedding
      ? createMockEmbeddingProvider(options.embedding)
      : createMockEmbeddingProvider();

  const extraction = isExtractionProvider(options.extraction)
    ? options.extraction
    : options.extraction
      ? createMockExtractionProvider(options.extraction)
      : createMockExtractionProvider();

  const decision = isDecisionProvider(options.decision)
    ? options.decision
    : options.decision
      ? createMockDecisionProvider(options.decision)
      : createMockDecisionProvider();

  return createMockAIProviders({
    embedding,
    extraction,
    decision,
  });
}
