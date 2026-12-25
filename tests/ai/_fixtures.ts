import { vi } from "vitest";
import { EXPECTED_EMBEDDING_DIMENSIONS } from "../../src/ai/embeddings";
import type { AppEnv } from "../../src/types/env";

export function makeTestEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    DEFAULT_EMBEDDING_PROVIDER: "workers-ai",
    DEFAULT_EXTRACTION_PROVIDER: "gemini",
    DEFAULT_DECISION_PROVIDER: "workers-ai",
    GEMINI_API_KEY: ["test", "gemini", "secret", "key", "xyz"].join("-"),
    OPENAI_API_KEY: ["test", "openai", "secret", "key", "xyz"].join("-"),
    TYPESAFE_API_KEY: ["test", "typesafe", "secret", "key", "xyz"].join("-"),
    OPENAI_COMPAT_API_KEY: ["test", "compat", "secret", "key", "xyz"].join("-"),
    OPENAI_COMPAT_BASE_URL: "",
    OPENAI_COMPAT_MODEL: "",
    ALLOWED_AI_HOSTS: "",
    ...overrides,
  } as AppEnv;
}

export function makeVector(seed = 0.01, dims = EXPECTED_EMBEDDING_DIMENSIONS): number[] {
  return Array.from({ length: dims }, (_, i) => Number((seed + (i % 7) * 0.001).toFixed(6)));
}

export function makeMockAiBinding(
  handler: (model: string, input: Record<string, unknown>) => Promise<unknown> | unknown,
): Ai {
  return {
    run: vi.fn(async (model: string, input: Record<string, unknown>) => handler(model, input)),
  } as unknown as Ai;
}
