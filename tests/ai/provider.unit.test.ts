import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AIProviderError } from "../../src/ai/errors";
import { resolveAIProviders } from "../../src/ai/provider";
import type { AppEnv } from "../../src/types/env";
import { createMockAIProviders } from "../helpers/ai";
import { makeTestEnv } from "./_fixtures";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/ai/provider: resolveAIProviders precedence & customProviders", () => {
  it("defaults embedding provider to gemini (gemini-embedding-001) when unset", () => {
    const env = {
      GEMINI_API_KEY: ["test", "key"].join("-"),
    } as unknown as AppEnv;

    const bundle = resolveAIProviders(env);
    expect(bundle.embedding.providerName).toBe("gemini");
    expect(bundle.embedding.model).toBe("gemini-embedding-001");
  });

  it("resolves overrides > tenant config > env defaults and supports customProviders", async () => {
    const envWithDefaults = makeTestEnv({
      DEFAULT_EMBEDDING_PROVIDER: "workers-ai",
      DEFAULT_EXTRACTION_PROVIDER: "gemini",
      DEFAULT_DECISION_PROVIDER: "workers-ai",
    });

    // Tenant overrides env defaults
    const tenantBundle = resolveAIProviders(envWithDefaults, {
      tenant: {
        embedding_provider: "openai",
        llm_provider: "openai",
        decision_provider: "gemini",
      },
    });
    expect(tenantBundle.embedding.providerName).toBe("openai");
    expect(tenantBundle.extraction.providerName).toBe("openai");
    expect(tenantBundle.decision.providerName).toBe("gemini");

    // Explicit overrides win over tenant config
    const overrideBundle = resolveAIProviders(envWithDefaults, {
      tenant: {
        embedding_provider: "openai",
        llm_provider: "openai",
        decision_provider: "gemini",
      },
      embeddingProvider: "gemini",
      llmProvider: "workers-ai",
      decisionProvider: "jev",
    });
    expect(overrideBundle.embedding.providerName).toBe("gemini");
    expect(overrideBundle.extraction.providerName).toBe("workers-ai");
    expect(overrideBundle.decision.providerName).toBe("jev");

    // customProviders overrides all configured defaults and tenant config
    const mockBundle = createMockAIProviders();
    const custom = resolveAIProviders(envWithDefaults, { customProviders: mockBundle });
    expect(custom.embedding.providerName).toBe("mock");
    const vectors = await custom.embedding.embed(["hello world"]);
    expect(vectors[0]).toHaveLength(768);

    // Default mock extraction satisfies both EpisodeExtraction and CommunitySummary schemas
    const extractionOut = await mockBundle.extraction.extractStructured({
      system: "extract",
      prompt: "Alice works at Acme",
      schema: z.object({ entities: z.array(z.unknown()), facts: z.array(z.unknown()) }),
      schemaName: "EpisodeExtraction",
    });
    expect(extractionOut).toEqual({ entities: [], facts: [] });

    const communityOut = await mockBundle.extraction.extractStructured({
      system: "summarize",
      prompt: "Entities in community:\n- Alice",
      schema: z.object({
        name: z.string().trim().min(1).max(160),
        summary: z.string().trim().min(1),
      }),
      schemaName: "community_summary",
    });
    expect(communityOut.name.length).toBeGreaterThan(0);
    expect(communityOut.summary.length).toBeGreaterThan(0);
  });

  it("redacts secrets in AIProviderError messages", () => {
    const bearerVal = ["sk", "secret", "12345"].join("-");
    const googVal = ["secret", "abc"].join("_");
    const err = new AIProviderError(
      "provider_request_failed",
      "openai",
      `Auth failed with Bearer ${bearerVal} and x-goog-api-key=${googVal}`,
      401,
    );
    expect(err.message).not.toContain(bearerVal);
    expect(err.message).not.toContain(googVal);
    expect(err.message).toContain("[REDACTED]");
  });
});
