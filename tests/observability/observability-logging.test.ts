import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/index";
import { ensureTestMigrations } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const testEnv = env as unknown as TestAppEnv;

describe("src/observability/logger + src/middleware/logging: HTTP request tracing", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  it("propagates or generates X-Request-Id and logs structured JSON on /v1/* requests", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const app = createApp();

    const res = await app.fetch(
      new Request("https://brain.example.com/v1/status", {
        headers: { "X-Request-Id": "req-trace-123" },
      }),
      testEnv,
      {} as ExecutionContext,
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("X-Request-Id")).toBe("req-trace-123");

    const logged = logSpy.mock.calls.map((args) => String(args[0] ?? "")).join("\n");
    expect(logged).toContain("http_request_completed");
    expect(logged).toContain("req-trace-123");
    logSpy.mockRestore();
  });
});
