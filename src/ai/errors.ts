import { redactText } from "../observability/logger";

export type AIProviderErrorCode =
  | "ssrf_blocked"
  | "ssrf_redirect_blocked"
  | "invalid_embedding_dimensions"
  | "malformed_structured_output"
  | "invalid_decision_output"
  | "provider_misconfigured"
  | "provider_request_failed"
  | "unsupported_provider";

export function redactConfiguredSecretValues(
  input: string,
  secrets: Array<string | null | undefined>,
): string {
  let redacted = input;
  for (const secret of secrets) {
    const value = secret?.trim();
    if (!value) {
      continue;
    }
    redacted = redacted.split(value).join("[REDACTED]");
  }
  return redactText(redacted);
}

export class AIProviderError extends Error {
  readonly code: AIProviderErrorCode;
  readonly provider: string;
  readonly status?: number;

  constructor(
    code: AIProviderErrorCode,
    provider: string,
    message: string,
    status?: number,
    options?: ErrorOptions,
  ) {
    super(redactText(message), options);
    this.name = "AIProviderError";
    this.code = code;
    this.provider = provider;
    this.status = status;
  }
}
