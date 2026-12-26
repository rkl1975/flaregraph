import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AIProviderError } from "../../src/ai/errors";
import { resolveAIProviders } from "../../src/ai/provider";
import {
  isOpenAIStrictCompatibleSchema,
  toGeminiResponseSchema,
} from "../../src/ai/structured-output";
import { EpisodeExtractionSchema } from "../../src/graph/extraction-schema";
import { makeMockAiBinding, makeTestEnv } from "./_fixtures";

afterEach(() => {
  vi.restoreAllMocks();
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
    const env = makeTestEnv({ GEMINI_EXTRACTION_MODEL: "gemini-3.5-flash-lite" });
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      expect(urlStr).not.toContain("?key=");
      expect(urlStr).toContain(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe(env.GEMINI_API_KEY);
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
        expect(schemaStr).not.toContain("propertyNames");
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

    const bundle = resolveAIProviders(env, {
      extractionProvider: "gemini",
      fetchImpl: fetchMock,
    });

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

  it("supports openai structured extraction (strict only when schema-compatible) and rejects malformed JSON / schema mismatch", async () => {
    const StrictExtractionSchema = z.object({
      entities: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
        }),
      ),
    });

    const strictFlags: boolean[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        temperature?: number;
        max_tokens?: number;
        max_completion_tokens?: number;
        response_format?: { type: string; json_schema: { strict: boolean; name: string } };
      };
      expect(body.max_completion_tokens).toBe(4096);
      expect(body.max_tokens).toBeUndefined();
      expect(body.temperature).toBeUndefined();
      expect(body.response_format?.type).toBe("json_schema");
      strictFlags.push(Boolean(body.response_format?.json_schema.strict));

      if (body.response_format?.json_schema.name === "episode_extraction") {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ entities: [], facts: [] }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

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
      schema: StrictExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(extracted.entities[0]?.name).toBe("Bob");

    const episode = await bundle.extraction.extractStructured({
      system: "Extract episode",
      prompt: "Empty episode",
      schema: EpisodeExtractionSchema,
      schemaName: "episode_extraction",
    });
    expect(episode).toEqual({ entities: [], facts: [] });
    expect(strictFlags).toEqual([true, false]);

    const syntheticBearer = ["supersecret", "token", "value"].join("-");
    const malformedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: `{not-json Bearer ${syntheticBearer}` } }],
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
      expect((err as AIProviderError).message).not.toContain(syntheticBearer);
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
    const env = makeTestEnv({
      OPENAI_COMPAT_BASE_URL: "https://openrouter.ai/api/v1",
      OPENAI_COMPAT_MODEL: "meta-llama/llama-3.3-70b-instruct",
      ALLOWED_AI_HOSTS: "openrouter.ai",
    });
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/chat/completions");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${env.OPENAI_COMPAT_API_KEY}`);
      const body = JSON.parse(String(init?.body)) as {
        temperature?: number;
        max_tokens?: number;
        max_completion_tokens?: number;
      };
      expect(body.temperature).toBe(0);
      expect(body.max_tokens).toBe(4096);
      expect(body.max_completion_tokens).toBeUndefined();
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
    const allowedBundle = resolveAIProviders(env, {
      extractionProvider: "openai-compat",
      fetchImpl: fetchMock,
    });
    const extracted = await allowedBundle.extraction.extractStructured({
      system: "Extract",
      prompt: "D1",
      schema: ExtractionSchema,
      schemaName: "extract_entities",
    });
    expect(extracted).toEqual({ entities: [{ name: "D1", label: "Database" }] });
  });

  it("redacts configured openai-compat credentials echoed in upstream error bodies", async () => {
    const echoedValue = ["compat", "token", "without", "a", "standard", "secret", "format"].join(
      "-",
    );
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: `Invalid API key ${echoedValue}; authentication failed` },
          }),
          { status: 401 },
        ),
    );

    const bundle = resolveAIProviders(
      makeTestEnv({
        OPENAI_COMPAT_API_KEY: echoedValue,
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
    expect((thrown as Error).message).not.toContain(echoedValue);
    expect((thrown as Error).message).toContain(
      "Invalid API key [REDACTED]; authentication failed",
    );
  });

  it("checks OpenAI strict compatibility recursively across combinators, items, and defs", () => {
    expect(
      isOpenAIStrictCompatibleSchema({
        type: "object",
        properties: {
          a: { type: "string" },
          b: { $ref: "#/$defs/node" },
        },
        required: ["a", "b"],
        additionalProperties: false,
        $defs: {
          node: {
            anyOf: [
              {
                type: "object",
                properties: {
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { id: { type: "string" } },
                      required: ["id"],
                      additionalProperties: false,
                    },
                  },
                },
                required: ["items"],
                additionalProperties: false,
              },
              { type: "null" },
            ],
          },
        },
      }),
    ).toBe(true);

    expect(
      isOpenAIStrictCompatibleSchema({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
      }),
    ).toBe(false);

    expect(
      isOpenAIStrictCompatibleSchema({
        type: "object",
        propertyNames: { type: "string" },
        additionalProperties: false,
      }),
    ).toBe(false);

    expect(
      isOpenAIStrictCompatibleSchema({
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" } },
        required: ["a"],
        additionalProperties: false,
      }),
    ).toBe(false);

    expect(
      isOpenAIStrictCompatibleSchema({
        oneOf: [
          {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { bad: { type: "string" } },
            required: [],
            additionalProperties: false,
          },
        ],
      }),
    ).toBe(false);

    expect(
      isOpenAIStrictCompatibleSchema({
        definitions: {
          loose: {
            type: "object",
            properties: { x: { type: "number" } },
            required: ["x"],
            additionalProperties: true,
          },
        },
      }),
    ).toBe(false);

    expect(
      isOpenAIStrictCompatibleSchema({
        allOf: [
          {
            type: "array",
            items: {
              type: "object",
              properties: { k: { type: "string" } },
              required: ["k"],
              additionalProperties: true,
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("preserves user property names and additionalProperties while stripping minItems/maxItems in toGeminiResponseSchema", () => {
    const FieldNameCollisionSchema = z.object({
      default: z.string().min(1).default("fallback"),
      maxLength: z.number(),
      minItems: z.array(z.string()).min(1).max(3),
      additionalProperties: z.boolean(),
      propertyNames: z.string(),
    });

    const geminiSchema = toGeminiResponseSchema(FieldNameCollisionSchema) as {
      properties: Record<string, Record<string, unknown>>;
      additionalProperties?: unknown;
    };

    expect(geminiSchema.additionalProperties).toBe(false);
    expect(Object.keys(geminiSchema.properties).sort()).toEqual([
      "additionalProperties",
      "default",
      "maxLength",
      "minItems",
      "propertyNames",
    ]);
    expect(geminiSchema.properties.default).toEqual({ type: "string" });
    expect(geminiSchema.properties.minItems).toEqual({
      type: "array",
      items: { type: "string" },
    });

    const episodeSchema = toGeminiResponseSchema(EpisodeExtractionSchema) as {
      properties: {
        entities: {
          maxItems?: number;
          items: {
            properties: {
              labels: { maxItems?: number };
              attributes: { anyOf: Array<Record<string, unknown>> };
            };
          };
        };
        facts: { maxItems?: number };
      };
    };
    expect(episodeSchema.properties.entities.maxItems).toBeUndefined();
    expect(episodeSchema.properties.entities.items.properties.labels.maxItems).toBeUndefined();
    expect(episodeSchema.properties.facts.maxItems).toBeUndefined();
    expect(
      episodeSchema.properties.entities.items.properties.attributes.anyOf[0]?.additionalProperties,
    ).toEqual({ type: ["string", "number", "boolean", "null"] });
  });
});
