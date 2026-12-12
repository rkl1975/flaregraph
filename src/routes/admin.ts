import { type Context, Hono } from "hono";
import type { HonoAppEnv } from "../middleware/auth";
import {
  clearGraphService,
  createKeyService,
  createTenantService,
  importRecordsService,
  listDlqService,
  reembedGraphService,
  replayDlqService,
  resolveServiceDeps,
  revokeKeyService,
  type ServiceRuntimeDeps,
} from "../services/graphiti";
import {
  BODY_LIMIT_64KB,
  BODY_LIMIT_512KB,
  createJsonBodyLimit,
  type DepsFactory,
  extractDestructiveInput,
  getAuthContext,
  handleRouteError,
  parseBooleanQuery,
  readJsonBody,
  readOptionalJsonBody,
} from "./_shared";

export interface AdminRoutesOptions {
  depsFactory?: DepsFactory;
}

export function createAdminRoutes(options?: AdminRoutesOptions): Hono<HonoAppEnv> {
  const router = new Hono<HonoAppEnv>();
  const adminBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);
  const importBodyLimit = createJsonBodyLimit(BODY_LIMIT_512KB);

  const getDeps = (c: Context<HonoAppEnv>): ServiceRuntimeDeps => {
    const overrides = options?.depsFactory?.(c.env);
    return resolveServiceDeps(c.env, overrides);
  };

  router.onError((err, c) => {
    const logger = options?.depsFactory?.(c.env)?.logger;
    return handleRouteError(c, err, logger);
  });

  router.post("/v1/graph/clear", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const input = await extractDestructiveInput(c);

      const result = await clearGraphService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/tenants", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await createTenantService(deps, auth, body as never);
      return c.json(result, 201);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/keys", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await createKeyService(deps, auth, body as never);
      return c.json(result, 201);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/keys/:id/revoke", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const id = c.req.param("id");
      const input = await extractDestructiveInput(c, { id });

      const result = await revokeKeyService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/admin/dlq", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const tenantId = c.req.query("tenant_id");
      const groupId = c.req.query("group_id");
      const includeReplayed = parseBooleanQuery(
        c.req.query("include_replayed"),
        "include_replayed",
      );
      const rawLimit = c.req.query("limit");

      const input: Record<string, unknown> = {};
      if (tenantId !== undefined) {
        input.tenant_id = tenantId;
      }
      if (groupId !== undefined) {
        input.group_id = groupId;
      }
      if (includeReplayed !== undefined) {
        input.include_replayed = includeReplayed;
      }
      if (rawLimit !== undefined) {
        input.limit = /^\d+$/.test(rawLimit.trim())
          ? Number.parseInt(rawLimit.trim(), 10)
          : Number.NaN;
      }

      const result = await listDlqService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/dlq/:id/replay", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const id = c.req.param("id");
      const body = await readOptionalJsonBody(c);
      const queryTenantId = c.req.query("tenant_id");

      const input: Record<string, unknown> = {
        ...body,
        id,
      };
      if (queryTenantId !== undefined && input.tenant_id === undefined) {
        input.tenant_id = queryTenantId;
      }

      const result = await replayDlqService(deps, auth, input as never);
      return c.json(result, 202);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/import", importBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readJsonBody(c);
      const result = await importRecordsService(deps, auth, body as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/admin/reembed", adminBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const input = await extractDestructiveInput(c);

      const result = await reembedGraphService(deps, auth, input as never);
      return c.json(result, "confirm_token" in result ? 200 : 202);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  return router;
}
