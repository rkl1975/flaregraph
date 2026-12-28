import { readTenantBudgetConfig } from "../config/env";
import type { AppEnv } from "../types/env";

export type UsageMetric = "ai_calls" | "workflows";

const DAY_MS = 86_400_000;

export interface ConsumeTenantBudgetParams {
  tenantId: string;
  metric: UsageMetric;
  cost: number;
  nowMs: number;
}

export type TenantBudgetOutcome =
  | { allowed: true; used: number; limit: number }
  | { allowed: false; limit: number; retryAfterSeconds: number };

const MCP_AI_TOOLS = new Set(["search_memory_facts", "search_nodes", "summarize_saga"]);
const MCP_WORKFLOW_TOOLS = new Set([
  "add_memory",
  "add_triplet",
  "delete_episode",
  "delete_entity_edge",
  "build_communities",
  "clear_graph",
  "register_group",
]);

export function resolveMcpBudgetCharge(
  toolName: string,
): { metric: UsageMetric; cost: number } | null {
  if (MCP_AI_TOOLS.has(toolName)) {
    return { metric: "ai_calls", cost: 1 };
  }
  if (MCP_WORKFLOW_TOOLS.has(toolName)) {
    return { metric: "workflows", cost: 1 };
  }
  return null;
}

export function utcDayWindowStart(nowMs: number): number {
  return Math.floor(nowMs / DAY_MS) * DAY_MS;
}

function readMetricLimit(env: Partial<AppEnv>, metric: UsageMetric): number {
  const config = readTenantBudgetConfig(env);
  return metric === "ai_calls" ? config.dailyAiCallLimit : config.dailyWorkflowLimit;
}

/**
 * Atomically charges `cost` units against the tenant's UTC-day budget for `metric`.
 * The conditional upsert only increments while `used + cost <= limit`, so concurrent
 * requests can never push a counter past its limit (no read-then-write race).
 */
export async function consumeTenantBudget(
  db: D1Database,
  env: Partial<AppEnv>,
  params: ConsumeTenantBudgetParams,
): Promise<TenantBudgetOutcome> {
  if (!Number.isSafeInteger(params.cost) || params.cost < 1) {
    throw new RangeError("Tenant budget cost must be a positive integer");
  }
  const limit = readMetricLimit(env, params.metric);
  const windowStart = utcDayWindowStart(params.nowMs);
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + DAY_MS - params.nowMs) / 1000));
  if (params.cost > limit) {
    return { allowed: false, limit, retryAfterSeconds };
  }

  const row = await db
    .prepare(
      `INSERT INTO tenant_usage_counters (tenant_id, metric, window_start, used, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, metric, window_start) DO UPDATE
         SET used = tenant_usage_counters.used + excluded.used,
             updated_at = excluded.updated_at
         WHERE tenant_usage_counters.tenant_id = excluded.tenant_id
           AND tenant_usage_counters.used + excluded.used <= ?
       RETURNING used`,
    )
    .bind(params.tenantId, params.metric, windowStart, params.cost, params.nowMs, limit)
    .first<{ used: number }>();

  if (!row) {
    return { allowed: false, limit, retryAfterSeconds };
  }
  return { allowed: true, used: Number(row.used), limit };
}

/**
 * Refunds a previously consumed charge for a client-side rejection (4xx) so denied
 * requests cannot drain a tenant's daily budget. Never raises usage below zero.
 */
export async function refundTenantBudget(
  db: D1Database,
  params: ConsumeTenantBudgetParams,
): Promise<void> {
  if (!Number.isSafeInteger(params.cost) || params.cost < 1) {
    throw new RangeError("Tenant budget cost must be a positive integer");
  }
  const windowStart = utcDayWindowStart(params.nowMs);
  await db
    .prepare(
      `UPDATE tenant_usage_counters
          SET used = CASE WHEN used >= ? THEN used - ? ELSE 0 END,
              updated_at = ?
        WHERE tenant_id = ?
          AND metric = ?
          AND window_start = ?`,
    )
    .bind(params.cost, params.cost, params.nowMs, params.tenantId, params.metric, windowStart)
    .run();
}
