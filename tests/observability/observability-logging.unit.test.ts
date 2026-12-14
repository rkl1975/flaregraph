import { describe, expect, it, vi } from "vitest";
import type { StructuredLogger } from "../../src/observability/logger";
import { type RerankerBinding, rerankWithCrossEncoder } from "../../src/search/rerank";

describe("src/observability/logger: structured warning fallback", () => {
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
