import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isFeatureFlagEnabled,
  type RerankerBinding,
  rerankWithCrossEncoder,
  rerankWithMmr,
} from "../../src/search/rerank";
import {
  addTripletService,
  resolveServiceDeps,
  searchFactsService,
  searchNodesService,
} from "../../src/services/graphiti";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createTestAIProviders } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeDeterministicVector } from "../helpers/vectors";

const testEnv = env as unknown as AppEnv;

describe("src/search/rerank: feature-flagged search reranking (bge-reranker-base + MMR)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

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

  it("ignores rerank and mmr when FEATURE_SEARCH_RERANK is false, and applies them when true", async () => {
    await seedTenant(testEnv.DB, { id: "t-rerank", name: "Rerank Tenant" });
    const auth = makeApiKeyAuth({ tenantId: "t-rerank", keyId: "k-1" });

    const mockVec = new MockVectorize();
    const vectorize = new TenantVectorizeClient(mockVec);
    const aiRun = vi.fn(async () => ({
      response: [
        { id: 0, score: 0.2 },
        { id: 1, score: 0.99 },
      ],
    }));

    const baseDeps = resolveServiceDeps(
      {
        ...testEnv,
        FEATURE_SEARCH_RERANK: "false",
        AI: { run: aiRun } as unknown as Ai,
      },
      {
        db: testEnv.DB,
        vectorize,
        ai: createTestAIProviders({
          embedding: { fallbackVector: makeDeterministicVector(1) },
        }),
      },
    );

    await addTripletService(baseDeps, auth, {
      group_id: "main",
      source_entity: { uuid: "ent-1", name: "Graphiti" },
      target_entity: { uuid: "ent-2", name: "D1" },
      edge: { uuid: "edge-1", name: "USES", fact: "Graphiti uses Cloudflare D1 storage" },
    });
    await addTripletService(baseDeps, auth, {
      group_id: "main",
      source_entity: { uuid: "ent-1", name: "Graphiti" },
      target_entity: { uuid: "ent-3", name: "Vectorize" },
      edge: { uuid: "edge-2", name: "USES", fact: "Graphiti uses Vectorize cosine index" },
    });

    // Flag OFF -> ai.run must NOT be called even when rerank: true is passed
    const offRes = await searchFactsService(baseDeps, auth, {
      query: "Graphiti uses",
      max_facts: 10,
      only_active: true,
      max_hops: 2,
      rerank: true,
      mmr: true,
    });
    expect(offRes.facts.length).toBe(2);
    expect(aiRun).not.toHaveBeenCalled();

    // Flag ON -> ai.run IS called and re-orders based on cross-encoder scores
    const onDeps = {
      ...baseDeps,
      env: { ...baseDeps.env, FEATURE_SEARCH_RERANK: "true" },
    };
    const onFacts = await searchFactsService(onDeps, auth, {
      query: "Graphiti uses",
      max_facts: 10,
      only_active: true,
      max_hops: 2,
      rerank: true,
    });
    expect(aiRun).toHaveBeenCalledTimes(1);
    expect(onFacts.facts[0]?.score).toBe(0.99);

    const onNodes = await searchNodesService(onDeps, auth, {
      query: "Graphiti",
      max_nodes: 10,
      max_hops: 2,
      mmr: true,
    });
    expect(onNodes.nodes.length).toBeGreaterThanOrEqual(1);
  });
});
