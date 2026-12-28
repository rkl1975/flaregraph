import { Hono } from "hono";
import { createJwksCache } from "./auth/cloudflare-access";
import { createMcpRoutes } from "./mcp/server";
import { authMiddleware, type HonoAppEnv } from "./middleware/auth";
import { requestLoggingMiddleware } from "./middleware/logging";
import {
  anonymousRateLimitMiddleware,
  tenantBudgetMiddleware,
  tenantRateLimitMiddleware,
} from "./middleware/rate-limit";
import { securityHeadersMiddleware } from "./middleware/security-headers";
import { createLogger } from "./observability/logger";
import { handleRouteError, safeGetLoggerFromDepsFactory } from "./routes/_shared";
import { createAdminRoutes } from "./routes/admin";
import { createCoreRoutes } from "./routes/core";
import { createSynthesisRoutes } from "./routes/synthesis";
import type { ResolveServiceDepsOverrides, ServiceRuntimeDeps } from "./services/graphiti";
import type { AppEnv } from "./types/env";
import { AddEpisodeWorkflow } from "./workflows/add-episode";
import { BuildCommunitiesWorkflow } from "./workflows/build-communities";
import { handleIngestDlqBatch, handleIngestQueueBatch } from "./workflows/ingest-queue";
import { ReembedGraphWorkflow } from "./workflows/reembed-graph";
import { runScheduledCommunities } from "./workflows/scheduled-communities";

export interface CreateAppOptions {
  depsFactory?: (env: AppEnv) => Partial<ServiceRuntimeDeps> | ResolveServiceDepsOverrides;
  authOptions?: {
    fetchImpl?: typeof fetch;
    nowMs?: () => number;
  };
}

export function createApp(options?: CreateAppOptions): Hono<HonoAppEnv> {
  const app = new Hono<HonoAppEnv>();

  app.onError((err, c) => {
    const logger = safeGetLoggerFromDepsFactory(options?.depsFactory, c.env);
    return handleRouteError(c, err, logger);
  });

  app.use("*", securityHeadersMiddleware());
  app.use("/v1/*", requestLoggingMiddleware());
  app.use("/mcp", requestLoggingMiddleware());

  app.get("/health", (c) => {
    return c.json({ status: "ok" }, 200);
  });

  const jwksCache = createJwksCache();
  const authOptions = { ...options?.authOptions, jwksCache };
  const budgetOptions = { nowMs: options?.authOptions?.nowMs };
  for (const path of ["/v1/*", "/mcp"]) {
    app.use(path, anonymousRateLimitMiddleware());
    app.use(path, authMiddleware(authOptions));
    app.use(path, tenantRateLimitMiddleware());
    app.use(path, tenantBudgetMiddleware(budgetOptions));
  }

  const routeOptions = options?.depsFactory ? { depsFactory: options.depsFactory } : undefined;
  app.route("/", createCoreRoutes(routeOptions));
  app.route("/", createAdminRoutes(routeOptions));
  app.route("/", createSynthesisRoutes(routeOptions));
  app.route("/", createMcpRoutes(routeOptions));

  app.notFound((c) => {
    return c.json({ error: "not_found", message: "Route not found" }, 404);
  });

  return app;
}

export const app = createApp();

export { AddEpisodeWorkflow, BuildCommunitiesWorkflow, ReembedGraphWorkflow };

export default {
  fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): void {
    const logger = createLogger({ component: "scheduled" });
    ctx.waitUntil(
      runScheduledCommunities(env, { logger }).catch((err) => {
        logger.error("scheduled_handler_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    );
  },
  async queue(batch: MessageBatch<unknown>, env: AppEnv): Promise<void> {
    if (
      batch.queue === "flaregraph-ingest-dlq" ||
      batch.queue === "flaregraph-ingest-dlq-staging"
    ) {
      const logger = createLogger({ component: "ingest-dlq" });
      await handleIngestDlqBatch(batch, env, { logger });
      return;
    }
    const logger = createLogger({ component: "ingest-queue" });
    await handleIngestQueueBatch(
      batch as MessageBatch<import("./types/workflows").AddEpisodeParams>,
      env,
      { logger },
    );
  },
} satisfies ExportedHandler<AppEnv>;
