import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
});
