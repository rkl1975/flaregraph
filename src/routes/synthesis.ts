import { type Context, Hono } from "hono";
import type { HonoAppEnv } from "../middleware/auth";
import {
  buildCommunitiesService,
  listCommunitiesService,
  resolveServiceDeps,
  type ServiceRuntimeDeps,
  summarizeSagaService,
} from "../services/graphiti";
import {
  BODY_LIMIT_64KB,
  createJsonBodyLimit,
  type DepsFactory,
  extractDestructiveInput,
  getAuthContext,
  handleRouteError,
  parseOptionalIntQuery,
  readOptionalJsonBody,
  safeGetLoggerFromDepsFactory,
} from "./_shared";

export interface SynthesisRoutesOptions {
  depsFactory?: DepsFactory;
}

export function createSynthesisRoutes(options?: SynthesisRoutesOptions): Hono<HonoAppEnv> {
  const router = new Hono<HonoAppEnv>();
  const synthesisBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  const getDeps = (c: Context<HonoAppEnv>): ServiceRuntimeDeps => {
    const overrides = options?.depsFactory?.(c.env);
    return resolveServiceDeps(c.env, overrides);
  };

  router.onError((err, c) => {
    const logger = safeGetLoggerFromDepsFactory(options?.depsFactory, c.env);
    return handleRouteError(c, err, logger);
  });

  router.post("/v1/communities/build", synthesisBodyLimit, async (c) => {
    const deps = getDeps(c);
    const auth = getAuthContext(c);
    const input = await extractDestructiveInput(c);
    const result = await buildCommunitiesService(deps, auth, input);
    return c.json(result, "confirm_token" in result ? 200 : 202);
  });

  router.get("/v1/communities", async (c) => {
    const deps = getDeps(c);
    const auth = getAuthContext(c);
    const groupId = c.req.query("group_id");
    const tenantId = c.req.query("tenant_id");
    const limit = parseOptionalIntQuery(c.req.query("limit"));

    const input: Record<string, unknown> = {};
    if (groupId !== undefined) {
      input.group_id = groupId;
    }
    if (tenantId !== undefined) {
      input.tenant_id = tenantId;
    }
    if (limit !== undefined) {
      input.limit = limit;
    }

    const result = await listCommunitiesService(deps, auth, input);
    return c.json(result, 200);
  });

  router.post("/v1/sagas/:name/summarize", synthesisBodyLimit, async (c) => {
    const deps = getDeps(c);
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

    const result = await summarizeSagaService(deps, auth, input);
    return c.json(result, 200);
  });

  return router;
}
