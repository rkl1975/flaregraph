import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  EXPECTED_EMBEDDING_DIMENSIONS,
  MAX_EMBEDDING_BATCH_SIZE,
  MAX_EMBEDDING_CHARS,
  MAX_EMBEDDING_TOKENS,
  truncateEmbeddingInput,
} from "../../src/ai/embeddings";
import { AIProviderError, resolveAIProviders } from "../../src/ai/provider";
import { assertSafeExternalUrl, buildAllowedAiHosts, safeFetch } from "../../src/ai/ssrf";
import type { AppEnv } from "../../src/types/env";
import { createMockAIProviders } from "../helpers/ai";

function makeTestEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    DEFAULT_EMBEDDING_PROVIDER: "workers-ai",
    DEFAULT_EXTRACTION_PROVIDER: "gemini",
    DEFAULT_DECISION_PROVIDER: "workers-ai",
    GEMINI_API_KEY: "test-gemini-secret-key-xyz",
    OPENAI_API_KEY: "test-openai-secret-key-xyz",
    TYPESAFE_API_KEY: "test-typesafe-secret-key-xyz",
    OPENAI_COMPAT_API_KEY: "test-compat-secret-key-xyz",
    OPENAI_COMPAT_BASE_URL: "",
    OPENAI_COMPAT_MODEL: "",
    ALLOWED_AI_HOSTS: "",
    ...overrides,
  } as AppEnv;
}

function makeVector(seed = 0.01, dims = EXPECTED_EMBEDDING_DIMENSIONS): number[] {
  return Array.from({ length: dims }, (_, i) => Number((seed + (i % 7) * 0.001).toFixed(6)));
}

