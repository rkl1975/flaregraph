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
