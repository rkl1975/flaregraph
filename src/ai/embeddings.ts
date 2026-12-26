import { chunkArray } from "../lib/collections";
import {
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../lib/http";
import type { AppEnv } from "../types/env";
import { VECTOR_DIMENSIONS } from "../vector/constants";
import { AIProviderError, redactConfiguredSecretValues } from "./errors";
import { buildAllowedAiHosts, safeFetch } from "./ssrf";

const MAX_AI_ERROR_BODY_BYTES = 64 * 1024;
const MAX_AI_RESPONSE_BYTES = 4 * 1024 * 1024;

export const EXPECTED_EMBEDDING_DIMENSIONS = VECTOR_DIMENSIONS;
export const MAX_EMBEDDING_TOKENS = 512;
export const MAX_EMBEDDING_CHARS = 1800;
export const MAX_EMBEDDING_BATCH_SIZE = 100;

export interface EmbeddingProvider {
  readonly providerName: string;
  readonly model: string;
  /**
   * Embeds texts in order, returning one validated vector per input text (length === texts.length).
   * Implementations chunk inputs to MAX_EMBEDDING_BATCH_SIZE internally and throw on count or dimension mismatch.
   */
  embed(texts: string[]): Promise<number[][]>;
}

export interface EmbeddingProviderOptions {
  fetchImpl?: typeof fetch;
  allowlistedHosts?: Set<string>;
}

export function truncateEmbeddingInput(text: string): string {
  const tokenRegex = /\S+/g;
  let tokenCount = 0;
  let cutoff = text.length;

  for (let match = tokenRegex.exec(text); match !== null; match = tokenRegex.exec(text)) {
    tokenCount += 1;
    if (tokenCount === MAX_EMBEDDING_TOKENS) {
      cutoff = match.index + match[0].length;
      break;
    }
  }

  const tokenCapped = cutoff < text.length ? text.slice(0, cutoff) : text;
  return tokenCapped.length > MAX_EMBEDDING_CHARS
    ? tokenCapped.slice(0, MAX_EMBEDDING_CHARS)
    : tokenCapped;
}

export function validateEmbeddingVectors(
  vectors: unknown,
  expectedCount: number,
  provider: string,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new AIProviderError(
      "invalid_embedding_dimensions",
      provider,
      `Expected ${expectedCount} embedding vectors from ${provider}, got ${
        Array.isArray(vectors) ? vectors.length : typeof vectors
      }`,
    );
  }

  const validated: number[][] = [];
  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== EXPECTED_EMBEDDING_DIMENSIONS) {
      throw new AIProviderError(
        "invalid_embedding_dimensions",
        provider,
        `Embedding vector[${i}] from ${provider} has dimension ${
          Array.isArray(vec) ? vec.length : typeof vec
        }, expected ${EXPECTED_EMBEDDING_DIMENSIONS}`,
      );
    }

    const row: number[] = [];
    for (let j = 0; j < vec.length; j++) {
      const value = vec[j];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new AIProviderError(
          "invalid_embedding_dimensions",
          provider,
          `Embedding vector[${i}][${j}] from ${provider} is not a finite number`,
        );
      }
      row.push(value);
    }
    validated.push(row);
  }

  return validated;
}

function chunkInputs(texts: string[]): string[][] {
  return chunkArray(
    texts.map((text) => truncateEmbeddingInput(text)),
    MAX_EMBEDDING_BATCH_SIZE,
  );
}

async function runInBatches(
  texts: string[],
  embedBatch: (batch: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }
  const batches = chunkInputs(texts);
  const output: number[][] = [];
  for (const batch of batches) {
    const vectors = await embedBatch(batch);
    output.push(...vectors);
  }
  return output;
}

export function createWorkersAiEmbeddingProvider(env: AppEnv): EmbeddingProvider {
  const model = env.CLOUDFLARE_AI_EMBEDDING_MODEL || "@cf/baai/bge-base-en-v1.5";
  const providerName = "workers-ai";

  return {
    providerName,
    model,
    async embed(texts: string[]): Promise<number[][]> {
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "Workers AI binding (AI) is not configured",
        );
      }

      return runInBatches(texts, async (batch) => {
        let result: unknown;
        try {
          result = await env.AI.run(model as "@cf/baai/bge-base-en-v1.5", {
            text: batch,
          });
        } catch (err) {
          if (err instanceof AIProviderError) {
            throw err;
          }
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            `Workers AI embedding failed: ${err instanceof Error ? err.message : String(err)}`,
            undefined,
            { cause: err },
          );
        }

        const data = (result as { data?: unknown } | null | undefined)?.data;
        return validateEmbeddingVectors(data, batch.length, providerName);
      });
    },
  };
}