function makeMockAiBinding(
  handler: (model: string, input: Record<string, unknown>) => Promise<unknown> | unknown,
): Ai {
  return {
    run: vi.fn(async (model: string, input: Record<string, unknown>) => handler(model, input)),
  } as unknown as Ai;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/ai/ssrf: SSRF guard", () => {
  it("builds default allowlist and merges ALLOWED_AI_HOSTS without auto-allowing OPENAI_COMPAT_BASE_URL", () => {
    const hosts = buildAllowedAiHosts({
      ALLOWED_AI_HOSTS: "openrouter.ai, api.groq.com , ",
    });

    expect(hosts.has("generativelanguage.googleapis.com")).toBe(true);
    expect(hosts.has("api.openai.com")).toBe(true);
    expect(hosts.has("api.typesafe.ai")).toBe(true);
    expect(hosts.has("openrouter.ai")).toBe(true);
    expect(hosts.has("api.groq.com")).toBe(true);
    expect(hosts.has("unlisted-compat.example.com")).toBe(false);
  });

  it("allows valid allowlisted https URLs (default port or :443)", () => {
    const hosts = buildAllowedAiHosts({});
    expect(assertSafeExternalUrl("https://api.openai.com/v1/embeddings", hosts).hostname).toBe(
      "api.openai.com",
    );
    expect(assertSafeExternalUrl("https://api.openai.com:443/v1/embeddings", hosts).hostname).toBe(
      "api.openai.com",
    );
  });

  it("blocks http://, credentials, non-443 ports, local names, private/reserved IPv4, IPv6, and non-allowlisted hosts", () => {
    const baseHosts = buildAllowedAiHosts({});
    // Even if someone tried putting private hosts into ALLOWED_AI_HOSTS, local/private checks still block them
    const poisonedHosts = buildAllowedAiHosts({
      ALLOWED_AI_HOSTS:
        "localhost,sub.localhost,svc.local,meta.internal,127.0.0.1,169.254.169.254,10.0.0.1,192.168.1.1,172.16.0.1,100.64.0.1,0.0.0.0,[::1],[::],[fe80::1],[fc00::1],[fd00::1],[::ffff:127.0.0.1],[::ffff:7f00:1]",
    });

    const blockedUrls = [
      "http://api.openai.com/v1/embeddings",
      "https://user:pass@api.openai.com/v1/embeddings",
      "https://api.openai.com:8443/v1/embeddings",
      "https://localhost/v1/chat/completions",
      "https://sub.localhost/v1/chat/completions",
      "https://svc.local/v1/chat/completions",
      "https://meta.internal/v1/chat/completions",
      "https://127.0.0.1/v1/chat/completions",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/v1/chat/completions",
      "https://192.168.1.1/v1/chat/completions",
      "https://172.16.0.1/v1/chat/completions",
      "https://100.64.0.1/v1/chat/completions",
      "https://0.0.0.0/v1/chat/completions",
      "https://[::1]/v1/chat/completions",
      "https://[::]/v1/chat/completions",
      "https://[fe80::1]/v1/chat/completions",
      "https://[fc00::1]/v1/chat/completions",
      "https://[fd00::1]/v1/chat/completions",
      "https://[::ffff:127.0.0.1]/v1/chat/completions",
      "https://[::ffff:7f00:1]/v1/chat/completions",
      "https://evil.example.com/v1/chat/completions",
    ];

    for (const badUrl of blockedUrls) {
      expect(() => assertSafeExternalUrl(badUrl, baseHosts)).toThrowError(AIProviderError);
      try {
        assertSafeExternalUrl(badUrl, poisonedHosts);
        throw new Error(`Expected ${badUrl} to be blocked`);
      } catch (err) {
        expect(err).toBeInstanceOf(AIProviderError);
        expect((err as AIProviderError).code).toBe("ssrf_blocked");
      }
    }
  });

  it("forces redirect: manual and rejects 3xx responses with ssrf_redirect_blocked", async () => {
    const hosts = buildAllowedAiHosts({});
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    });

    await expect(
      safeFetch("https://api.openai.com/v1/embeddings", { method: "POST" }, hosts, redirectFetch),
    ).rejects.toMatchObject({
      code: "ssrf_redirect_blocked",
      status: 302,
    });

    expect(redirectFetch).toHaveBeenCalledWith(
      "https://api.openai.com/v1/embeddings",
      expect.objectContaining({ redirect: "manual" }),
    );
  });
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
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).not.toContain("?key=");
      expect(urlStr).toContain(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe("test-gemini-secret-key-xyz");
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

    const bundle = resolveAIProviders(makeTestEnv(), {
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
    const badBundle = resolveAIProviders(makeTestEnv(), {
      embeddingProvider: "gemini",
      fetchImpl: nanFetch,
    });
    await expect(badBundle.embedding.embed(["alpha"])).rejects.toMatchObject({
      code: "invalid_embedding_dimensions",
      provider: "gemini",
    });
  });

  it("supports openai embeddings with dimensions=768 and batching", async () => {
    const calls: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/embeddings");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer test-openai-secret-key-xyz");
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

    const bundle = resolveAIProviders(makeTestEnv(), {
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
    const badBundle = resolveAIProviders(makeTestEnv(), {
      embeddingProvider: "openai",
      fetchImpl: wrongDimFetch,
    });
    await expect(badBundle.embedding.embed(["one"])).rejects.toMatchObject({
      code: "invalid_embedding_dimensions",
      provider: "openai",
    });
  });
});

