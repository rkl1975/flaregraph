import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { AIProviderError } from "../ai/provider";
import { type AuthContext, AuthError } from "../auth/scopes";
import type { HonoAppEnv } from "../middleware/auth";
import { createLogger, redactText, type StructuredLogger } from "../observability/logger";
import { resolveConfirmTokenFromRequest } from "../security/confirm-token";
import {
  type ResolveServiceDepsOverrides,
  ServiceError,
  type ServiceRuntimeDeps,
} from "../services/graphiti";
import type { AppEnv } from "../types/env";

export const BODY_LIMIT_64KB = 64 * 1024;
export const BODY_LIMIT_512KB = 512 * 1024;

export type DepsFactory = (
  env: AppEnv,
) => Partial<ServiceRuntimeDeps> | ResolveServiceDepsOverrides;

export function createJsonBodyLimit(maxSizeBytes: number) {
  return bodyLimit({
    maxSize: maxSizeBytes,
    onError: (c) => {
      return c.json(
        {
          error: "payload_too_large",
          message: `Request body exceeds ${maxSizeBytes} byte limit`,
        },
        413,
      );
    },
  });
}

function mapAiProviderErrorStatus(err: AIProviderError): ContentfulStatusCode {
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

export function handleRouteError(
  c: Context<HonoAppEnv>,
  err: unknown,
  logger?: StructuredLogger,
): Response {
  if (err instanceof AuthError) {
    const body: Record<string, unknown> = {
      error: err.code,
      message: redactText(err.message),
    };
    if (err.code === "confirm_token_required") {
      body.hint = "Call with dry_run=true first";
    }
    return c.json(body, err.status as ContentfulStatusCode);
  }

  if (err instanceof ServiceError) {
    return c.json(
      {
        error: err.code,
        message: redactText(err.message),
      },
      err.status as ContentfulStatusCode,
    );
  }

  if (err instanceof AIProviderError) {
    const effectiveLogger = logger ?? createLogger({ component: "http-routes" });
    effectiveLogger.error("AI provider error", {
      code: err.code,
      provider: err.provider,
      error: err,
    });
    const status = mapAiProviderErrorStatus(err);
    const clientMessage =
      err.code === "provider_request_failed"
        ? "Upstream AI provider request failed"
        : redactText(err.message);
    return c.json(
      {
        error: err.code,
        provider: err.provider,
        message: clientMessage,
      },
      status,
    );
  }

  if (err instanceof ZodError) {
    return c.json(
      {
        error: "validation_error",
        message: "Request validation failed",
        issues: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: redactText(issue.message),
          code: issue.code,
        })),
      },
      400,
    );
  }

  if (err instanceof SyntaxError) {
    return c.json(
      {
        error: "invalid_json",
        message: "Request body must be valid JSON",
      },
      400,
    );
  }

  if (
    err instanceof Error &&
    /SQLITE_CONSTRAINT|FOREIGN KEY constraint failed|UNIQUE constraint failed|NOT NULL constraint failed/i.test(
      err.message,
    )
  ) {
    return c.json(
      {
        error: "constraint_violation",
        message: redactText(err.message),
      },
      400,
    );
  }

  const effectiveLogger = logger ?? createLogger({ component: "http-routes" });
  effectiveLogger.error("Unhandled route error", { error: err });

  return c.json(
    {
      error: "internal_error",
      message: "Internal server error",
    },
    500,
  );
}

export async function readJsonBody(c: Context<HonoAppEnv>): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw err;
    }
    throw new AuthError(400, "invalid_json", "Request body must be valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AuthError(400, "invalid_input", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export async function readOptionalJsonBody(
  c: Context<HonoAppEnv>,
): Promise<Record<string, unknown>> {
  const contentLength = c.req.header("content-length");
  if (contentLength === "0") {
    return {};
  }
  const text = await c.req.text();
  if (text.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AuthError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AuthError(400, "invalid_input", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function parseBooleanQuery(raw: string | undefined, fieldName: string): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new AuthError(400, "invalid_input", `${fieldName} query parameter must be a boolean`);
}

export function parseDryRunQuery(raw: string | undefined): boolean | undefined {
  return parseBooleanQuery(raw, "dry_run");
}

export function getAuthContext(c: Context<HonoAppEnv>): AuthContext {
  const auth = c.get("auth");
  if (!auth) {
    throw new AuthError(401, "unauthorized", "Missing authentication context");
  }
  return auth;
}

export interface ExtractDestructiveInputOptions {
  queryOverridesBody?: boolean;
}

export async function extractDestructiveInput(
  c: Context<HonoAppEnv>,
  extra?: Record<string, unknown>,
  options?: ExtractDestructiveInputOptions,
): Promise<Record<string, unknown>> {
  const body = await readOptionalJsonBody(c);
  const queryDryRun = parseDryRunQuery(c.req.query("dry_run"));
  const bodyToken = typeof body.confirm_token === "string" ? body.confirm_token : undefined;
  const confirmToken = resolveConfirmTokenFromRequest(bodyToken, c.req.header("X-Confirm-Token"));

  if (options?.queryOverridesBody) {
    const bodyDryRun = typeof body.dry_run === "boolean" ? body.dry_run : undefined;
    const tenantId =
      c.req.query("tenant_id") ?? (typeof body.tenant_id === "string" ? body.tenant_id : undefined);

    return {
      ...extra,
      ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
      ...(queryDryRun !== undefined || bodyDryRun !== undefined
        ? { dry_run: queryDryRun ?? bodyDryRun }
        : {}),
      ...(confirmToken !== undefined ? { confirm_token: confirmToken } : {}),
    };
  }

  const queryTenantId = c.req.query("tenant_id");
  const input: Record<string, unknown> = {
    ...body,
    ...extra,
  };
  if (queryTenantId !== undefined && input.tenant_id === undefined) {
    input.tenant_id = queryTenantId;
  }
  if (queryDryRun !== undefined) {
    input.dry_run = queryDryRun;
  }
  if (confirmToken !== undefined) {
    input.confirm_token = confirmToken;
  }
  return input;
}
