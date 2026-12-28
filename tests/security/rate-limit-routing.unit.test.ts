import { describe, expect, it } from "vitest";
import { clientIpKey, resolveBudgetCharge } from "../../src/middleware/rate-limit";
import { MAX_BATCH_EPISODES } from "../../src/schemas/primitives";
import { resolveMcpBudgetCharge, utcDayWindowStart } from "../../src/services/usage";

describe("SEC-001: budget routing and limiter keys", () => {
  it.each([
    ["POST", "/v1/search/facts", { metric: "ai_calls", cost: 1 }],
    ["POST", "/v1/search/nodes", { metric: "ai_calls", cost: 1 }],
    ["POST", "/v1/sagas/release-1/summarize", { metric: "ai_calls", cost: 1 }],
    ["POST", "/v1/episodes", { metric: "workflows", cost: 1 }],
    ["POST", "/v1/episodes/batch", { metric: "workflows", cost: MAX_BATCH_EPISODES }],
    ["POST", "/v1/triplets", { metric: "workflows", cost: 1 }],
    ["POST", "/v1/communities/build", { metric: "workflows", cost: 1 }],
    ["POST", "/v1/admin/reembed", { metric: "workflows", cost: 1 }],
    ["POST", "/v1/admin/dlq/abc/replay", { metric: "workflows", cost: 1 }],
    ["POST", "/v1/graph/clear", { metric: "workflows", cost: 1 }],
    ["DELETE", "/v1/episodes/abc", { metric: "workflows", cost: 1 }],
    ["GET", "/v1/status", null],
    ["GET", "/v1/admin/dlq", null],
    ["GET", "/mcp", null],
    ["DELETE", "/mcp", null],
    ["POST", "/v1/unknown", null],
    ["POST", "/v1/admin/dlq", null],
  ] as const)("%s %s -> %j", (method, path, expected) => {
    expect(resolveBudgetCharge(method, path)).toEqual(expected);
  });

  it("maps MCP tool names to per-tool budget charges", () => {
    expect(resolveMcpBudgetCharge("search_memory_facts")).toEqual({ metric: "ai_calls", cost: 1 });
    expect(resolveMcpBudgetCharge("summarize_saga")).toEqual({ metric: "ai_calls", cost: 1 });
    expect(resolveMcpBudgetCharge("add_memory")).toEqual({ metric: "workflows", cost: 1 });
    expect(resolveMcpBudgetCharge("clear_graph")).toEqual({ metric: "workflows", cost: 1 });
    expect(resolveMcpBudgetCharge("get_status")).toBeNull();
    expect(resolveMcpBudgetCharge("unknown_tool")).toBeNull();
  });

  it("keys the anonymous limiter by CF-Connecting-IP with a shared fallback bucket", () => {
    expect(clientIpKey(new Headers({ "CF-Connecting-IP": " 198.51.100.4 " }))).toBe(
      "ip:198.51.100.4",
    );
    expect(clientIpKey(new Headers())).toBe("ip:unknown");
  });

  it("aligns budget windows to the UTC day", () => {
    const dayStart = Date.UTC(2026, 11, 28);
    expect(utcDayWindowStart(dayStart)).toBe(dayStart);
    expect(utcDayWindowStart(dayStart + 86_399_999)).toBe(dayStart);
    expect(utcDayWindowStart(dayStart + 86_400_000)).toBe(dayStart + 86_400_000);
  });
});
