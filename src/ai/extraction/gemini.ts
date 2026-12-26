import {
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../../lib/http";
import type { AppEnv } from "../../types/env";
import { AIProviderError, redactConfiguredSecretValues } from "../errors";
import { buildAllowedAiHosts, safeFetch } from "../ssrf";
import { parseStructuredOutput, toGeminiResponseSchema } from "../structured-output";

const MAX_AI_ERROR_BODY_BYTES = 64 * 1024;
const MAX_AI_RESPONSE_BYTES = 4 * 1024 * 1024;

import {
  DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
  DEFAULT_TEXT_MAX_OUTPUT_TOKENS,
  type ExtractionProvider,
  type ExtractionProviderOptions,
  type ExtractStructuredParams,
  type GenerateTextParams,
} from "./types";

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
      const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch((err) =>
        err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
      );
      const errBody = redactConfiguredSecretValues(rawErr, [apiKey]);
      throw new AIProviderError(
        "provider_request_failed",
        providerName,
        `Gemini generateContent failed (${res.status}): ${errBody}`,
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
          "Gemini generateContent response exceeded size limit",
          res.status,
          { cause: err },
        );
      }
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
