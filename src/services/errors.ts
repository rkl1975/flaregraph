import type { ZodError, ZodType } from "zod";
import { AIProviderError } from "../ai/errors";
import { AuthError } from "../auth/types";
import type { StructuredLogger } from "../observability/logger";
import { redactObject, redactText } from "../observability/redact";

export type ServiceErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503;

export class ServiceError extends Error {
  readonly status: ServiceErrorStatus;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: ServiceErrorStatus,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function assertNoEpisodeConflict(
  uuid: string,
  existingGroupId: string,
  incomingGroupId: string,
  contentMatches: boolean,
  options?: { exposeExistingGroup?: boolean },
): void {
  if (existingGroupId !== incomingGroupId) {
    throw new ServiceError(
      409,
      "episode_group_conflict",
      options?.exposeExistingGroup === false
        ? "Cannot overwrite existing episode in a different group"
        : `Episode '${uuid}' already exists in group '${existingGroupId}'`,
    );
  }
  if (!contentMatches) {
    throw new ServiceError(
      409,
      "episode_conflict",
      `Episode '${uuid}' already exists with different content`,
    );
  }
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export class InputValidationError extends Error {
  readonly status = 400 as const;
  readonly code = "validation_error" as const;
  readonly issues: ValidationIssue[];

  constructor(zodError: ZodError) {
    super("Request validation failed");
    this.name = "InputValidationError";
    this.issues = zodError.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join("."),
      code: issue.code,
      message: redactText(issue.message),
    }));
  }
}

export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new InputValidationError(result.error);
  }
  return result.data;
}

const SAFE_ERROR_DETAIL_KEYS_BY_CODE: Readonly<Record<string, readonly string[]>> = {
  confirm_token_required: ["hint"],
  unknown_group: ["valid_groups"],
  provider_misconfigured: ["provider"],
  provider_request_failed: ["provider"],
  unsupported_provider: ["provider"],
  ssrf_blocked: ["provider"],
  ssrf_redirect_blocked: ["provider"],
  malformed_structured_output: ["provider"],
  invalid_decision_output: ["provider"],
  invalid_embedding_dimensions: ["provider"],
};

const SQLITE_CONSTRAINT_PATTERN =
  /SQLITE_CONSTRAINT|FOREIGN KEY constraint failed|UNIQUE constraint failed|NOT NULL constraint failed|CHECK constraint failed/i;

function isSqliteConstraintError(err: Error): boolean {
  if (SQLITE_CONSTRAINT_PATTERN.test(err.message)) {
    return true;
  }
  if (err.cause instanceof Error && SQLITE_CONSTRAINT_PATTERN.test(err.cause.message)) {
    return true;
  }
  return false;
}

function mapAiProviderErrorStatus(err: AIProviderError): ServiceErrorStatus {
  switch (err.code) {
    case "provider_misconfigured":
      return 503;
    case "unsupported_provider":
      return 400;
    case "ssrf_blocked":
    case "ssrf_redirect_blocked":
      return 403;
    case "malformed_structured_output":
    case "invalid_decision_output":
    case "invalid_embedding_dimensions":
    case "provider_request_failed":
      return 502;
  }
}

function extractAllowlistedDetails(
  code: string,
  details: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!details) {
    return {};
  }
  const allowedKeys = SAFE_ERROR_DETAIL_KEYS_BY_CODE[code];
  if (!allowedKeys) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (Object.hasOwn(details, key) && details[key] !== undefined) {
      out[key] = redactObject(details[key]);
    }
  }
  return out;
}

export interface ErrorEnvelopeOptions {
  requestId?: string;
  logger?: StructuredLogger;
}

export interface ErrorEnvelope {
  status: ServiceErrorStatus;
  body: Record<string, unknown>;
}

export function toErrorEnvelope(err: unknown, options?: ErrorEnvelopeOptions): ErrorEnvelope {
  const requestId = options?.requestId;
  const logger = options?.logger;

  if (err instanceof AuthError || err instanceof ServiceError) {
    const details =
      "details" in err && typeof err.details === "object" && err.details !== null
        ? (err.details as Record<string, unknown>)
        : undefined;
    const body: Record<string, unknown> = {
      error: err.code,
      message: redactText(err.message),
      ...extractAllowlistedDetails(err.code, details),
    };
    if (err.code === "confirm_token_required" && body.hint === undefined) {
      body.hint = "Call with dry_run=true first";
    }
    if (err.status === 500 && requestId) {
      body.request_id = requestId;
    }
    return {
      status: err.status,
      body,
    };
  }

  if (err instanceof AIProviderError) {
    logger?.error("AI provider error", {
      code: err.code,
      provider: err.provider,
      error: err,
      ...(requestId ? { request_id: requestId } : {}),
    });
    const status = mapAiProviderErrorStatus(err);
    const clientMessage =
      err.code === "provider_request_failed"
        ? "Upstream AI provider request failed"
        : redactText(err.message);
    return {
      status,
      body: {
        error: err.code,
        provider: err.provider,
        message: clientMessage,
      },
    };
  }

  if (err instanceof InputValidationError) {
    return {
      status: 400,
      body: {
        error: "validation_error",
        message: "Request validation failed",
        issues: err.issues.map((issue) => ({
          path: issue.path,
          code: issue.code,
          message: redactText(issue.message),
        })),
      },
    };
  }

  if (err instanceof Error && isSqliteConstraintError(err)) {
    logger?.warn("Database constraint violation", {
      error: err,
      ...(requestId ? { request_id: requestId } : {}),
    });
    return {
      status: 400,
      body: {
        error: "constraint_violation",
        message: "Database constraint violation",
      },
    };
  }

  logger?.error("Unhandled error", {
    error: err,
    ...(requestId ? { request_id: requestId } : {}),
  });

  return {
    status: 500,
    body: {
      error: "internal_error",
      message: "Internal server error",
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}
