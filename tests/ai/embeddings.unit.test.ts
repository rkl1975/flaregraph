import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXPECTED_EMBEDDING_DIMENSIONS,
  MAX_EMBEDDING_BATCH_SIZE,
  MAX_EMBEDDING_CHARS,
  MAX_EMBEDDING_TOKENS,
  truncateEmbeddingInput,
} from "../../src/ai/embeddings";
import { resolveAIProviders } from "../../src/ai/provider";
import { makeMockAiBinding, makeTestEnv, makeVector } from "./_fixtures";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/ai/embeddings: EmbeddingProvider adapters (768-dim contract)", () => {
  it("truncates inputs to <= 512 tokens and <= 1800 chars", () => {
    const manyTokens = Array.from({ length: 650 }, (_, i) => `t${i}`).join(" ");
    const truncatedTokens = truncateEmbeddingInput(manyTokens);
    expect(truncatedTokens.trim().split(/\s+/).length).toBeLessThanOrEqual(MAX_EMBEDDING_TOKENS);
    expect(truncatedTokens.length).toBeLessThanOrEqual(MAX_EMBEDDING_CHARS);

    const longToken = "a".repeat(3000);
    const truncatedChars = truncateEmbeddingInput(longToken);
    expect(truncatedChars.length).toBe(MAX_EMBEDDING_CHARS);
  });

  it("supports workers-ai embeddings with <= 100 batching, truncation, and 768-dim validation", async () => {
    const batchesSeen: string[][] = [];
    const aiBinding = makeMockAiBinding((_model, input) => {
      const batch = input.text as string[];
      batchesSeen.push(batch);
      return {
        data: batch.map((_, idx) => makeVector(idx * 0.001)),
      };
    });

    const bundle = resolveAIProviders(makeTestEnv({ AI: aiBinding }), {
      embeddingProvider: "workers-ai",
    });

    expect(bundle.embedding.providerName).toBe("workers-ai");
    expect(bundle.embedding.model).toBe("@cf/baai/bge-base-en-v1.5");

    const inputs = Array.from({ length: 205 }, (_, i) =>
      i === 0 ? Array.from({ length: 600 }, () => "word").join(" ") : `doc-${i}`,
    );
    const vectors = await bundle.embedding.embed(inputs);

    expect(vectors).toHaveLength(205);
    expect(batchesSeen.map((b) => b.length)).toEqual([
      MAX_EMBEDDING_BATCH_SIZE,
      MAX_EMBEDDING_BATCH_SIZE,
      5,
    ]);
    expect(batchesSeen[0]?.[0]?.split(/\s+/).length).toBeLessThanOrEqual(MAX_EMBEDDING_TOKENS);
    expect(batchesSeen[0]?.[0]?.length).toBeLessThanOrEqual(MAX_EMBEDDING_CHARS);
    for (const vec of vectors) {
      expect(vec).toHaveLength(EXPECTED_EMBEDDING_DIMENSIONS);
    }

    // Wrong dimension fails with invalid_embedding_dimensions
    const badAi = makeMockAiBinding(() => ({
      data: [makeVector(0.1, 384)],
    }));
    const badBundle = resolveAIProviders(makeTestEnv({ AI: badAi }), {
      embeddingProvider: "workers-ai",
    });
    await expect(badBundle.embedding.embed(["hello"])).rejects.toMatchObject({
      code: "invalid_embedding_dimensions",
      provider: "workers-ai",
    });
  });

  it("supports gemini embeddings via x-goog-api-key (never ?key=), outputDimensionality=768, and validates non-finite/wrong-dim", async () => {
    const env = makeTestEnv();
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).not.toContain("?key=");
      expect(urlStr).toContain(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe(env.GEMINI_API_KEY);
      expect(init?.redirect).toBe("manual");

      const body = JSON.parse(String(init?.body)) as {
        requests: Array<{ outputDimensionality: number }>;
      };
      expect(body.requests.every((r) => r.outputDimensionality === 768)).toBe(true);

      return new Response(
        JSON.stringify({
          embeddings: body.requests.map((_, idx) => ({ values: makeVector(0.02 + idx * 0.001) })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const bundle = resolveAIProviders(env, {
      embeddingProvider: "gemini",
      fetchImpl: fetchMock,
    });
    const vectors = await bundle.embedding.embed(["alpha", "beta"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(768);

    // Non-finite value triggers invalid_embedding_dimensions
    const nanFetch = vi.fn<typeof fetch>(async () => {
      const vec = makeVector(0.1);
      vec[0] = null as unknown as number;
      return new Response(JSON.stringify({ embeddings: [{ values: vec }] }), { status: 200 });
    });
    const badBundle = resolveAIProviders(env, {
      embeddingProvider: "gemini",
      fetchImpl: nanFetch,
    });
    await expect(badBundle.embedding.embed(["alpha"])).rejects.toMatchObject({
      code: "invalid_embedding_dimensions",
      provider: "gemini",
    });
  });

  it("supports openai embeddings with dimensions=768 and batching", async () => {
    const env = makeTestEnv();
    const calls: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/embeddings");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${env.OPENAI_API_KEY}`);
      const body = JSON.parse(String(init?.body)) as { input: string[]; dimensions: number };
      expect(body.dimensions).toBe(768);
      calls.push(body.input.length);
      return new Response(
        JSON.stringify({
          data: body.input
            .map((_, idx) => ({ index: idx, embedding: makeVector(0.03 + idx * 0.001) }))
            .reverse(),
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(env, {
      embeddingProvider: "openai",
      fetchImpl: fetchMock,
    });
    const vectors = await bundle.embedding.embed(
      Array.from({ length: 120 }, (_, i) => `item-${i}`),
    );
    expect(calls).toEqual([100, 20]);
    expect(vectors).toHaveLength(120);
    expect(vectors[0]?.[0]).toBeCloseTo(0.03, 6);

    const wrongDimFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: makeVector(0.1, 1536) }] }), {
          status: 200,
        }),
    );
    const badBundle = resolveAIProviders(env, {
      embeddingProvider: "openai",
      fetchImpl: wrongDimFetch,
    });
    await expect(badBundle.embedding.embed(["one"])).rejects.toMatchObject({
      code: "invalid_embedding_dimensions",
      provider: "openai",
    });
  });
});
