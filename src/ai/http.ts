import {
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../lib/http";
import { AIProviderError, type AIProviderErrorCode, redactConfiguredSecretValues } from "./errors";
import { safeFetch } from "./ssrf";

const MAX_AI_ERROR_BODY_BYTES = 64 * 1024;

export interface PostProviderJsonParams {
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  providerName: string;
  /** Prefix for error messages, such as "Gemini decisions". */
  label: string;
  /** Configured credentials to strip from upstream error bodies. */
  secrets: Array<string | undefined>;
  maxResponseBytes: number;
  invalidJsonCode: AIProviderErrorCode;
  allowlistedHosts: Set<string>;
  fetchImpl: typeof fetch;
}

/** POSTs JSON through the SSRF guard and returns the size-limited, parsed JSON response. */
export async function postProviderJson(params: PostProviderJsonParams): Promise<unknown> {
  const { providerName, label } = params;
  const res = await safeFetch(
    params.url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...params.headers },
      body: JSON.stringify(params.body),
    },
    params.allowlistedHosts,
    params.fetchImpl,
    providerName,
  );

  if (!res.ok) {
    const rawErr = await readResponseTextWithLimit(res, MAX_AI_ERROR_BODY_BYTES).catch((err) =>
      err instanceof ResponseBodyTooLargeError ? "[response body exceeded limit]" : "",
    );
    const errBody = redactConfiguredSecretValues(rawErr, params.secrets);
    throw new AIProviderError(
      "provider_request_failed",
      providerName,
      `${label} failed (${res.status}): ${errBody}`,
      res.status,
    );
  }

  try {
    return await readResponseJsonWithLimit(res, params.maxResponseBytes);
  } catch (err) {
    const tooLarge = err instanceof ResponseBodyTooLargeError;
    throw new AIProviderError(
      tooLarge ? "provider_request_failed" : params.invalidJsonCode,
      providerName,
      `${label} ${tooLarge ? "response exceeded size limit" : "returned invalid JSON"}`,
      res.status,
      { cause: err },
    );
  }
}