export function createGeminiEmbeddingProvider(
  env: AppEnv,
  options?: EmbeddingProviderOptions,
): EmbeddingProvider {
  const model = env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
  const providerName = "gemini";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  return {
    providerName,
    model,
    async embed(texts: string[]): Promise<number[][]> {
      const apiKey = env.GEMINI_API_KEY?.trim();
      if (!apiKey) {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "GEMINI_API_KEY is not configured",
        );
      }

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`;

      return runInBatches(texts, async (batch) => {
        const res = await safeFetch(
          url,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              requests: batch.map((text) => ({
                model: `models/${model}`,
                content: { parts: [{ text }] },
                outputDimensionality: EXPECTED_EMBEDDING_DIMENSIONS,
              })),
            }),
          },
          allowlistedHosts,
          fetchImpl,
          providerName,
        );

        if (!res.ok) {
          const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch(
            (err) =>
              err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
          );
          const errBody = redactConfiguredSecretValues(rawErr, [apiKey]);
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            `Gemini batchEmbedContents failed (${res.status}): ${errBody}`,
            res.status,
          );
        }

        let payload: unknown;
        try {
          payload = await readResponseJsonWithLimit(res, MAX_AI_RESPONSE_BYTES);
        } catch (err) {
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            err instanceof ResponseBodyTooLargeError
              ? "Gemini batchEmbedContents response exceeded size limit"
              : "Gemini batchEmbedContents returned invalid JSON",
            res.status,
            { cause: err },
          );
        }

        const embeddings = (payload as { embeddings?: Array<{ values?: unknown }> } | null)
          ?.embeddings;
        const rawVectors = Array.isArray(embeddings)
          ? embeddings.map((entry) => entry?.values)
          : undefined;
        return validateEmbeddingVectors(rawVectors, batch.length, providerName);
      });
    },
  };
}

export function createOpenAIEmbeddingProvider(
  env: AppEnv,
  options?: EmbeddingProviderOptions,
): EmbeddingProvider {
  const model = env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small";
  const providerName = "openai";
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowlistedHosts = options?.allowlistedHosts ?? buildAllowedAiHosts(env);

  return {
    providerName,
    model,
    async embed(texts: string[]): Promise<number[][]> {
      const apiKey = env.OPENAI_API_KEY?.trim();
      if (!apiKey) {
        throw new AIProviderError(
          "provider_misconfigured",
          providerName,
          "OPENAI_API_KEY is not configured",
        );
      }

      const url = "https://api.openai.com/v1/embeddings";

      return runInBatches(texts, async (batch) => {
        const res = await safeFetch(
          url,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              input: batch,
              dimensions: EXPECTED_EMBEDDING_DIMENSIONS,
            }),
          },
          allowlistedHosts,
          fetchImpl,
          providerName,
        );

        if (!res.ok) {
          const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch(
            (err) =>
              err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
          );
          const errBody = redactConfiguredSecretValues(rawErr, [apiKey]);
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            `OpenAI embeddings failed (${res.status}): ${errBody}`,
            res.status,
          );
        }

        let payload: unknown;
        try {
          payload = await readResponseJsonWithLimit(res, MAX_AI_RESPONSE_BYTES);
        } catch (err) {
          throw new AIProviderError(
            "provider_request_failed",
            providerName,
            err instanceof ResponseBodyTooLargeError
              ? "OpenAI embeddings response exceeded size limit"
              : "OpenAI embeddings returned invalid JSON",
            res.status,
            { cause: err },
          );
        }

        const dataItems = (
          payload as { data?: Array<{ index?: number; embedding?: unknown }> } | null
        )?.data;
        if (!Array.isArray(dataItems)) {
          return validateEmbeddingVectors(undefined, batch.length, providerName);
        }

        const ordered = [...dataItems].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        const rawVectors = ordered.map((item) => item.embedding);
        return validateEmbeddingVectors(rawVectors, batch.length, providerName);
      });
    },
  };
}

export function createEmbeddingProvider(
  providerName: string,
  env: AppEnv,
  options?: EmbeddingProviderOptions,
): EmbeddingProvider {
  const normalized = providerName.trim().toLowerCase();
  switch (normalized) {
    case "workers-ai":
      return createWorkersAiEmbeddingProvider(env);
    case "gemini":
      return createGeminiEmbeddingProvider(env, options);
    case "openai":
      return createOpenAIEmbeddingProvider(env, options);
    default:
      throw new AIProviderError(
        "unsupported_provider",
        providerName,
        `Unsupported embedding provider '${providerName}'`,
      );
  }
}
