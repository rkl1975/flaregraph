import { type Context, Hono } from "hono";
import { type AuthContext, AuthError } from "../auth/keys";
import type { HonoAppEnv } from "../middleware/auth";
import {
  buildCommunitiesService,
  listCommunitiesService,
  type ResolveServiceDepsOverrides,
  resolveServiceDeps,
  type ServiceRuntimeDeps,
  summarizeSagaService,
} from "../services/graphiti";
import type { AppEnv } from "../types/env";
import {
  BODY_LIMIT_64KB,
  createJsonBodyLimit,
  handleRouteError,
  readOptionalJsonBody,
} from "./core";

export interface SynthesisRoutesOptions {
  depsFactory?: (env: AppEnv) => Partial<ServiceRuntimeDeps> | ResolveServiceDepsOverrides;
}

function getAuthContext(c: Context<HonoAppEnv>): AuthContext {
  const auth = c.get("auth");
  if (!auth) {
    throw new AuthError(401, "unauthorized", "Missing authentication context");
  }
  return auth;
}

export function createSynthesisRoutes(options?: SynthesisRoutesOptions): Hono<HonoAppEnv> {
  const router = new Hono<HonoAppEnv>();
  const synthesisBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  const getDeps = (c: Context<HonoAppEnv>): ServiceRuntimeDeps => {
    const overrides = options?.depsFactory?.(c.env);
    return resolveServiceDeps(c.env, overrides);
  };

  router.onError((err, c) => {
    const logger = options?.depsFactory?.(c.env)?.logger;
    return handleRouteError(c, err, logger);
  });

  router.post("/v1/communities/build", synthesisBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const body = await readOptionalJsonBody(c);
      const result = await buildCommunitiesService(deps, auth, body as never);
      return c.json(result, 202);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.get("/v1/communities", async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const groupId = c.req.query("group_id");
      const tenantId = c.req.query("tenant_id");
      const rawLimit = c.req.query("limit");

      const input: Record<string, unknown> = {};
      if (groupId !== undefined) {
        input.group_id = groupId;
      }
      if (tenantId !== undefined) {
        input.tenant_id = tenantId;
      }
      if (rawLimit !== undefined) {
        input.limit = /^\d+$/.test(rawLimit.trim())
          ? Number.parseInt(rawLimit.trim(), 10)
          : Number.NaN;
      }

      const result = await listCommunitiesService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  router.post("/v1/sagas/:name/summarize", synthesisBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      deps = getDeps(c);
      const auth = getAuthContext(c);
      const name = c.req.param("name");
      const body = await readOptionalJsonBody(c);
      const queryGroupId = c.req.query("group_id");
      const queryTenantId = c.req.query("tenant_id");

      const input: Record<string, unknown> = {
        ...body,
        saga_name: name,
      };
      if (queryGroupId !== undefined && input.group_id === undefined) {
        input.group_id = queryGroupId;
      }
      if (queryTenantId !== undefined && input.tenant_id === undefined) {
        input.tenant_id = queryTenantId;
      }

      const result = await summarizeSagaService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  return router;
}
