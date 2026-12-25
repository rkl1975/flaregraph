import type { Hono } from "hono";
import type { HonoAppEnv } from "../middleware/auth";
import {
  buildCommunitiesService,
  listCommunitiesService,
  summarizeSagaService,
} from "../services/graphiti";
import {
  BODY_LIMIT_64KB,
  createJsonBodyLimit,
  createServiceRouter,
  type DepsFactory,
  extractDestructiveInput,
  getAuthContext,
  parseOptionalIntQuery,
  readOptionalJsonBody,
} from "./_shared";

export interface SynthesisRoutesOptions {
  depsFactory?: DepsFactory;
}

export function createSynthesisRoutes(options?: SynthesisRoutesOptions): Hono<HonoAppEnv> {
  const { router, getDeps } = createServiceRouter(options?.depsFactory);
  const synthesisBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  router.post("/v1/communities/build", synthesisBodyLimit, async (c) => {
    const deps = getDeps(c);
    const auth = getAuthContext(c);
    const input = await extractDestructiveInput(c, undefined, { acceptGroupId: true });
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