describe("src/ai/extraction: ExtractionProvider adapters (all 4 providers)", () => {
  const ExtractionSchema = z.object({
    entities: z.array(
      z.object({
        name: z.string(),
        label: z.string(),
      }),
    ),
    summary: z.string().optional(),
  });

  it("supports gemini structured extraction (cleaning $schema/additionalProperties, x-goog-api-key) and generateText", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).not.toContain("?key=");
      expect(urlStr).toContain(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe("test-gemini-secret-key-xyz");
      const body = JSON.parse(String(init?.body)) as {
        generationConfig: {
          responseMimeType?: string;
          responseSchema?: Record<string, unknown>;
          responseJsonSchema?: Record<string, unknown>;
        };
      };

      if (body.generationConfig.responseMimeType === "application/json") {
        expect(body.generationConfig.responseSchema).toBeUndefined();
        const schemaStr = JSON.stringify(body.generationConfig.responseJsonSchema);
        expect(schemaStr).not.toContain("$schema");
        expect(schemaStr).not.toContain("additionalProperties");
        expect(schemaStr).not.toContain("propertyNames");
        expect(schemaStr).not.toContain("maxItems");
        expect(schemaStr).not.toContain("minItems");
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: JSON.stringify({ entities: [{ name: "Alice", label: "Person" }] }) },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Saga summary text" }] } }],
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(
      makeTestEnv({ GEMINI_EXTRACTION_MODEL: "gemini-3.5-flash-lite" }),
      {
        extractionProvider: "gemini",
        fetchImpl: fetchMock,
      },
    );

    const extracted = await bundle.extraction.extractStructured({
      system: "Extract entities.",
      prompt: "Alice works on Cloudflare.",
      schema: ExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(extracted).toEqual({ entities: [{ name: "Alice", label: "Person" }] });

    const text = await bundle.extraction.generateText({
      system: "Summarize.",
      prompt: "Episode 1 and Episode 2.",
      maxTokens: 128,
    });
    expect(text).toBe("Saga summary text");
  });

  it("supports openai structured extraction and rejects malformed JSON / schema mismatch", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        response_format?: { type: string; json_schema: { strict: boolean; name: string } };
      };
      expect(body.response_format?.type).toBe("json_schema");
      expect(body.response_format?.json_schema.strict).toBe(true);
      expect(body.response_format?.json_schema.name).toBe("extract_entities");

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ entities: [{ name: "Bob", label: "Person" }] }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      extractionProvider: "openai",
      fetchImpl: fetchMock,
    });

    const extracted = await bundle.extraction.extractStructured({
      system: "Extract",
      prompt: "Bob",
      schema: ExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(extracted.entities[0]?.name).toBe("Bob");

    const malformedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "{not-json Bearer supersecret-token-value" } }],
          }),
          { status: 200 },
        ),
    );
    const badBundle = resolveAIProviders(makeTestEnv(), {
      extractionProvider: "openai",
      fetchImpl: malformedFetch,
    });

    try {
      await badBundle.extraction.extractStructured({
        system: "Extract",
        prompt: "Bob",
        schema: ExtractionSchema,
        schemaName: "extract_entities",
      });
      throw new Error("Expected malformed_structured_output error");
    } catch (err) {
      expect(err).toBeInstanceOf(AIProviderError);
      expect((err as AIProviderError).code).toBe("malformed_structured_output");
      expect((err as AIProviderError).message).not.toContain("supersecret-token-value");
    }
  });

  it("redacts generic credential fields echoed in upstream provider error bodies", async () => {
    const echoedSecrets = {
      apiKey: ["opaque", "api", "key", "secret", "123456"].join("-"),
      token: ["opaque", "token", "secret", "123456"].join("-"),
      secret: ["opaque", "secret", "value", "123456"].join("-"),
      password: ["opaque", "password", "secret", "123456"].join("-"),
    };
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              api_key: echoedSecrets.apiKey,
              token: echoedSecrets.token,
              secret: echoedSecrets.secret,
              password: echoedSecrets.password,
            },
          }),
          { status: 401 },
        ),
    );
    const bundle = resolveAIProviders(makeTestEnv(), {
      extractionProvider: "openai",
      fetchImpl: fetchMock,
    });

    let caught: unknown;
    try {
      await bundle.extraction.extractStructured({
        system: "Extract",
        prompt: "Bob",
        schema: ExtractionSchema,
        schemaName: "extract_entities",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AIProviderError);
    expect((caught as AIProviderError).code).toBe("provider_request_failed");
    const message = (caught as AIProviderError).message;
    for (const secret of Object.values(echoedSecrets)) {
      expect(message).not.toContain(secret);
    }
    expect(message).toContain("[REDACTED]");
  });

  it("supports workers-ai extraction and throws malformed_structured_output on Zod mismatch", async () => {
    const aiBinding = makeMockAiBinding((_model, input) => {
      if (input.response_format) {
        return { response: JSON.stringify({ entities: [{ name: "Workers", label: "Tech" }] }) };
      }
      return { response: "Generated Workers AI text" };
    });

    const bundle = resolveAIProviders(makeTestEnv({ AI: aiBinding }), {
      extractionProvider: "workers-ai",
    });

    const res = await bundle.extraction.extractStructured({
      system: "Extract",
      prompt: "Workers",
      schema: ExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(res).toEqual({ entities: [{ name: "Workers", label: "Tech" }] });
    expect(
      await bundle.extraction.generateText({ system: "Sys", prompt: "Prompt", maxTokens: 64 }),
    ).toBe("Generated Workers AI text");

    const badSchemaAi = makeMockAiBinding(() => ({
      response: JSON.stringify({ entities: "wrong-type" }),
    }));
    const badBundle = resolveAIProviders(makeTestEnv({ AI: badSchemaAi }), {
      extractionProvider: "workers-ai",
    });
    await expect(
      badBundle.extraction.extractStructured({
        system: "Extract",
        prompt: "Workers",
        schema: ExtractionSchema,
        schemaName: "extract_entities",
      }),
    ).rejects.toMatchObject({
      code: "malformed_structured_output",
      provider: "workers-ai",
    });
  });

  it("supports openai-compat ONLY when OPENAI_COMPAT_BASE_URL host is explicitly in ALLOWED_AI_HOSTS", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/chat/completions");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer test-compat-secret-key-xyz");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ entities: [{ name: "D1", label: "Database" }] }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    // Blocked when host is NOT in ALLOWED_AI_HOSTS
    const unallowedBundle = resolveAIProviders(
      makeTestEnv({
        OPENAI_COMPAT_BASE_URL: "https://openrouter.ai/api/v1",
        OPENAI_COMPAT_MODEL: "meta-llama/llama-3.3-70b-instruct",
        ALLOWED_AI_HOSTS: "",
      }),
      {
        extractionProvider: "openai-compat",
        fetchImpl: fetchMock,
      },
    );
    await expect(
      unallowedBundle.extraction.extractStructured({
        system: "Extract",
        prompt: "D1",
        schema: ExtractionSchema,
        schemaName: "extract_entities",
      }),
    ).rejects.toMatchObject({
      code: "ssrf_blocked",
      provider: "openai-compat",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Allowed when host IS explicitly in ALLOWED_AI_HOSTS
    const allowedBundle = resolveAIProviders(
      makeTestEnv({
        OPENAI_COMPAT_BASE_URL: "https://openrouter.ai/api/v1",
        OPENAI_COMPAT_MODEL: "meta-llama/llama-3.3-70b-instruct",
        ALLOWED_AI_HOSTS: "openrouter.ai",
      }),
      {
        extractionProvider: "openai-compat",
        fetchImpl: fetchMock,
      },
    );
    const extracted = await allowedBundle.extraction.extractStructured({
      system: "Extract",
      prompt: "D1",
      schema: ExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(extracted).toEqual({ entities: [{ name: "D1", label: "Database" }] });
  });

  it("redacts configured openai-compat credentials echoed in upstream error bodies", async () => {
    const echoedSecret = "compat-token-without-a-standard-secret-format";
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: `Invalid API key ${echoedSecret}; authentication failed` },
          }),
          { status: 401 },
        ),
    );

    const bundle = resolveAIProviders(
      makeTestEnv({
        OPENAI_COMPAT_API_KEY: echoedSecret,
        OPENAI_COMPAT_BASE_URL: "https://openrouter.ai/api/v1",
        OPENAI_COMPAT_MODEL: "meta-llama/llama-3.3-70b-instruct",
        ALLOWED_AI_HOSTS: "openrouter.ai",
      }),
      {
        extractionProvider: "openai-compat",
        fetchImpl: fetchMock,
      },
    );

    let thrown: unknown;
    try {
      await bundle.extraction.extractStructured({
        system: "Extract",
        prompt: "D1",
        schema: ExtractionSchema,
        schemaName: "extract_entities",
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(AIProviderError);
    expect(thrown).toMatchObject({
      code: "provider_request_failed",
      provider: "openai-compat",
      status: 401,
    });
    expect((thrown as Error).message).not.toContain(echoedSecret);
    expect((thrown as Error).message).toContain(
      "Invalid API key [REDACTED]; authentication failed",
    );
  });
});

