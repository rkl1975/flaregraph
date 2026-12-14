import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/types/env";
import { callMcpTool, createTestHarness, restRequest } from "./app";
import { makeApiKeyAuth, makeBootstrapAuth, mintTestKey } from "./auth";
import {
  ALL_USER_TABLES,
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "./db";
import {
  createMockDecisionProvider,
  createMockEmbeddingProvider,
  createMockExtractionProvider,
  createRecordingStep,
  createStubAddEpisodeWorkflow,
  createStubBuildCommunitiesWorkflow,
  createStubReembedGraphWorkflow,
  createStubWorkflowBindings,
  createTestAIProviders,
  MockVectorize,
  makeBasisVector,
  makeDeterministicVector,
  makeWeightedVector,
  VECTOR_DIMENSIONS,
} from "./pure";

const baseEnv = env as unknown as AppEnv;

describe("tests/helpers: shared test fixtures", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
    // Verify idempotency on repeated invocation
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
  });

  it("empties every user table from migrations 0001-0004 (including groups) with zero FK errors", async () => {
    const tenant = await seedTenant(baseEnv.DB, { id: "t-reset", name: "Reset Tenant" });
    expect(tenant.id).toBe("t-reset");

    const minted = await mintTestKey(baseEnv, {
      tenantId: "t-reset",
      scopes: ["read", "write", "admin"],
      label: "reset-test-key",
    });

    await baseEnv.DB.batch([
      baseEnv.DB.prepare(
        "INSERT INTO groups (tenant_id, group_id, description, created_at) VALUES (?, ?, ?, ?)",
      ).bind("t-reset", "personal", "Personal group", DEFAULT_TEST_NOW_ISO),
      baseEnv.DB.prepare(
        `INSERT INTO episodes (tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_by_key_id, agent_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "ep-1",
        "personal",
        "Episode 1",
        "text",
        "Alice works at Cloudflare",
        "sha-ep-1",
        DEFAULT_TEST_NOW_ISO,
        minted.keyId,
        "agent-1",
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "ent-1",
        "personal",
        "Alice",
        "alice",
        '["Person"]',
        "Engineer",
        "sha-ent-1",
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "ent-2",
        "personal",
        "Cloudflare",
        "cloudflare",
        '["Organization"]',
        "Cloud platform",
        "sha-ent-2",
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("t-reset", "personal", "ep-1", "ent-1", DEFAULT_TEST_NOW_ISO),
      baseEnv.DB.prepare(
        `INSERT INTO edges (tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "edge-1",
        "personal",
        "ent-1",
        "ent-2",
        "WORKS_AT",
        "Alice works at Cloudflare",
        "sha-edge-1",
        '["ep-1"]',
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO communities (tenant_id, uuid, group_id, name, summary, member_entity_uuids, text_sha256, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "comm-1",
        "personal",
        "Engineering",
        "Engineering cluster",
        '["ent-1","ent-2"]',
        "sha-comm-1",
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "t-reset",
        "saga-1",
        "personal",
        "onboarding",
        "Summary",
        '["ep-1"]',
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO confirm_tokens (token_hash, tenant_id, key_id, action, params_hash, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tok-hash-1",
        "t-reset",
        minted.keyId,
        "clear_graph",
        "params-1",
        DEFAULT_TEST_NOW_MS + 60_000,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO ingestion_dlq (id, tenant_id, group_id, workflow_id, episode_uuid, step_name, error_message, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "dlq-1",
        "t-reset",
        "personal",
        "wf-1",
        "ep-1",
        "extract",
        "boom",
        "{}",
        DEFAULT_TEST_NOW_MS,
      ),
    ]);

    await resetAllTables(baseEnv.DB);

    for (const table of ALL_USER_TABLES) {
      const row = await baseEnv.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).first<{
        cnt: number;
      }>();
      expect(row?.cnt, `expected ${table} to be empty`).toBe(0);
    }
  });

  it("provides deterministic 768-dim unit vectors, mock AI providers, and workflow stubs", async () => {
    const basis = makeBasisVector(3);
    expect(basis).toHaveLength(VECTOR_DIMENSIONS);
    expect(basis[3]).toBeCloseTo(1, 6);

    const weighted = makeWeightedVector({ 0: 3, 1: 4 });
    expect(weighted).toHaveLength(VECTOR_DIMENSIONS);
    expect(weighted[0]).toBeCloseTo(0.6, 6);
    expect(weighted[1]).toBeCloseTo(0.8, 6);

    const detA = makeDeterministicVector("flaregraph");
    const detB = makeDeterministicVector("flaregraph");
    const detNum = makeDeterministicVector(42);
    expect(detA).toEqual(detB);
    expect(detA).toHaveLength(VECTOR_DIMENSIONS);
    expect(detNum[42]).toBeCloseTo(1, 6);

    const embedder = createMockEmbeddingProvider();
    const extractor = createMockExtractionProvider();
    const decider = createMockDecisionProvider({
      defaultYesNo: { answer: true, confidence: 0.9, yesProbability: 0.9 },
    });
    const ai = createTestAIProviders({
      embedding: embedder,
      extraction: extractor,
      decision: decider,
    });

    const vectors = await ai.embedding.embed(["hello"]);
    expect(vectors[0]).toHaveLength(VECTOR_DIMENSIONS);
    expect(embedder.calls).toEqual([["hello"]]);

    // Prototype property names must not collide with Object.prototype in vector lookup maps
    const mappedEmbedder = createMockEmbeddingProvider({
      vectors: { hello: makeBasisVector(5) },
    });
    const protoVectors = await mappedEmbedder.embed(["hello", "constructor", "toString"]);
    expect(protoVectors[0]?.[5]).toBeCloseTo(1, 6);
    expect(protoVectors[1]).toHaveLength(VECTOR_DIMENSIONS);
    expect(protoVectors[2]).toHaveLength(VECTOR_DIMENSIONS);

    const decision = await ai.decision.decideYesNo({
      input: "test",
      instructions: "test",
    });
    expect(decision.answer).toBe(true);
    expect(decider.yesNoCalls).toHaveLength(1);

    const { step, stepNames } = createRecordingStep();
    const stepOut = await step.do("step-a", async () => ({ ok: true }));
    expect(stepOut).toEqual({ ok: true });
    expect(stepNames).toEqual(["step-a"]);

    const epWf = createStubAddEpisodeWorkflow();
    const commWf = createStubBuildCommunitiesWorkflow();
    const reembedWf = createStubReembedGraphWorkflow();
    await epWf.workflow.create({
      params: {
        tenantId: "t1",
        groupId: "g1",
        episodeUuid: "e1",
        name: "n",
        source: "text",
        content: "c",
        referenceTime: DEFAULT_TEST_NOW_ISO,
      },
    });
    await commWf.workflow.create({ params: { tenantId: "t1", groupId: "g1" } });
    await reembedWf.workflow.create({ params: { tenantId: "t1", groupId: "g1" } });
    expect(epWf.calls).toHaveLength(1);
    expect(commWf.calls).toHaveLength(1);
    expect(reembedWf.calls).toHaveLength(1);

    const bundle = createStubWorkflowBindings();
    await bundle.envBindings.BUILD_COMMUNITIES_WORKFLOW.create({
      params: { tenantId: "t1", groupId: "g1" },
    });
    expect(bundle.buildCommunities.calls).toHaveLength(1);
    bundle.resetAll();
    expect(bundle.buildCommunities.calls).toHaveLength(0);

    expect(new MockVectorize()).toBeInstanceOf(MockVectorize);
  });

  it("wires auth, REST, and MCP helpers via createTestHarness", async () => {
    const auth = makeApiKeyAuth({ tenantId: "t-app", scopes: ["read", "write"] });
    expect(auth.kind).toBe("api_key");
    expect(makeBootstrapAuth().kind).toBe("bootstrap");

    await seedTenant(baseEnv.DB, { id: "t-app", name: "App Tenant" });
    const key = await mintTestKey(baseEnv, {
      tenantId: "t-app",
      scopes: ["read", "write"],
    });

    const harness = createTestHarness({ baseEnv });

    const { res: healthRes, data: healthData } = await restRequest<{ status: string }>(
      harness.app,
      harness.env,
      "/health",
    );
    expect(healthRes.status).toBe(200);
    expect(healthData.status).toBe("ok");

    const { res: groupRes, data: groupData } = await restRequest<{
      group_id: string;
      created: boolean;
    }>(harness.app, harness.env, "/v1/groups", {
      method: "POST",
      token: key.rawKey,
      body: { group_id: "main", description: "Main group" },
    });
    expect(groupRes.status).toBe(201);
    expect(groupData.group_id).toBe("main");

    const { res: mcpRes, data: mcpData } = await callMcpTool<{
      groups: Array<{ group_id: string }>;
    }>(harness.app, harness.env, "list_groups", {}, { token: key.rawKey });
    expect(mcpRes.status).toBe(200);
    expect(mcpData.groups.map((g) => g.group_id)).toEqual(["main"]);

    await expect(
      callMcpTool(
        harness.app,
        harness.env,
        "list_groups",
        {},
        {
          token: key.rawKey,
          accept: "application/json",
        },
      ),
    ).rejects.toThrow(/returned JSON-RPC error/);
  });
});
