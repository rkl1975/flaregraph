import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index";
import type { StructuredLogger } from "../src/observability/logger";
import { type RerankerBinding, rerankWithCrossEncoder } from "../src/search/rerank";
import type { AppEnv } from "../src/types/env";

const testEnv = env as unknown as AppEnv;

describe("S8.3 Cloudflare Troubleshooting Observability", () => {
  beforeAll(async () => {
    if (testEnv.TEST_MIGRATIONS) {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    }
  });

  it("propagates or generates X-Request-Id and logs structured JSON on /v1/* requests", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const app = createApp();

    const res = await app.fetch(
      new Request("https://graphiti.leadingscale.dev/v1/status", {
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

  it("emits a structured warning when cross-encoder rerank falls back on Workers AI error", async () => {
    const warn = vi.fn();
    const logger: StructuredLogger = {
      info: vi.fn(),
      warn,
      error: vi.fn(),
    };
    const failingAi: RerankerBinding = {
      run: vi.fn(async () => {
        throw new Error("Workers AI timeout");
      }),
    };

    const items = [
      { uuid: "a", score: 0.9, text: "first" },
      { uuid: "b", score: 0.5, text: "second" },
    ];
    const result = await rerankWithCrossEncoder(
      failingAi,
      "query",
      items,
      (x) => x.text,
      "@cf/baai/bge-reranker-base",
      logger,
    );

    expect(result.map((x) => x.uuid)).toEqual(["a", "b"]);
    expect(warn).toHaveBeenCalledWith(
      "cross_encoder_rerank_fallback",
      expect.objectContaining({ candidate_count: 2 }),
    );
  });
});
