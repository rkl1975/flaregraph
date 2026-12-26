import {
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../../lib/http";
import type { AppEnv } from "../../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "../errors";
import { buildAllowedAiHosts, safeFetch } from "../ssrf";

const MAX_AI_ERROR_BODY_BYTES = 64 * 1024;
const MAX_AI_RESPONSE_BYTES = 4 * 1024 * 1024;

import {
  isOpenAIStrictCompatibleSchema,
  parseStructuredOutput,
  toOpenAIJsonSchema,
} from "../structured-output";
import {
  DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
  DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
  type ExtractionProvider,
  type ExtractionProviderOptions,
  type ExtractStructuredParams,
  type GenerateTextParams,
} from "./types";

function extractOpenAIChatContent(payload: unknown): unknown {
  const choices = (
    payload as {
      choices?: Array<{ message?: { content?: unknown } }>;
    } | null
  )?.choices;
  return choices?.[0]?.message?.content;
}

function createOpenAICompatibleProvider(params: {
  providerName: string;
  model: string;
  endpointUrl: string;
  apiKey?: string;
  requireApiKey: boolean;
  useCompletionTokens: boolean;
  fetchImpl: typeof fetch;
  allowlistedHosts: Set<string>;
}): ExtractionProvider {
  const {
    providerName,
    model,
    endpointUrl,
    apiKey,
    requireApiKey,
    useCompletionTokens,
    fetchImpl,
    allowlistedHosts,
  } = params;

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
      const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch((err) =>
        err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
      );
      const errBody = redactConfiguredSecretValues(rawErr, [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `${providerName} chat/completions failed (${res.status}): ${errBody}`,
        res.status,
      );
    }

    try {
      return await readResponseJsonWithLimit(res, MAX_AI_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof ResponseBodyTooLargeError) {
        throw new AIProviderError(
          "provider_request_failed",
          providerName,
          `${providerName} chat/completions response exceeded size limit`,
          res.status,
          { cause: err },
        );
      }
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
      const jsonSchema = toOpenAIJsonSchema(input.schema);
      const tokenLimit = input.maxTokens ?? DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS;
      const body: Record<string, unknown> = {
        model,
        ...(useCompletionTokens
          ? { max_completion_tokens: tokenLimit }
          : { temperature: 0, max_tokens: tokenLimit }),
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: input.schemaName,
            strict: isOpenAIStrictCompatibleSchema(jsonSchema),
            schema: jsonSchema,
          },
        },
      };
      const payload = await postChatCompletion(body);
      const content = extractOpenAIChatContent(payload);
      return parseStructuredOutput(content, input.schema, providerName);
    },
    async generateText(input: GenerateTextParams): Promise<string> {
      const tokenLimit = input.maxTokens ?? DEFAULT_TEXT_MAX_OUTPUT_TOKENS;
      const body: Record<string, unknown> = {
        model,
        ...(useCompletionTokens
          ? { max_completion_tokens: tokenLimit }
          : { temperature: 0.2, max_tokens: tokenLimit }),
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
    useCompletionTokens: true,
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
    useCompletionTokens: false,
    fetchImpl: options?.fetchImpl ?? fetch,
    allowlistedHosts: options?.allowlistedHosts ?? buildAllowedAiHosts(env),
  });
}
