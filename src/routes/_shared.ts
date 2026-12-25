import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type AuthContext, AuthError } from "../auth/types";
import type { HonoAppEnv } from "../middleware/auth";
import { createLogger, type StructuredLogger } from "../observability/logger";
import { resolveConfirmTokenFromRequest } from "../security/confirm-token";
import { ServiceError, toErrorEnvelope } from "../services/errors";
import {
  type ResolveServiceDepsOverrides,
  resolveServiceDeps,
  type ServiceRuntimeDeps,
} from "../services/graphiti";
import type { AppEnv } from "../types/env";

export const BODY_LIMIT_64KB = 64 * 1024;
export const BODY_LIMIT_512KB = 512 * 1024;

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export type DepsFactory = (
  env: AppEnv,
) => Partial<ServiceRuntimeDeps> | ResolveServiceDepsOverrides;

export function getContextRequestId(c: Context<HonoAppEnv>): string | undefined {
  const fromContext = c.get("requestId");
  if (typeof fromContext === "string" && fromContext.length > 0) {
    return fromContext;
  }
  const fromHeader = c.req.header("X-Request-Id")?.trim();
  if (fromHeader && SAFE_REQUEST_ID_PATTERN.test(fromHeader)) {
    return fromHeader;
  }
  return undefined;
}

export function safeGetLoggerFromDepsFactory(
  depsFactory: DepsFactory | undefined,
  env: AppEnv,
): StructuredLogger | undefined {
  if (!depsFactory) {
    return undefined;
  }
  try {
    return depsFactory(env)?.logger;
  } catch {
    return undefined;
  }
}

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

export function handleRouteError(
  c: Context<HonoAppEnv>,
  err: unknown,
  logger?: StructuredLogger,
): Response {
  const effectiveLogger = logger ?? createLogger({ component: "http-routes" });
  const requestId = getContextRequestId(c);
  const { status, body } = toErrorEnvelope(err, {
    logger: effectiveLogger,
    requestId,
  });
  return c.json(body, status as ContentfulStatusCode);
}

export interface ServiceRouterContext {
  router: Hono<HonoAppEnv>;
  getDeps: (c: Context<HonoAppEnv>) => ServiceRuntimeDeps;
}

export function createServiceRouter(depsFactory?: DepsFactory): ServiceRouterContext {
  const router = new Hono<HonoAppEnv>();

  const getDeps = (c: Context<HonoAppEnv>): ServiceRuntimeDeps => {
    const overrides = depsFactory?.(c.env);
    return resolveServiceDeps(c.env, overrides);
  };

  router.onError((err, c) => {
    const logger = safeGetLoggerFromDepsFactory(depsFactory, c.env);
    return handleRouteError(c, err, logger);
  });

  return { router, getDeps };
}

export async function readJsonBody(c: Context<HonoAppEnv>): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new ServiceError(400, "invalid_json", "Request body must be valid JSON");
    }
    throw err;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ServiceError(400, "invalid_input", "Request body must be a JSON object");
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
    throw new ServiceError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ServiceError(400, "invalid_input", "Request body must be a JSON object");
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

export function parseOptionalIntQuery(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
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
  acceptGroupId?: boolean;
  acceptGroupIds?: boolean;
}

function parseGroupIdsQuery(c: Context<HonoAppEnv>): string[] | undefined {
  const rawValues = c.req.queries("group_ids");
  if (!rawValues || rawValues.length === 0) {
    return undefined;
  }
  const groups: string[] = [];
  for (const raw of rawValues) {
    const parts = raw.split(",");
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length === 0) {
        throw new AuthError(
          400,
          "invalid_input",
          "group_ids query parameter must contain non-empty group IDs",
        );
      }
      groups.push(trimmed);
    }
  }
  return groups;
}

function applyQueryFieldPrecedence(
  input: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  queryValue: unknown,
  queryOverridesBody: boolean,
): void {
  if (queryValue === undefined) {
    return;
  }
  if (queryOverridesBody) {
    input[snakeKey] = queryValue;
    delete input[camelKey];
    return;
  }
  if (input[snakeKey] === undefined && input[camelKey] === undefined) {
    input[snakeKey] = queryValue;
  }
}

export async function extractDestructiveInput(
  c: Context<HonoAppEnv>,
  extra?: Record<string, unknown>,
  options?: ExtractDestructiveInputOptions,
): Promise<Record<string, unknown>> {
  const allowedQueryKeys = new Set<string>(["dry_run", "tenant_id"]);
  if (options?.acceptGroupId) {
    allowedQueryKeys.add("group_id");
  }
  if (options?.acceptGroupIds) {
    allowedQueryKeys.add("group_ids");
  }
  const url = new URL(c.req.url);
  for (const key of url.searchParams.keys()) {
    if (!allowedQueryKeys.has(key)) {
      throw new AuthError(400, "invalid_input", `Unsupported query parameter '${key}'`);
    }
  }

  const body = await readOptionalJsonBody(c);
  const queryDryRun = parseBooleanQuery(c.req.query("dry_run"), "dry_run");
  const queryTenantId = c.req.query("tenant_id");
  let queryGroupId: string | undefined;
  if (options?.acceptGroupId) {
    const groupIdValues = c.req.queries("group_id");
    if (groupIdValues && groupIdValues.length > 1) {
      throw new AuthError(400, "invalid_input", "group_id query parameter must not be repeated");
    }
    const rawGroupId = groupIdValues?.[0];
    if (rawGroupId !== undefined) {
      const trimmed = rawGroupId.trim();
      if (trimmed.length === 0) {
        throw new AuthError(400, "invalid_input", "group_id query parameter must be non-empty");
      }
      queryGroupId = trimmed;
    }
  }
  const queryGroupIds = options?.acceptGroupIds ? parseGroupIdsQuery(c) : undefined;
  const bodyToken = typeof body.confirm_token === "string" ? body.confirm_token : undefined;
  const confirmToken = resolveConfirmTokenFromRequest(bodyToken, c.req.header("X-Confirm-Token"));

  const input: Record<string, unknown> = {
    ...body,
    ...extra,
  };
  const queryOverridesBody = Boolean(options?.queryOverridesBody);
  applyQueryFieldPrecedence(input, "tenant_id", "tenantId", queryTenantId, queryOverridesBody);
  applyQueryFieldPrecedence(input, "group_id", "groupId", queryGroupId, queryOverridesBody);
  applyQueryFieldPrecedence(input, "group_ids", "groupIds", queryGroupIds, queryOverridesBody);
  if (queryDryRun !== undefined) {
    input.dry_run = queryDryRun;
  }
  if (confirmToken !== undefined) {
    input.confirm_token = confirmToken;
  }
  return input;
}
