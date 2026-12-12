import { type Context, Hono } from "hono";
import type { HonoAppEnv } from "../middleware/auth";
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
  registerGroupService,
  resolveServiceDeps,
  type ServiceRuntimeDeps,
  searchFactsService,
  searchNodesService,
} from "../services/graphiti";
import {
  BODY_LIMIT_64KB,
  BODY_LIMIT_512KB,
  createJsonBodyLimit,
  type DepsFactory,
  extractDestructiveInput,
  getAuthContext,
  handleRouteError,
  readJsonBody,
} from "./_shared";

export {
  BODY_LIMIT_64KB,
  BODY_LIMIT_512KB,
  createJsonBodyLimit,
  handleRouteError,
  parseDryRunQuery,
  readJsonBody,
  readOptionalJsonBody,
} from "./_shared";

export interface CoreRoutesOptions {
  depsFactory?: DepsFactory;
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
      const input = await extractDestructiveInput(c, { uuid }, { queryOverridesBody: true });

      const result = await deleteEpisodeService(deps, auth, input as never);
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
      const input = await extractDestructiveInput(c, { uuid }, { queryOverridesBody: true });

      const result = await deleteEdgeService(deps, auth, input as never);
      return c.json(result, 200);
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  return router;
}
