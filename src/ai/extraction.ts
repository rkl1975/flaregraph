import { z } from "zod";
import { redactText } from "../observability/redact";
import type { AppEnv } from "../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "./errors";
import { buildAllowedAiHosts, safeFetch } from "./ssrf";

export const DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_TEXT_MAX_OUTPUT_TOKENS = 1024;

export interface ExtractStructuredParams<T> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxTokens?: number;
}

export interface GenerateTextParams {
  system: string;
  prompt: string;
  maxTokens?: number;
}

export interface ExtractionProvider {
  readonly providerName: string;
  readonly model: string;
  extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T>;
  generateText(params: GenerateTextParams): Promise<string>;
}

export interface ExtractionProviderOptions {
  fetchImpl?: typeof fetch;
  allowlistedHosts?: Set<string>;
}

function stripJsonSchemaKeys(value: unknown, keysToStrip: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripJsonSchemaKeys(item, keysToStrip));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, propValue] of Object.entries(value)) {
    if (keysToStrip.has(key)) {
      continue;
    }
    out[key] = stripJsonSchemaKeys(propValue, keysToStrip);
  }
  return out;
}

export function toOpenAIJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return stripJsonSchemaKeys(raw, new Set(["$schema"])) as Record<string, unknown>;
}

export function toGeminiResponseSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return stripJsonSchemaKeys(
    raw,
    new Set([
      "$schema",
      "additionalProperties",
      "propertyNames",
      "default",
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
    ]),
  ) as Record<string, unknown>;
}

function unwrapJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    const firstNewline = trimmed.indexOf("\n");
    if (firstNewline >= 0) {
      return trimmed.slice(firstNewline + 1, -3).trim();
    }
  }
  return trimmed;
}

