import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { AIProviderError } from "../ai/provider";
import { type AuthContext, AuthError } from "../auth/keys";
import type { HonoAppEnv } from "../middleware/auth";
import { createLogger, redactText, type StructuredLogger } from "../observability/logger";
import { resolveConfirmTokenFromRequest } from "../security/confirm-token";
import {
  addMemoryBatchService,
  addMemoryService,
  addTripletService,
  deleteEdgeService,
  deleteEpisodeService,
  getEdgeService,
  getEpisodeEntitiesService,
  getEpisodesService,
  getStatusService,
  listGroupsService,
  type ResolveServiceDepsOverrides,
  registerGroupService,
  resolveServiceDeps,
  ServiceError,
  type ServiceRuntimeDeps,
  searchFactsService,
  searchNodesService,
} from "../services/graphiti";
import type { AppEnv } from "../types/env";

export const BODY_LIMIT_64KB = 64 * 1024;
export const BODY_LIMIT_512KB = 512 * 1024;

export interface CoreRoutesOptions {
  depsFactory?: (env: AppEnv) => Partial<ServiceRuntimeDeps> | ResolveServiceDepsOverrides;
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

export function parseDryRunQuery(raw: string | undefined): boolean | undefined {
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
  throw new AuthError(400, "invalid_input", "dry_run query parameter must be a boolean");
}

function getAuthContext(c: Context<HonoAppEnv>): AuthContext {
  const auth = c.get("auth");
  if (!auth) {
    throw new AuthError(401, "unauthorized", "Missing authentication context");
  }
  return auth;
}

export function createCoreRoutes(options?: CoreRoutesOptions): Hono<HonoAppEnv> {
  const router = new Hono<HonoAppEnv>();
  const coreBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  const getDeps = (c: Context<HonoAppEnv>): ServiceRuntimeDeps => {
    const overrides = options?.depsFactory?.(c.env);
    return resolveServiceDeps(c.env, overrides);
  };

  router.onError((err, c) => {
    const logger = options?.depsFactory?.(c.env)?.logger;
    return handleRouteError(c, err, logger);
  });

  router.get("/health", (c) => {
    return c.json({ status: "ok" }, 200);
  });

  router.get("/v1/status", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const tenantId = c.req.query("tenant_id");
      const result = await getStatusService(
        deps,
        auth,
        tenantId !== undefined ? { tenant_id: tenantId } : undefined,
      );
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/groups", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const tenantId = c.req.query("tenant_id");
      const result = await listGroupsService(
        deps,
        auth,
        tenantId !== undefined ? { tenant_id: tenantId } : undefined,
      );
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/groups", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await registerGroupService(deps, auth, body as never);
      return c.json(result, result.created ? 201 : 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/episodes", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await addMemoryService(deps, auth, body as never);
      return c.json(result, 202);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  const batchBodyLimit = createJsonBodyLimit(BODY_LIMIT_512KB);

  router.post("/v1/episodes/batch", batchBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await addMemoryBatchService(deps, auth, body as never);
      return c.json(result, 202);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/episodes", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const groupId = c.req.query("group_id");
      const tenantId = c.req.query("tenant_id");
      const rawLastN = c.req.query("last_n");

      const input: Record<string, unknown> = {};
      if (groupId !== undefined) {
        input.group_id = groupId;
      }
      if (tenantId !== undefined) {
        input.tenant_id = tenantId;
      }
      if (rawLastN !== undefined) {
        input.last_n = /^\d+$/.test(rawLastN.trim())
          ? Number.parseInt(rawLastN.trim(), 10)
          : Number.NaN;
      }

      const result = await getEpisodesService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/episodes/:uuid/entities", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const uuid = c.req.param("uuid");
      const tenantId = c.req.query("tenant_id");
      const result = await getEpisodeEntitiesService(deps, auth, {
        uuid,
        ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
      });
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.delete("/v1/episodes/:uuid", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const uuid = c.req.param("uuid");
      const body = await readOptionalJsonBody(c);
      const queryDryRun = parseDryRunQuery(c.req.query("dry_run"));
      const bodyDryRun = typeof body.dry_run === "boolean" ? body.dry_run : undefined;
      const bodyToken = typeof body.confirm_token === "string" ? body.confirm_token : undefined;
      const confirmToken = resolveConfirmTokenFromRequest(
        bodyToken,
        c.req.header("X-Confirm-Token"),
      );
      const tenantId =
        c.req.query("tenant_id") ??
        (typeof body.tenant_id === "string" ? body.tenant_id : undefined);

      const result = await deleteEpisodeService(deps, auth, {
        uuid,
        ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
        ...(queryDryRun !== undefined || bodyDryRun !== undefined
          ? { dry_run: queryDryRun ?? bodyDryRun }
          : {}),
        ...(confirmToken !== undefined ? { confirm_token: confirmToken } : {}),
      });
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/triplets", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await addTripletService(deps, auth, body as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/search/facts", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await searchFactsService(deps, auth, body as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/search/nodes", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await searchNodesService(deps, auth, body as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/edges/:uuid", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const uuid = c.req.param("uuid");
      const tenantId = c.req.query("tenant_id");
      const edge = await getEdgeService(deps, auth, {
        uuid,
        ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
      });
      return c.json(edge, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.delete("/v1/edges/:uuid", coreBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const uuid = c.req.param("uuid");
      const body = await readOptionalJsonBody(c);
      const queryDryRun = parseDryRunQuery(c.req.query("dry_run"));
      const bodyDryRun = typeof body.dry_run === "boolean" ? body.dry_run : undefined;
      const bodyToken = typeof body.confirm_token === "string" ? body.confirm_token : undefined;
      const confirmToken = resolveConfirmTokenFromRequest(
        bodyToken,
        c.req.header("X-Confirm-Token"),
      );
      const tenantId =
        c.req.query("tenant_id") ??
        (typeof body.tenant_id === "string" ? body.tenant_id : undefined);

      const result = await deleteEdgeService(deps, auth, {
        uuid,
        ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
        ...(queryDryRun !== undefined || bodyDryRun !== undefined
          ? { dry_run: queryDryRun ?? bodyDryRun }
          : {}),
        ...(confirmToken !== undefined ? { confirm_token: confirmToken } : {}),
      });
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  return router;
}
