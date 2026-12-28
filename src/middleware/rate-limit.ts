import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { MAX_BATCH_EPISODES } from "../schemas/primitives";
import { consumeTenantBudget, refundTenantBudget, type UsageMetric } from "../services/usage";
import type { RateLimitBinding } from "../types/env";
import type { HonoAppEnv } from "./auth";

/** Matches the `simple.period` (seconds) configured for both limiters in `wrangler.jsonc`. */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

export interface BudgetCharge {
  metric: UsageMetric;
  cost: number;
}

const AI_CALL_ROUTES: ReadonlyArray<RegExp> = [
  /^\/v1\/search\/(?:facts|nodes)$/,
  /^\/v1\/sagas\/[^/]+\/summarize$/,
];

const POST_WORKFLOW_ROUTES: ReadonlyArray<RegExp> = [
  /^\/v1\/episodes$/,
  /^\/v1\/triplets$/,
  /^\/v1\/communities\/build$/,
  /^\/v1\/graph\/clear$/,
  /^\/v1\/groups$/,
  /^\/v1\/admin\/tenants$/,
  /^\/v1\/admin\/keys$/,
  /^\/v1\/admin\/keys\/[^/]+\/revoke$/,
  /^\/v1\/admin\/dlq\/[^/]+\/replay$/,
  /^\/v1\/admin\/import$/,
  /^\/v1\/admin\/reembed$/,
];

const DELETE_WORKFLOW_ROUTES: ReadonlyArray<RegExp> = [
  /^\/v1\/episodes\/[^/]+$/,
  /^\/v1\/edges\/[^/]+$/,
];

/**
 * Maps a matched REST request to its tenant daily budget charge. Unknown routes are
 * skipped so arbitrary 404 probes cannot drain a tenant budget; MCP tool calls are
 * charged per JSON-RPC tool in the MCP handler instead of per HTTP request.
 */
export function resolveBudgetCharge(method: string, path: string): BudgetCharge | null {
  if (method === "POST" && path === "/v1/episodes/batch") {
    return { metric: "workflows", cost: MAX_BATCH_EPISODES };
  }
  if (method === "POST" && AI_CALL_ROUTES.some((pattern) => pattern.test(path))) {
    return { metric: "ai_calls", cost: 1 };
  }
  if (method === "POST" && POST_WORKFLOW_ROUTES.some((pattern) => pattern.test(path))) {
    return { metric: "workflows", cost: 1 };
  }
  if (method === "DELETE" && DELETE_WORKFLOW_ROUTES.some((pattern) => pattern.test(path))) {
    return { metric: "workflows", cost: 1 };
  }
  return null;
}

export function clientIpKey(headers: Headers): string {
  const ip = headers.get("CF-Connecting-IP")?.trim();
  return `ip:${ip || "unknown"}`;
}

function rateLimitedResponse(c: Context<HonoAppEnv>, message: string) {
  c.header("Retry-After", String(RATE_LIMIT_PERIOD_SECONDS));
  return c.json({ error: "rate_limited", message }, 429);
}

function missingBindingResponse(c: Context<HonoAppEnv>, binding: string) {
  return c.json({ error: "server_misconfigured", message: `${binding} is not configured` }, 503);
}

async function isAllowed(binding: RateLimitBinding, key: string): Promise<boolean> {
  const outcome = await binding.limit({ key });
  return outcome.success;
}

/** Pre-auth per-client-IP limiter that also throttles invalid-credential floods. */
export function anonymousRateLimitMiddleware() {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    const binding = c.env.ANON_RATE_LIMITER;
    if (!binding) {
      return missingBindingResponse(c, "ANON_RATE_LIMITER");
    }
    if (!(await isAllowed(binding, clientIpKey(c.req.raw.headers)))) {
      return rateLimitedResponse(c, "Too many requests from this client; retry later");
    }
    await next();
  });
}

/** Post-auth limiter keyed by tenant and API key id. */
export function tenantRateLimitMiddleware() {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    const binding = c.env.TENANT_RATE_LIMITER;
    if (!binding) {
      return missingBindingResponse(c, "TENANT_RATE_LIMITER");
    }
    const auth = c.get("auth");
    if (!(await isAllowed(binding, `key:${auth.tenantId}:${auth.keyId}`))) {
      return rateLimitedResponse(c, "Too many requests for this API key; retry later");
    }
    await next();
  });
}

/**
 * Post-auth per-tenant daily AI/workflow budget. The platform bootstrap principal is
 * exempt because it is not a tenant and is already bounded by the rate limiters.
 */
export function tenantBudgetMiddleware(options?: { nowMs?: () => number }) {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    const auth = c.get("auth");
    const charge = resolveBudgetCharge(c.req.method, c.req.path);
    if (!charge || auth.kind === "bootstrap") {
      await next();
      return;
    }
    const nowMs = options?.nowMs?.() ?? Date.now();
    const budgetParams = {
      tenantId: auth.tenantId,
      metric: charge.metric,
      cost: charge.cost,
      nowMs,
    };
    const outcome = await consumeTenantBudget(c.env.DB, c.env, budgetParams);
    if (!outcome.allowed) {
      c.header("Retry-After", String(outcome.retryAfterSeconds));
      return c.json(
        {
          error: "tenant_budget_exceeded",
          message: `Tenant daily ${charge.metric} budget of ${outcome.limit} is exhausted; retry after the UTC day resets`,
        },
        429,
      );
    }
    await next();
    // Client-side rejections (auth/scope/validation/404) must not drain tenant budgets.
    if (c.res && c.res.status >= 400 && c.res.status < 500) {
      await refundTenantBudget(c.env.DB, budgetParams);
    }
  });
}