describe("src/ai/decisions: DecisionProvider adapters (jev, workers-ai, gemini, openai)", () => {
  it("supports jev via TypeSafeClient (compression: false, SSRF-guarded fetch, noul & choice)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.typesafe.ai/v1/systemone");
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer test-typesafe-secret-key-xyz");
      expect(headers.get("content-encoding")).toBeNull();

      const body = JSON.parse(String(init?.body)) as {
        model: string;
        questions: { q: { type: string } };
      };
      expect(body.model).toBe("jev-latest");

      if (body.questions.q.type === "noul") {
        return new Response(
          JSON.stringify({
            model: "jev-latest",
            answers: { q: { type: "noul", noul: 0.88 } },
            usage: { input_tokens: 10, output_tokens: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            q: {
              type: "choice",
              choice: "merge",
              confidence: 0.91,
              probabilities: { merge: 0.91, create_new: 0.09 },
            },
          },
          usage: { input_tokens: 10, output_tokens: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "jev",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "Alice Smith / Alice S.",
      instructions: "Do these refer to the same person?",
      trueCriteria: "Same entity",
      falseCriteria: "Different entities",
    });
    expect(yesNo).toEqual({
      answer: true,
      yesProbability: 0.88,
      confidence: 0.88,
    });

    const choiceRes = await bundle.decision.decideChoice({
      input: "Alice Smith / Alice S.",
      instructions: "Pick resolution action",
      options: {
        merge: "Merge into existing entity",
        create_new: "Create separate entity",
      },
    });
    expect(choiceRes).toEqual({
      choice: "merge",
      confidence: 0.91,
      probabilities: { merge: 0.91, create_new: 0.09 },
    });

    // Redirect on jev endpoint must propagate ssrf_redirect_blocked
    const redirectFetch = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.test" } }),
    );
    const redirectBundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "jev",
      fetchImpl: redirectFetch,
    });
    await expect(
      redirectBundle.decision.decideYesNo({
        input: "x",
        instructions: "y",
      }),
    ).rejects.toMatchObject({
      code: "ssrf_redirect_blocked",
      provider: "jev",
    });
  });

  it("supports workers-ai decideYesNo, decideChoice, and rerank helper", async () => {
    const aiBinding = makeMockAiBinding((model, input) => {
      if (model === "@cf/baai/bge-reranker-base") {
        expect(input.query).toBe("Alice");
        return {
          response: [
            { id: 0, score: 0.25 },
            { id: 1, score: 0.92 },
          ],
        };
      }

      const userStr = String(
        (input.messages as Array<{ role: string; content: string }>)[1]?.content ?? "",
      );
      if (userStr.includes('"options"')) {
        return {
          response: JSON.stringify({
            choice: "keep",
            probabilities: { keep: 0.77, invalidate: 0.23 },
          }),
        };
      }
      return {
        response: JSON.stringify({ yesProbability: 0.2 }),
      };
    });

    const bundle = resolveAIProviders(makeTestEnv({ AI: aiBinding }), {
      decisionProvider: "workers-ai",
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "Fact A vs Fact B",
      instructions: "Does Fact A contradict Fact B?",
    });
    expect(yesNo.answer).toBe(false);
    expect(yesNo.yesProbability).toBe(0.2);
    expect(yesNo.confidence).toBeCloseTo(0.8, 6);

    const choiceRes = await bundle.decision.decideChoice({
      input: "Fact A vs Fact B",
      instructions: "Choose action",
      options: { keep: "Keep both", invalidate: "Invalidate old" },
    });
    expect(choiceRes).toEqual({
      choice: "keep",
      confidence: 0.77,
      probabilities: { keep: 0.77, invalidate: 0.23 },
    });

    const reranked = await bundle.decision.rerank?.("Alice", ["Bob", "Alice Engineer"]);
    expect(reranked).toEqual([
      { index: 1, score: 0.92 },
      { index: 0, score: 0.25 },
    ]);
  });

  it("supports gemini /v1beta/decisions (x-goog-api-key, type noul & choice)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      expect(urlStr).not.toContain("?key=");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe("test-gemini-secret-key-xyz");

      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input: string;
        state?: unknown;
        questions: {
          q: {
            type: string;
            instructions: string;
            criteria?: Record<string, string>;
            options?: Record<string, string>;
          };
        };
      };
      // Enforce exact CreateDecisionRequest top-level keys (blocks Jev 'state' regression)
      expect(Object.keys(body).sort()).toEqual(["input", "model", "questions"]);
      expect(body.model).toBe("gemini-decision-2");
      expect(body.input).toBe("x");
      expect("state" in body).toBe(false);

      if (body.questions.q.type === "noul") {
        expect(Object.keys(body.questions.q).sort()).toEqual(["criteria", "instructions", "type"]);
        expect(body.questions.q.criteria).toEqual({
          true_description: "Contradicts",
          false_description: "Compatible",
        });
        return new Response(
          JSON.stringify({
            answers: { q: { type: "noul", noul: 0.93, confidence: 0.93 } },
          }),
          { status: 200 },
        );
      }

      expect(body.questions.q.type).toBe("choice");
      // Enforce exact ChoiceQuestion keys (blocks 'options' regression)
      expect(Object.keys(body.questions.q).sort()).toEqual(["criteria", "instructions", "type"]);
      expect(body.questions.q.criteria).toEqual({ a: "Opt A", b: "Opt B" });
      expect("options" in body.questions.q).toBe(false);
      return new Response(
        JSON.stringify({
          answers: {
            q: {
              type: "choice",
              choice: "b",
              confidence: 0.81,
              probabilities: { a: 0.19, b: 0.81 },
            },
          },
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "x",
      instructions: "Check contradiction",
      trueCriteria: "Contradicts",
      falseCriteria: "Compatible",
    });
    expect(yesNo).toEqual({ answer: true, yesProbability: 0.93, confidence: 0.93 });

    const choiceRes = await bundle.decision.decideChoice({
      input: "x",
      instructions: "Pick one",
      options: { a: "Opt A", b: "Opt B" },
    });
    expect(choiceRes).toEqual({
      choice: "b",
      confidence: 0.81,
      probabilities: { a: 0.19, b: 0.81 },
    });
  });

  it("accepts exact 0 and 1 noul probabilities from gemini-decision-2", async () => {
    const scores = [0, 1];
    let call = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const score = scores[call++];
      return new Response(
        JSON.stringify({
          answers: { q: { type: "noul", noul: score, confidence: 1 } },
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    await expect(
      bundle.decision.decideYesNo({ input: "x", instructions: "Check false" }),
    ).resolves.toEqual({ answer: false, yesProbability: 0, confidence: 1 });
    await expect(
      bundle.decision.decideYesNo({ input: "x", instructions: "Check true" }),
    ).resolves.toEqual({ answer: true, yesProbability: 1, confidence: 1 });
  });

  it("propagates Gemini /v1beta/decisions HTTP 400 schema rejections as AIProviderError", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: { message: "Unknown parameter 'state'.", code: "invalid_request" },
        }),
        { status: 400 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "gemini",
      fetchImpl: fetchMock,
    });

    await expect(
      bundle.decision.decideYesNo({
        input: "Entity A vs Entity B",
        instructions: "Are these the same entity?",
      }),
    ).rejects.toMatchObject({
      name: "AIProviderError",
      code: "provider_request_failed",
      provider: "gemini",
      status: 400,
    });
  });

  it("supports openai strict json_schema decideYesNo and decideChoice", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      const body = JSON.parse(String(init?.body)) as {
        response_format: { json_schema: { name: string; strict: boolean } };
      };
      expect(body.response_format.json_schema.strict).toBe(true);

      if (body.response_format.json_schema.name === "yes_no_decision") {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ yesProbability: 0.35 }) } }],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  choice: "merge",
                  probabilities: { merge: 0.84, split: 0.16 },
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const bundle = resolveAIProviders(makeTestEnv(), {
      decisionProvider: "openai",
      fetchImpl: fetchMock,
    });

    const yesNo = await bundle.decision.decideYesNo({
      input: "A vs B",
      instructions: "Same?",
    });
    expect(yesNo).toEqual({ answer: false, yesProbability: 0.35, confidence: 0.65 });

    const choiceRes = await bundle.decision.decideChoice({
      input: "A vs B",
      instructions: "Merge or split?",
      options: { merge: "Merge", split: "Split" },
    });
    expect(choiceRes).toEqual({
      choice: "merge",
      confidence: 0.84,
      probabilities: { merge: 0.84, split: 0.16 },
    });
  });
});

describe("src/ai/provider: resolveAIProviders precedence & customProviders", () => {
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
    const err = new AIProviderError(
      "provider_request_failed",
      "openai",
      "Auth failed with Bearer sk-secret-12345 and x-goog-api-key=secret_abc",
      401,
    );
    expect(err.message).not.toContain("sk-secret-12345");
    expect(err.message).not.toContain("secret_abc");
    expect(err.message).toContain("[REDACTED]");
  });
});
