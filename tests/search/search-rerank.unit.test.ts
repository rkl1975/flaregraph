import { describe, expect, it, vi } from "vitest";
import { isFeatureFlagEnabled } from "../../src/config/flags";
import {
  type RerankerBinding,
  rerankWithCrossEncoder,
  rerankWithMmr,
} from "../../src/search/rerank";

describe("src/search/rerank: pure flag, cross-encoder & MMR helpers", () => {
  it("evaluates feature flags strictly as true/false", () => {
    expect(isFeatureFlagEnabled("true")).toBe(true);
    expect(isFeatureFlagEnabled(" TRUE ")).toBe(true);
    expect(isFeatureFlagEnabled("false")).toBe(false);
    expect(isFeatureFlagEnabled(undefined)).toBe(false);
    expect(isFeatureFlagEnabled("1")).toBe(false);
  });

  it("re-orders candidates with cross-encoder scores and falls back gracefully on empty response", async () => {
    const items = [
      { uuid: "u1", score: 0.9, text: "Cloudflare Workers uses V8 isolates" },
      { uuid: "u2", score: 0.5, text: "Graphiti bi-temporal edges store valid_at" },
      { uuid: "u3", score: 0.4, text: "D1 FTS5 provides BM25 keyword search" },
    ];
    const mockAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [
          { id: 0, score: 0.12 },
          { id: 1, score: 0.95 },
          { id: 2, score: 0.65 },
        ],
      })),
    };

    const reranked = await rerankWithCrossEncoder(
      mockAi,
      "bi-temporal valid_at",
      items,
      (x) => x.text,
    );
    expect(reranked.map((x) => x.uuid)).toEqual(["u2", "u3", "u1"]);
    expect(reranked[0]?.score).toBe(0.95);

    const emptyAi: RerankerBinding = { run: vi.fn(async () => ({})) };
    const fallback = await rerankWithCrossEncoder(emptyAi, "query", items, (x) => x.text);
    expect(fallback.map((x) => x.uuid)).toEqual(["u1", "u2", "u3"]);

    // Transient Workers AI error falls back cleanly without failing search
    const failingAi: RerankerBinding = {
      run: vi.fn(async () => {
        throw new Error("Workers AI 503");
      }),
    };
    const errorFallback = await rerankWithCrossEncoder(failingAi, "query", items, (x) => x.text);
    expect(errorFallback.map((x) => x.uuid)).toEqual(["u1", "u2", "u3"]);

    // Partial IDs: scored items partition ahead of unscored items (no score-scale mixing)
    const partialAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [{ id: 2, score: 0.01 }],
      })),
    };
    const partial = await rerankWithCrossEncoder(partialAi, "query", items, (x) => x.text);
    expect(partial.map((x) => x.uuid)).toEqual(["u3", "u1", "u2"]);
  });

  it("diversifies near-duplicate candidates via CPU-bounded Unicode-aware MMR", () => {
    const items = [
      { uuid: "a2", score: 0.98, text: "graphiti uses cloudflare d1 sqlite database storage" },
      { uuid: "a1", score: 1.0, text: "graphiti uses cloudflare d1 sqlite database" },
      { uuid: "b1", score: 0.9, text: "vectorize indexes 768 dimension cosine embeddings" },
    ];

    // Even with unsorted input, highest relevance (a1) is picked first, then diverse (b1)
    const diverse = rerankWithMmr(items, (x) => x.text, 2, 0.5);
    expect(diverse.map((x) => x.uuid)).toEqual(["a1", "b1"]);

    // Unicode / non-Latin tokens diversify cleanly
    const unicodeItems = [
      { uuid: "jp1", score: 1.0, text: "東京 クラウドフレア データベース" },
      { uuid: "jp2", score: 0.98, text: "東京 クラウドフレア データベース 保存" },
      { uuid: "jp3", score: 0.95, text: "大阪 ベクトル 検索 エンジン" },
      { uuid: "jp4", score: 0.5, text: "名古屋 ネットワーク" },
    ];
    const unicodeDiverse = rerankWithMmr(unicodeItems, (x) => x.text, 2, 0.5);
    expect(unicodeDiverse.map((x) => x.uuid)).toEqual(["jp1", "jp3"]);
  });
});
