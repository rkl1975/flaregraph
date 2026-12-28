import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { consumeTenantBudget, utcDayWindowStart } from "../../src/services/usage";
import type { AppEnv, RateLimitBinding } from "../../src/types/env";
import { createTestHarness, restRequest } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { DEFAULT_TEST_NOW_MS } from "../helpers/constants";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const baseEnv = env as unknown as TestAppEnv;
const TENANT_ID = "tenant-limits";
const SEARCH_BODY = { query: "alice", group_ids: ["main"] };

interface RecordingLimiter extends RateLimitBinding {
  keys: string[];
}

function makeLimiter(allowCount: number): RecordingLimiter {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }) => {
      keys.push(key);
      return { success: keys.length <= allowCount };
    },
  };
}

function makeHarness(envOverrides: Partial<AppEnv> = {}) {
  return createTestHarness({ baseEnv, envOverrides });
}

async function mintKey(scopes: Array<"read" | "write" | "admin"> = ["read", "write"]) {
  const key = await mintTestKey(baseEnv, { tenantId: TENANT_ID, scopes });
  return key;
}

describe("SEC-001: Worker rate limits and tenant daily budgets", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    await seedTenant(baseEnv.DB, { id: TENANT_ID });
  });

  it("throttles anonymous floods per client IP before any credential lookup", async () => {
    const anon = makeLimiter(2);
    const harness = makeHarness({ ANON_RATE_LIMITER: anon });
    const fakeKey = `fg_${"a".repeat(16)}_${"b".repeat(43)}`;
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { res } = await restRequest(harness.app, harness.env, "/v1/status", {
        token: fakeKey,
        headers: { "CF-Connecting-IP": "203.0.113.7" },
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 429]);
    expect(anon.keys).toEqual(Array(3).fill("ip:203.0.113.7"));

    const { res, data } = await restRequest(harness.app, harness.env, "/mcp", {
      method: "POST",
      token: fakeKey,
      body: {},
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(data).toEqual({ error: "rate_limited", message: expect.any(String) });
    expect(anon.keys.at(-1)).toBe("ip:unknown");
  });

  it("rate limits authenticated requests per tenant key with Retry-After", async () => {
    const key = await mintKey();
    const tenantLimiter = makeLimiter(1);
    const harness = makeHarness({ TENANT_RATE_LIMITER: tenantLimiter });

    const first = await restRequest(harness.app, harness.env, "/v1/status", { token: key.rawKey });
    expect(first.res.status).toBe(200);
    const second = await restRequest(harness.app, harness.env, "/v1/status", {
      token: key.rawKey,
    });
    expect(second.res.status).toBe(429);
    expect(second.res.headers.get("Retry-After")).toBe("60");
    expect(second.data.error).toBe("rate_limited");
    expect(tenantLimiter.keys).toEqual([
      `key:${TENANT_ID}:${key.keyId}`,
      `key:${TENANT_ID}:${key.keyId}`,
    ]);
  });

  it("fails closed with 503 when a rate limit binding is missing", async () => {
    const key = await mintKey();
    for (const binding of ["ANON_RATE_LIMITER", "TENANT_RATE_LIMITER"] as const) {
      const harness = makeHarness({ [binding]: undefined });
      const { res, data } = await restRequest(harness.app, harness.env, "/v1/status", {
        token: key.rawKey,
      });
      expect(res.status).toBe(503);
      expect(data).toEqual({
        error: "server_misconfigured",
        message: `${binding} is not configured`,
      });
    }
  });

  it("enforces the daily ai_calls budget on search and MCP, then resets at the next UTC day", async () => {
    const key = await mintKey();
    const harness = makeHarness({ TENANT_DAILY_AI_CALL_LIMIT: "2" });

    const allowed = await restRequest(harness.app, harness.env, "/v1/search/facts", {
      method: "POST",
      token: key.rawKey,
      body: SEARCH_BODY,
    });
    expect(allowed.res.status).toBe(200);
    const mcp = await restRequest(harness.app, harness.env, "/mcp", {
      method: "POST",
      token: key.rawKey,
      headers: { Accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_memory_facts", arguments: { query: "alice" } },
      },
    });
    expect(mcp.res.status).toBe(200);

    const denied = await restRequest(harness.app, harness.env, "/v1/search/nodes", {
      method: "POST",
      token: key.rawKey,
      body: SEARCH_BODY,
    });
    expect(denied.res.status).toBe(429);
    expect(denied.data.error).toBe("tenant_budget_exceeded");
    const secondsToMidnight = Math.ceil(
      (utcDayWindowStart(DEFAULT_TEST_NOW_MS) + 86_400_000 - DEFAULT_TEST_NOW_MS) / 1000,
    );
    expect(denied.res.headers.get("Retry-After")).toBe(String(secondsToMidnight));

    // Reads that do not call AI stay available once the AI budget is exhausted.
    const status = await restRequest(harness.app, harness.env, "/v1/status", {
      token: key.rawKey,
    });
    expect(status.res.status).toBe(200);

    harness.setNowMs(utcDayWindowStart(DEFAULT_TEST_NOW_MS) + 86_400_000);
    const nextDay = await restRequest(harness.app, harness.env, "/v1/search/nodes", {
      method: "POST",
      token: key.rawKey,
      body: SEARCH_BODY,
    });
    expect(nextDay.res.status).toBe(200);
  });

  it("charges workflow budget for ingestion and batch fan-out, but exempts bootstrap", async () => {
    const key = await mintKey();
    const harness = makeHarness({ TENANT_DAILY_WORKFLOW_LIMIT: "100" });
    const episode = { group_id: "main", name: "ep", episode_body: "Alice uses Workers." };

    const single = await restRequest(harness.app, harness.env, "/v1/episodes", {
      method: "POST",
      token: key.rawKey,
      body: episode,
    });
    expect(single.res.status).toBe(202);

    // A batch is charged at its maximum fan-out (100), which no longer fits in 99 remaining units.
    const batch = await restRequest(harness.app, harness.env, "/v1/episodes/batch", {
      method: "POST",
      token: key.rawKey,
      body: { episodes: [episode] },
    });
    expect(batch.res.status).toBe(429);
    expect(batch.data.error).toBe("tenant_budget_exceeded");

    const bootstrapToken = harness.env.BOOTSTRAP_ADMIN_TOKEN;
    if (!bootstrapToken) {
      throw new Error("Expected BOOTSTRAP_ADMIN_TOKEN in test env");
    }
    const exhausted = makeHarness({ TENANT_DAILY_WORKFLOW_LIMIT: "0" });
    const bootstrapCreate = await restRequest(exhausted.app, exhausted.env, "/v1/admin/tenants", {
      method: "POST",
      token: bootstrapToken,
      body: { id: "tenant-new", name: "New" },
    });
    expect(bootstrapCreate.res.status).toBe(201);
    const tenantWrite = await restRequest(exhausted.app, exhausted.env, "/v1/groups", {
      method: "POST",
      token: key.rawKey,
      body: { group_id: "main" },
    });
    expect(tenantWrite.res.status).toBe(429);
  });

  it("charges MCP tools per call and refunds client-rejected requests", async () => {
    const writeKey = await mintKey(["read", "write"]);
    const readOnlyKey = await mintTestKey(baseEnv, { tenantId: TENANT_ID, scopes: ["read"] });
    const harness = makeHarness({ TENANT_DAILY_WORKFLOW_LIMIT: "2" });
    const episode = { group_id: "main", name: "ep", episode_body: "Alice uses Workers." };

    // Unknown route 404 must not consume budget.
    const missing = await restRequest(harness.app, harness.env, "/v1/not-a-route", {
      method: "POST",
      token: writeKey.rawKey,
      body: {},
    });
    expect(missing.res.status).toBe(404);

    // Read-only key is rejected by scope (403) and must be refunded.
    const denied = await restRequest(harness.app, harness.env, "/v1/episodes", {
      method: "POST",
      token: readOnlyKey.rawKey,
      body: episode,
    });
    expect(denied.res.status).toBe(403);

    // Two remaining workflow units: one REST ingestion, then one MCP add_memory.
    const restOk = await restRequest(harness.app, harness.env, "/v1/episodes", {
      method: "POST",
      token: writeKey.rawKey,
      body: episode,
    });
    expect(restOk.res.status).toBe(202);

    const mcpOk = await restRequest<{ result?: { isError?: boolean } }>(
      harness.app,
      harness.env,
      "/mcp",
      {
        method: "POST",
        token: writeKey.rawKey,
        headers: { Accept: "application/json, text/event-stream" },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "add_memory",
            arguments: {
              group_id: "main",
              name: "MCP ep",
              episode_body: "MCP writes also consume workflow budget.",
            },
          },
        },
      },
    );
    expect(mcpOk.res.status).toBe(200);
    expect(mcpOk.data.result?.isError).not.toBe(true);

    const mcpDenied = await restRequest<{
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    }>(harness.app, harness.env, "/mcp", {
      method: "POST",
      token: writeKey.rawKey,
      headers: { Accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "add_memory",
          arguments: {
            group_id: "main",
            name: "MCP ep 2",
            episode_body: "Budget is now exhausted.",
          },
        },
      },
    });
    expect(mcpDenied.res.status).toBe(200);
    expect(mcpDenied.data.result?.isError).toBe(true);
    expect(mcpDenied.data.result?.content?.[0]?.text).toContain("tenant_budget_exceeded");
  });

  it("never lets concurrent charges exceed the daily limit", async () => {
    const limitEnv = { TENANT_DAILY_AI_CALL_LIMIT: "5" };
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, () =>
        consumeTenantBudget(baseEnv.DB, limitEnv, {
          tenantId: TENANT_ID,
          metric: "ai_calls",
          cost: 1,
          nowMs: DEFAULT_TEST_NOW_MS,
        }),
      ),
    );
    expect(outcomes.filter((o) => o.allowed)).toHaveLength(5);
    const row = await baseEnv.DB.prepare(
      "SELECT used FROM tenant_usage_counters WHERE tenant_id = ? AND metric = 'ai_calls'",
    )
      .bind(TENANT_ID)
      .first<{ used: number }>();
    expect(row?.used).toBe(5);

    const otherTenant = await consumeTenantBudget(baseEnv.DB, limitEnv, {
      tenantId: "tenant-other",
      metric: "ai_calls",
      cost: 1,
      nowMs: DEFAULT_TEST_NOW_MS,
    }).catch((err: unknown) => err);
    // Counters are tenant-owned rows; unknown tenants are rejected by the FK constraint.
    expect(otherTenant).toBeInstanceOf(Error);
  });
});