export function parseStructuredOutput<T>(raw: unknown, schema: z.ZodType<T>, provider: string): T {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const cleaned = unwrapJsonCodeFence(raw);
    if (cleaned.length === 0) {
      throw new AIProviderError(
        "malformed_structured_output",
        provider,
        `Empty structured output from ${provider}`,
      );
    }
    try {
      candidate = JSON.parse(cleaned);
    } catch (err) {
      throw new AIProviderError(
        "malformed_structured_output",
        provider,
        redactText(
          `Invalid JSON structured output from ${provider}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
        undefined,
        { cause: err },
      );
    }
  } else if (raw === null || raw === undefined) {
    throw new AIProviderError(
      "malformed_structured_output",
      provider,
      `Missing structured output from ${provider}`,
    );
  }

  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new AIProviderError(
      "malformed_structured_output",
      provider,
      redactText(`Structured output failed schema validation (${provider}): ${issueSummary}`),
    );
  }

  return parsed.data;
}

function extractGeminiCandidateText(payload: unknown): string {
  const candidates = (
    payload as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
    } | null
  )?.candidates;

  const parts = candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return "";
  }
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

function extractOpenAIChatContent(payload: unknown): unknown {
  const choices = (
    payload as {
      choices?: Array<{ message?: { content?: unknown } }>;
    } | null
  )?.choices;
  return choices?.[0]?.message?.content;
}

export function createGeminiExtractionProvider(
  env: AppEnv,
  options?: ExtractionProviderOptions,
): ExtractionProvider {
  const model = env.GEMINI_EXTRACTION_MODEL || "gemini-3.5-flash-lite";
  const providerName = "gemini";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  async function callGenerateContent(body: Record<string, unknown>): Promise<unknown> {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        "GEMINI_API_KEY is not configured",
      );
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await safeFetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
      },
      allowlistedHosts,
      fetchImpl,
      providerName,
    );

    if (!res.ok) {
      const errBody = redactConfiguredSecretValues(await res.text().catch(() => ""), [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `Gemini generateContent failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    try {
      return await res.json();
    } catch (err) {
      throw new AIProviderError(
        "malformed_structured_output",
        providerName,
        `Gemini generateContent returned invalid JSON envelope`,
        res.status,
        { cause: err },
      );
    }
  }

  return {
    providerName,
    model,
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      const payload = await callGenerateContent({
        systemInstruction: { parts: [{ text: params.system }] },
        contents: [{ role: "user", parts: [{ text: params.prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: params.maxTokens ?? DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
          responseMimeType: "application/json",
          responseJsonSchema: toGeminiResponseSchema(params.schema),
        },
      });
      const text = extractGeminiCandidateText(payload);
      return parseStructuredOutput(text, params.schema, providerName);
    },
    async generateText(params: GenerateTextParams): Promise<string> {
      const generationConfig: Record<string, unknown> = {
        temperature: 0.2,
        maxOutputTokens: params.maxTokens ?? DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
      };
      const payload = await callGenerateContent({
        systemInstruction: { parts: [{ text: params.system }] },
        contents: [{ role: "user", parts: [{ text: params.prompt }] }],
        generationConfig,
      });
      const text = extractGeminiCandidateText(payload);
      if (!text) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          "Gemini generateContent returned empty text",
        );
      }
      return text;
    },
  };
}

function createOpenAICompatibleProvider(params: {
  providerName: string;
  model: string;
  endpointUrl: string;
  apiKey?: string;
  requireApiKey: boolean;
  fetchImpl: typeof fetch;
  allowlistedHosts: Set<string>;
}): ExtractionProvider {
  const { providerName, model, endpointUrl, apiKey, requireApiKey, fetchImpl, allowlistedHosts } =
    params;

  async function postChatCompletion(body: Record<string, unknown>): Promise<unknown> {
    if (!model) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        `Model is not configured for ${providerName}`,
      );
    }
    if (requireApiKey && !apiKey) {
      throw new AIProviderError(
        "provider_misconfigured",
        providerName,
        `API key is not configured for ${providerName}`,
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const res = await safeFetch(
      endpointUrl,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      allowlistedHosts,
      fetchImpl,
      providerName,
    );

    if (!res.ok) {
      const errBody = redactConfiguredSecretValues(await res.text().catch(() => ""), [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `${providerName} chat/completions failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    try {
      return await res.json();
    } catch (err) {
      throw new AIProviderError(
        "malformed_structured_output",
        providerName,
        `${providerName} chat/completions returned invalid JSON envelope`,
        res.status,
        { cause: err },
      );
    }
  }

  return {
    providerName,
    model,
    async extractStructured<T>(input: ExtractStructuredParams<T>): Promise<T> {
      const payload = await postChatCompletion({
        model,
        temperature: 0,
        max_tokens: input.maxTokens ?? DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: input.schemaName,
            strict: true,
            schema: toOpenAIJsonSchema(input.schema),
          },
        },
      });
      const content = extractOpenAIChatContent(payload);
      return parseStructuredOutput(content, input.schema, providerName);
    },
    async generateText(input: GenerateTextParams): Promise<string> {
      const body: Record<string, unknown> = {
        model,
        temperature: 0.2,
        max_tokens: input.maxTokens ?? DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
      };
      const payload = await postChatCompletion(body);
      const content = extractOpenAIChatContent(payload);
      if (typeof content !== "string" || content.trim().length === 0) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `${providerName} chat/completions returned empty text`,
        );
      }
      return content.trim();
    },
  };
}

export function createOpenAIExtractionProvider(
  env: AppEnv,
  options?: ExtractionProviderOptions,
): ExtractionProvider {
  return createOpenAICompatibleProvider({
    providerName: "openai",
    model: env.OPENAI_EXTRACTION_MODEL || "gpt-5-mini",
    endpointUrl: "https://api.openai.com/v1/chat/completions",
    apiKey: env.OPENAI_API_KEY?.trim(),
    requireApiKey: true,
    fetchImpl: options?.fetchImpl ?? fetch,
    allowlistedHosts: options?.allowlistedHosts ?? buildAllowedAiHosts(env),
  });
}

export function createOpenAICompatExtractionProvider(
  env: AppEnv,
  options?: ExtractionProviderOptions,
): ExtractionProvider {
  const baseUrl = env.OPENAI_COMPAT_BASE_URL?.trim() ?? "";
  if (!baseUrl) {
    throw new AIProviderError(
      "provider_misconfigured",
      "openai-compat",
      "OPENAI_COMPAT_BASE_URL is not configured",
    );
  }
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const model = env.OPENAI_COMPAT_MODEL?.trim() ?? "";
  if (!model) {
    throw new AIProviderError(
      "provider_misconfigured",
      "openai-compat",
      "OPENAI_COMPAT_MODEL is not configured",
    );
  }

  return createOpenAICompatibleProvider({
    providerName: "openai-compat",
    model,
    endpointUrl: `${normalizedBase}/chat/completions`,
    apiKey: env.OPENAI_COMPAT_API_KEY?.trim(),
    requireApiKey: false,
    fetchImpl: options?.fetchImpl ?? fetch,
    allowlistedHosts: options?.allowlistedHosts ?? buildAllowedAiHosts(env),
  });
}

export function createWorkersAiExtractionProvider(env: AppEnv): ExtractionProvider {
  const model = env.CLOUDFLARE_AI_EXTRACTION_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const providerName = "workers-ai";

  return {
    providerName,
    model,
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "Workers AI binding (AI) is not configured",
        );
      }

      let result: unknown;
      try {
        result = await env.AI.run(model as "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
          messages: [
            { role: "system", content: params.system },
            { role: "user", content: params.prompt },
          ],
          temperature: 0,
          max_tokens: params.maxTokens ?? DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
          response_format: {
            type: "json_schema",
            json_schema: toOpenAIJsonSchema(params.schema),
          },
        });
      } catch (err) {
        if (err instanceof AIProviderError) {
          throw err;
        }
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `Workers AI extraction failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          { cause: err },
        );
      }

      const rawResponse = (result as { response?: unknown } | null | undefined)?.response;
      return parseStructuredOutput(rawResponse, params.schema, providerName);
    },
    async generateText(params: GenerateTextParams): Promise<string> {
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "Workers AI binding (AI) is not configured",
        );
      }

      let result: unknown;
      try {
        result = await env.AI.run(model as "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
          messages: [
            { role: "system", content: params.system },
            { role: "user", content: params.prompt },
          ],
          max_tokens: params.maxTokens ?? DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
        });
      } catch (err) {
        if (err instanceof AIProviderError) {
          throw err;
        }
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `Workers AI text generation failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          { cause: err },
        );
      }

      const text = (result as { response?: unknown } | null | undefined)?.response;
      if (typeof text !== "string" || text.trim().length === 0) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          "Workers AI returned empty text response",
        );
      }
      return text.trim();
    },
  };
}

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
