import { describe, expect, it, vi } from "vitest";
import type { StructuredLogger } from "../../src/observability/logger";
import {
  MAX_RERANK_CANDIDATES,
  type RerankerBinding,
  rerankWithCrossEncoder,
  rerankWithMmr,
} from "../../src/search/rerank";

describe("src/search/rerank: cross-encoder & MMR helpers", () => {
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

  it("keeps partial cross-encoder winners #1 through rerankWithMmr on a single monotonic RRF scale", async () => {
    // Tied RRF scores where u1 would normally beat u2 by uuid ASC, and u1 duplicates u2's text while u3 is diverse
    const tiedRrfItems = [
      {
        uuid: "u1",
        score: 1 / 61,
        text: "cloudflare d1 sqlite database storage engine",
      },
      {
        uuid: "u2",
        score: 1 / 61,
        text: "cloudflare d1 sqlite database storage",
      },
      {
        uuid: "u3",
        score: 1 / 62,
        text: "vectorize cosine similarity embeddings index",
      },
    ];

    // Partial CE scores u2 high (0.95); u1 and u3 are unscored
    const partialHighAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [{ id: 1, score: 0.95 }],
      })),
    };
    const rerankedHigh = await rerankWithCrossEncoder(
      partialHighAi,
      "d1 storage",
      tiedRrfItems,
      (x) => x.text,
    );
    expect(rerankedHigh.map((x) => x.uuid)).toEqual(["u2", "u1", "u3"]);
    expect(rerankedHigh[0]?.score).toBeCloseTo(1 / 61, 12);
    expect(rerankedHigh[2]?.score).toBeCloseTo(1 / 62, 12);
    expect((rerankedHigh[0]?.score ?? 0) > (rerankedHigh[1]?.score ?? 0)).toBe(true);
    expect((rerankedHigh[1]?.score ?? 0) > (rerankedHigh[2]?.score ?? 0)).toBe(true);

    // MMR keeps CE winner u2 #1 (does not flip tied RRF back to u1) and picks diverse u3 #2
    const mmrHigh = rerankWithMmr(rerankedHigh, (x) => x.text, 2, 0.5);
    expect(mmrHigh.map((x) => x.uuid)).toEqual(["u2", "u3"]);

    // Partial CE scores u3 with a low raw CE value (0.01 < 1/61); reassigned scale still keeps u3 #1
    const partialLowAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [{ id: 2, score: 0.01 }],
      })),
    };
    const rerankedLow = await rerankWithCrossEncoder(
      partialLowAi,
      "vectorize",
      tiedRrfItems,
      (x) => x.text,
    );
    expect(rerankedLow.map((x) => x.uuid)).toEqual(["u3", "u1", "u2"]);
    expect((rerankedLow[0]?.score ?? 0) > (rerankedLow[1]?.score ?? 0)).toBe(true);
    expect((rerankedLow[1]?.score ?? 0) > (rerankedLow[2]?.score ?? 0)).toBe(true);

    const mmrLow = rerankWithMmr(rerankedLow, (x) => x.text, 2, 0.5);
    expect(mmrLow[0]?.uuid).toBe("u3");
  });

  it("preserves monotonic ordering for all-equal RRF scores with partial CE scores and handles out-of-range IDs and tails", async () => {
    const equalRrfItems = [
      { uuid: "a1", score: 1 / 61, text: "alpha topic one" },
      { uuid: "a2", score: 1 / 61, text: "beta topic two" },
      { uuid: "a3", score: 1 / 61, text: "gamma topic three" },
    ];
    const partialEqualAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [{ id: 2, score: 0.42 }],
      })),
    };
    const rerankedEqual = await rerankWithCrossEncoder(
      partialEqualAi,
      "gamma",
      equalRrfItems,
      (x) => x.text,
    );
    expect(rerankedEqual.map((x) => x.uuid)).toEqual(["a3", "a1", "a2"]);
    expect((rerankedEqual[0]?.score ?? 0) > (rerankedEqual[1]?.score ?? 0)).toBe(true);
    expect((rerankedEqual[1]?.score ?? 0) > (rerankedEqual[2]?.score ?? 0)).toBe(true);

    const mmrEqual = rerankWithMmr(rerankedEqual, (x) => x.text, 3, 0.7);
    expect(mmrEqual[0]?.uuid).toBe("a3");

    // Out-of-range IDs only -> fallback to original order and scores
    const outOfRangeAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [
          { id: -1, score: 0.99 },
          { id: 99, score: 0.88 },
        ],
      })),
    };
    const fallback = await rerankWithCrossEncoder(
      outOfRangeAi,
      "query",
      equalRrfItems,
      (x) => x.text,
    );
    expect(fallback).toEqual(equalRrfItems);

    // Partial CE scores when candidates exceed MAX_RERANK_CANDIDATES leaves tail untouched
    const largeCandidates = Array.from({ length: MAX_RERANK_CANDIDATES + 2 }, (_, idx) => ({
      uuid: `item-${String(idx).padStart(2, "0")}`,
      score: 1 / (61 + idx),
      text: `candidate text ${idx}`,
    }));
    const partialLargeAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [{ id: 5, score: 0.9 }],
      })),
    };
    const rerankedLarge = await rerankWithCrossEncoder(
      partialLargeAi,
      "candidate",
      largeCandidates,
      (x) => x.text,
    );
    expect(rerankedLarge).toHaveLength(MAX_RERANK_CANDIDATES + 2);
    expect(rerankedLarge[0]?.uuid).toBe("item-05");
    expect(rerankedLarge.slice(MAX_RERANK_CANDIDATES)).toEqual(
      largeCandidates.slice(MAX_RERANK_CANDIDATES),
    );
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

  it("rescales full-coverage cross-encoder scores onto the bounded RRF range when tail is non-empty", async () => {
    const total = MAX_RERANK_CANDIDATES + 2;
    const candidates = Array.from({ length: total }, (_, idx) => ({
      uuid: `item-${String(idx).padStart(2, "0")}`,
      score: 1 / (61 + idx),
      text: `candidate text ${idx}`,
    }));
    const fullAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: Array.from({ length: MAX_RERANK_CANDIDATES }, (_, idx) => ({
          id: idx,
          score: idx === 2 ? 0.99 : 0.01 + idx * 0.001,
        })),
      })),
    };

    const reranked = await rerankWithCrossEncoder(fullAi, "candidate", candidates, (x) => x.text);
    expect(reranked).toHaveLength(total);
    expect(reranked[0]?.uuid).toBe("item-02");
    expect(reranked[0]?.score).toBeCloseTo(1 / 61, 12);
    expect(reranked[MAX_RERANK_CANDIDATES - 1]?.score).toBeCloseTo(1 / 90, 12);
    expect(
      (reranked[MAX_RERANK_CANDIDATES - 1]?.score ?? 0) >
        (reranked[MAX_RERANK_CANDIDATES]?.score ?? 0),
    ).toBe(true);
    expect(reranked.slice(MAX_RERANK_CANDIDATES)).toEqual(candidates.slice(MAX_RERANK_CANDIDATES));
  });

  it("appends overflow tail candidates in rerankWithMmr when maxResults exceeds MAX_RERANK_CANDIDATES", () => {
    const total = MAX_RERANK_CANDIDATES + 5;
    const candidates = Array.from({ length: total }, (_, idx) => ({
      uuid: `cand-${String(idx).padStart(2, "0")}`,
      score: 1 / (61 + idx),
      text: `unique topic token${idx} detail${idx}`,
    }));

    const selected = rerankWithMmr(candidates, (x) => x.text, MAX_RERANK_CANDIDATES + 3, 0.7);
    expect(selected).toHaveLength(MAX_RERANK_CANDIDATES + 3);
    expect(selected.slice(MAX_RERANK_CANDIDATES)).toEqual(
      candidates.slice(MAX_RERANK_CANDIDATES, MAX_RERANK_CANDIDATES + 3),
    );
  });

  it("preserves original RRF order when cross-encoder scores tie (with and without tail)", async () => {
    const tiedItems = [
      { uuid: "z-first", score: 0.9, text: "first by rrf" },
      { uuid: "m-second", score: 0.7, text: "second by rrf" },
      { uuid: "a-third", score: 0.5, text: "third by rrf" },
    ];
    const equalAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [
          { id: 0, score: 0.5 },
          { id: 1, score: 0.5 },
          { id: 2, score: 0.5 },
        ],
      })),
    };
    const resNoTail = await rerankWithCrossEncoder(equalAi, "query", tiedItems, (x) => x.text);
    expect(resNoTail.map((x) => x.uuid)).toEqual(["z-first", "m-second", "a-third"]);

    const partialEqualAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: [
          { id: 0, score: 0.5 },
          { id: 1, score: 0.5 },
        ],
      })),
    };
    const resPartial = await rerankWithCrossEncoder(
      partialEqualAi,
      "query",
      tiedItems,
      (x) => x.text,
    );
    expect(resPartial.map((x) => x.uuid)).toEqual(["z-first", "m-second", "a-third"]);

    const withTail = Array.from({ length: MAX_RERANK_CANDIDATES + 2 }, (_, idx) => ({
      uuid: `u-${String(MAX_RERANK_CANDIDATES + 2 - idx).padStart(2, "0")}`,
      score: 1 / (61 + idx),
      text: `item ${idx}`,
    }));
    const equalTailAi: RerankerBinding = {
      run: vi.fn(async () => ({
        response: Array.from({ length: MAX_RERANK_CANDIDATES }, (_, id) => ({ id, score: 0.5 })),
      })),
    };
    const resTail = await rerankWithCrossEncoder(equalTailAi, "query", withTail, (x) => x.text);
    expect(resTail.map((x) => x.uuid)).toEqual(withTail.map((x) => x.uuid));
  });
});
