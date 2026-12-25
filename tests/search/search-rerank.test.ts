import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addTripletService,
  resolveServiceDeps,
  searchFactsService,
  searchNodesService,
} from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createTestAIProviders } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeDeterministicVector } from "../helpers/vectors";

const testEnv = env as unknown as TestAppEnv;

describe("src/search/rerank: feature-flagged D1 search reranking integration", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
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

  it("preserves partial cross-encoder winner through MMR when both rerank and mmr are enabled", async () => {
    await seedTenant(testEnv.DB, { id: "t-rerank-partial", name: "Partial Rerank Tenant" });
    const auth = makeApiKeyAuth({ tenantId: "t-rerank-partial", keyId: "k-partial" });

    const mockVec = new MockVectorize();
    const vectorize = new TenantVectorizeClient(mockVec);
    // Partial CE response scoring only candidate index 2 with a low raw CE score (0.01)
    const partialAiRun = vi.fn(async () => ({
      response: [{ id: 2, score: 0.01 }],
    }));

    const deps = resolveServiceDeps(
      {
        ...testEnv,
        FEATURE_SEARCH_RERANK: "true",
        AI: { run: partialAiRun } as unknown as Ai,
      },
      {
        db: testEnv.DB,
        vectorize,
        ai: createTestAIProviders({
          embedding: { fallbackVector: makeDeterministicVector(2) },
        }),
      },
    );

    await addTripletService(deps, auth, {
      group_id: "main",
      source_entity: { uuid: "e-p1", name: "FlareGraph" },
      target_entity: { uuid: "e-p2", name: "D1" },
      edge: { uuid: "edge-a", name: "USES", fact: "FlareGraph uses D1 SQLite storage" },
    });
    await addTripletService(deps, auth, {
      group_id: "main",
      source_entity: { uuid: "e-p1", name: "FlareGraph" },
      target_entity: { uuid: "e-p3", name: "SQLite" },
      edge: { uuid: "edge-b", name: "USES", fact: "FlareGraph uses D1 SQLite database" },
    });
    await addTripletService(deps, auth, {
      group_id: "main",
      source_entity: { uuid: "e-p1", name: "FlareGraph" },
      target_entity: { uuid: "e-p4", name: "Vectorize" },
      edge: {
        uuid: "edge-c",
        name: "USES",
        fact: "FlareGraph uses Vectorize cosine similarity index",
      },
    });

    // Baseline order without rerank to identify index 2
    const baseline = await searchFactsService(deps, auth, {
      query: "FlareGraph uses",
      max_facts: 10,
      only_active: true,
      max_hops: 2,
      rerank: false,
      mmr: false,
    });
    expect(baseline.facts).toHaveLength(3);
    const indexTwoUuid = baseline.facts[2]?.uuid;
    expect(indexTwoUuid).toBeDefined();

    // Partial CE + MMR keeps index 2 as #1 without flipping back to index 0
    const reranked = await searchFactsService(deps, auth, {
      query: "FlareGraph uses",
      max_facts: 3,
      only_active: true,
      max_hops: 2,
      rerank: true,
      mmr: true,
    });
    expect(partialAiRun).toHaveBeenCalledTimes(1);
    expect(reranked.facts).toHaveLength(3);
    expect(reranked.facts[0]?.uuid).toBe(indexTwoUuid);
  });
});
