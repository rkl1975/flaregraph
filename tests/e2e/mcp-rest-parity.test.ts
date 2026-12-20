import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { DecisionProvider } from "../../src/ai/decisions";
import { type EmbeddingProvider, EXPECTED_EMBEDDING_DIMENSIONS } from "../../src/ai/embeddings";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import {
  type AIProviderBundle,
  AIProviderError,
  createMockAIProviders,
} from "../../src/ai/provider";
import { AuthError } from "../../src/auth/scopes";
import { createApp } from "../../src/index";
import { GRAPHITI_MCP_TOOL_NAMES, type GraphitiMcpToolName } from "../../src/mcp/tools";
import { redactText } from "../../src/observability/logger";
import { ServiceError as DirectServiceError, toErrorEnvelope } from "../../src/services/errors";
import { ServiceError as ReexportedServiceError } from "../../src/services/graphiti";
import type { AppEnv } from "../../src/types/env";
import { toVectorId } from "../../src/vector/client";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode";
import { runBuildCommunitiesPipeline } from "../../src/workflows/build-communities";
import {
  callMcpTool as callMcpToolHelper,
  createTestHarness,
  type JsonRpcResponse,
  MCP_ACCEPT_HEADER,
  type McpToolResponsePayload,
  restRequest as restRequestHelper,
  type TestHarness,
} from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import { normalizeUnitVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const baseEnv = env as unknown as AppEnv;

/**
 * Deterministic 768-dim topic-aligned embedding helper:
 * - Produces strong cosine similarity for shared domain terms (e.g. `works at` >= 0.85 so
 *   contradicting employment edges surface as Vectorize candidates in edge invalidation)
 * - Adds deterministic character-n-gram hashing so every distinct text produces a unique unit vector.
 */
function makeTopicAlignedVector(text: string): number[] {
  const vec = new Array<number>(EXPECTED_EMBEDDING_DIMENSIONS).fill(0);
  const lower = text.toLowerCase();

  if (lower.includes("alice")) {
    vec[0] = (vec[0] ?? 0) + 4.0;
  }
  if (lower.includes("bob")) {
    vec[1] = (vec[1] ?? 0) + 4.0;
  }
  if (lower.includes("typescript")) {
    vec[2] = (vec[2] ?? 0) + 4.0;
  }
  if (lower.includes("cloudflare")) {
    vec[3] = (vec[3] ?? 0) + 2.0;
  }
  if (lower.includes("acme")) {
    vec[4] = (vec[4] ?? 0) + 2.0;
  }
  if (lower.includes("works_at") || lower.includes("works at")) {
    vec[10] = (vec[10] ?? 0) + 8.0;
  }
  if (lower.includes("uses") || lower.includes("build")) {
    vec[11] = (vec[11] ?? 0) + 4.0;
  }
  if (lower.includes("d1") || lower.includes("database")) {
    vec[12] = (vec[12] ?? 0) + 4.0;
  }
  if (lower.includes("legacy") || lower.includes("neo4j")) {
    vec[13] = (vec[13] ?? 0) + 4.0;
  }

  let hash = 2166136261;
  for (let i = 0; i < lower.length; i++) {
    hash ^= lower.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    const slot = 32 + (Math.abs(hash) % (EXPECTED_EMBEDDING_DIMENSIONS - 32));
    vec[slot] = (vec[slot] ?? 0) + 0.15;
  }

  let hasNonZero = false;
  for (const val of vec) {
    if (val !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (!hasNonZero) {
    vec[32] = 1;
  }
  return normalizeUnitVector(vec);
}

function createE2EMockAIProviders(): AIProviderBundle {
  const embedding: EmbeddingProvider = {
    providerName: "mock",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((t) => makeTopicAlignedVector(t));
    },
  };

  const extraction: ExtractionProvider = {
    providerName: "mock",
    model: "mock-extraction",
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      if (params.schemaName === "EpisodeExtraction") {
        const payload = JSON.parse(params.prompt) as {
          episode_name?: string;
          reference_time?: string;
          content?: string;
        };
        const content = payload.content ?? "";
        const refTime = payload.reference_time ?? DEFAULT_TEST_NOW_ISO;

        if (content.includes("fail-extraction")) {
          throw new AIProviderError(
            "provider_request_failed",
            "mock",
            "Simulated extraction failure with Bearer secret-upstream-token-999 and fg_0123456789abcdef_secretsecretsecretsecretsecret",
            502,
          );
        }

        if (content.includes("Cloudflare")) {
          return params.schema.parse({
            entities: [
              { name: "Alice", labels: ["Person"], summary: "Principal software engineer" },
              {
                name: "Cloudflare",
                labels: ["Organization"],
                summary: "Connectivity cloud and Workers platform",
              },
            ],
            facts: [
              {
                source_entity_name: "Alice",
                target_entity_name: "Cloudflare",
                name: "WORKS_AT",
                fact: "Alice works at Cloudflare",
                valid_at: refTime,
              },
            ],
          });
        }

        if (content.includes("Acme Corp")) {
          return params.schema.parse({
            entities: [
              { name: "Alice", labels: ["Person"], summary: "Principal software engineer" },
              { name: "Acme Corp", labels: ["Organization"], summary: "Enterprise SaaS company" },
            ],
            facts: [
              {
                source_entity_name: "Alice",
                target_entity_name: "Acme Corp",
                name: "WORKS_AT",
                fact: "Alice works at Acme Corp",
                valid_at: refTime,
              },
            ],
          });
        }

        if (content.includes("Bob")) {
          return params.schema.parse({
            entities: [
              { name: "Bob", labels: ["Person"], summary: "Platform reliability engineer" },
              {
                name: "D1",
                labels: ["Database"],
                summary: "Cloudflare serverless SQLite database",
              },
            ],
            facts: [
              {
                source_entity_name: "Bob",
                target_entity_name: "D1",
                name: "USES",
                fact: "Bob uses Cloudflare D1 for graph storage",
                valid_at: refTime,
              },
            ],
          });
        }

        return params.schema.parse({
          entities: [
            { name: "Solo Entity", labels: ["Concept"], summary: `Extracted from ${content}` },
          ],
          facts: [],
        });
      }

      if (params.schemaName === "community_summary") {
        const entityLine = params.prompt
          .split("\n")
          .find((line) => line.startsWith("- ") && !line.startsWith("- (none)"));
        const hint = entityLine ? entityLine.slice(2, 60).trim() : "Cluster";
        return params.schema.parse({
          name: `Community (${hint})`,
          summary: `Cluster summary covering ${hint}`,
        });
      }

      throw new AIProviderError(
        "malformed_structured_output",
        "mock",
        `Unexpected schema ${params.schemaName}`,
      );
    },
    async generateText(params: { system: string; prompt: string }): Promise<string> {
      const compact = params.prompt.replace(/\s+/g, " ").trim();
      return `Saga Summary: ${compact.slice(0, 220)}`;
    },
  };

  const decision: DecisionProvider = {
    providerName: "mock",
    model: "mock-decision",
    async decideYesNo(params) {
      if (params.instructions.toLowerCase().includes("contradicts")) {
        const parsed = JSON.parse(params.input) as {
          existing_fact?: { name?: string; fact?: string };
          new_fact?: { name?: string; fact?: string };
        };
        const sameRelation = parsed.existing_fact?.name === parsed.new_fact?.name;
        const diffFact = parsed.existing_fact?.fact !== parsed.new_fact?.fact;
        if (sameRelation && diffFact) {
          return { answer: true, confidence: 0.95, yesProbability: 0.95 };
        }
        return { answer: false, confidence: 0.9, yesProbability: 0.1 };
      }
      // Entity resolution band (0.72 - 0.90): only merge when names match closely
      if (params.instructions.toLowerCase().includes("same real-world entity")) {
        const parsed = JSON.parse(params.input) as {
          extracted?: { name?: string };
          existing?: { name?: string };
        };
        const same =
          parsed.extracted?.name?.trim().toLowerCase() ===
          parsed.existing?.name?.trim().toLowerCase();
        return same
          ? { answer: true, confidence: 0.92, yesProbability: 0.92 }
          : { answer: false, confidence: 0.92, yesProbability: 0.08 };
      }
      return { answer: false, confidence: 0.85, yesProbability: 0.15 };
    },
    async decideChoice<K extends string>(params: { options: Record<K, string> }) {
      const keys = Object.keys(params.options) as K[];
      const first = keys[0] as K;
      const probabilities = Object.fromEntries(
        keys.map((k, idx) => [k, idx === 0 ? 1 : 0]),
      ) as Record<K, number>;
      return { choice: first, confidence: 1, probabilities };
    },
  };

  return createMockAIProviders({ embedding, extraction, decision });
}

async function restRequest<T = Record<string, unknown>>(
  harness: TestHarness,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ res: Response; data: T }> {
  return restRequestHelper<T>(harness.app, harness.env, path, options);
}

async function callMcpTool<T = Record<string, unknown>>(
  harness: TestHarness,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
  extraHeaders: Record<string, string> = {},
): Promise<{ res: Response; raw: McpToolResponsePayload; data: T }> {
  const result = await callMcpToolHelper<T>(harness.app, harness.env, name, args, {
    token,
    id,
    headers: extraHeaders,
  });
  expect(result.res.status).toBe(200);
  expect(result.res.headers.get("Cache-Control")).toBe("no-store");
  expect(result.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  return result;
}

async function bootstrapTenantAndKeys(
  harness: TestHarness,
  tenantId = "tenant-e2e",
): Promise<{
  tenantId: string;
  readKey: string;
  writeKey: string;
  adminKey: string;
}> {
  const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
  expect(bootstrapToken.length).toBeGreaterThan(0);

  const createTenantRes = await restRequest<{ tenant: { id: string; name: string } }>(
    harness,
    "/v1/admin/tenants",
    {
      method: "POST",
      token: bootstrapToken,
      body: {
        id: tenantId,
        name: `E2E Tenant (${tenantId})`,
        llm_provider: "gemini",
        embedding_provider: "workers-ai",
        decision_provider: "workers-ai",
      },
    },
  );
  expect(createTenantRes.res.status).toBe(201);
  expect(createTenantRes.data.tenant.id).toBe(tenantId);

  const mintKey = async (scopes: Array<"read" | "write" | "admin">): Promise<string> => {
    const keyRes = await restRequest<{ api_key: string; key: { tenant_id: string } }>(
      harness,
      "/v1/admin/keys",
      {
        method: "POST",
        token: bootstrapToken,
        body: {
          tenant_id: tenantId,
          scopes,
          allowed_group_ids: null,
        },
      },
    );
    expect(keyRes.res.status).toBe(201);
    expect(keyRes.data.key.tenant_id).toBe(tenantId);
    expect(keyRes.data.api_key).toMatch(/^fg_[0-9a-f]{16}_/);
    return keyRes.data.api_key;
  };

  const [readKey, writeKey, adminKey] = await Promise.all([
    mintKey(["read"]),
    mintKey(["read", "write"]),
    mintKey(["read", "write", "admin"]),
  ]);

  return { tenantId, readKey, writeKey, adminKey };
}

describe("src/mcp + src/routes: End-to-End Miniflare Worker MCP & REST Parity", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({
      baseEnv,
      nowMs: DEFAULT_TEST_NOW_MS,
      ai: createE2EMockAIProviders(),
    });
  });

  it("1 & 7: bootstraps tenant + mints scoped keys via BOOTSTRAP_ADMIN_TOKEN, serves /health, and enforces 405 Allow: POST + security headers on GET/DELETE /mcp", async () => {
    const healthRes = await harness.app.fetch(
      new Request("https://graphiti.test/health"),
      harness.env,
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: "ok" });

    const { tenantId, readKey, writeKey, adminKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-bootstrap",
    );

    // Non-bootstrap key cannot create tenants
    const nonBootstrapTenant = await restRequest<{ error: string }>(harness, "/v1/admin/tenants", {
      method: "POST",
      token: adminKey,
      body: { id: "forbidden-tenant", name: "Forbidden" },
    });
    expect(nonBootstrapTenant.res.status).toBe(403);
    expect(nonBootstrapTenant.res.headers.get("Cache-Control")).toBe("no-store");
    expect(nonBootstrapTenant.res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // Read key cannot mint keys
    const readMint = await restRequest<{ error: string }>(harness, "/v1/admin/keys", {
      method: "POST",
      token: readKey,
      body: { scopes: ["read"] },
    });
    expect(readMint.res.status).toBe(403);

    // Write key can access /v1/status as read-capable and tenant admin can mint same-tenant key
    const adminMint = await restRequest<{ api_key: string; key: { tenant_id: string } }>(
      harness,
      "/v1/admin/keys",
      {
        method: "POST",
        token: adminKey,
        body: { scopes: ["read"], allowed_group_ids: ["group-1"] },
      },
    );
    expect(adminMint.res.status).toBe(201);
    expect(adminMint.data.key.tenant_id).toBe(tenantId);

    // GET /mcp and DELETE /mcp return 405 with Allow: POST and security headers
    for (const method of ["GET", "DELETE"] as const) {
      const res = await harness.app.fetch(
        new Request("https://graphiti.test/mcp", {
          method,
          headers: {
            Authorization: `Bearer ${writeKey}`,
            Accept: MCP_ACCEPT_HEADER,
          },
        }),
        harness.env,
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("method_not_allowed");
    }
  });

  it("2: add_triplet via REST is identically readable via REST and MCP (search_memory_facts, search_nodes, get_entity_edge)", async () => {
    const { tenantId, readKey, writeKey } = await bootstrapTenantAndKeys(harness, "tenant-triplet");

    const sourceUuid = "11111111-1111-4111-8111-111111111111";
    const targetUuid = "22222222-2222-4222-8222-222222222222";
    const edgeUuid = "33333333-3333-4333-8333-333333333333";

    const addTripletRes = await restRequest<{
      tenant_id: string;
      group_id: string;
      edge: { uuid: string; fact: string };
      embedded_count: number;
      vector_ids: string[];
    }>(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        group_id: "eng",
        source_entity: {
          uuid: sourceUuid,
          name: "Alice",
          labels: ["Person"],
          summary: "Principal engineer specializing in TypeScript",
        },
        target_entity: {
          uuid: targetUuid,
          name: "TypeScript",
          labels: ["Language"],
          summary: "Typed superset of JavaScript",
        },
        edge: {
          uuid: edgeUuid,
          name: "USES",
          fact: "Alice uses TypeScript for Cloudflare Workers services",
          valid_at: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    expect(addTripletRes.res.status).toBe(200);
    expect(addTripletRes.data.tenant_id).toBe(tenantId);
    expect(addTripletRes.data.embedded_count).toBe(3);
    expect(addTripletRes.data.vector_ids).toHaveLength(3);

    // Search facts parity: REST POST /v1/search/facts vs MCP search_memory_facts
    const restFacts = await restRequest<{
      tenant_id: string;
      facts: Array<{ uuid: string; name: string; fact: string; score: number }>;
      count: number;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: { query: "Alice TypeScript", group_ids: ["eng"], max_facts: 5 },
    });
    const mcpFacts = await callMcpTool<{
      tenant_id: string;
      facts: Array<{ uuid: string; name: string; fact: string; score: number }>;
      count: number;
    }>(harness, readKey, "search_memory_facts", {
      query: "Alice TypeScript",
      group_ids: ["eng"],
      max_facts: 5,
    });

    expect(restFacts.res.status).toBe(200);
    expect(mcpFacts.raw.isError).toBeUndefined();
    expect(mcpFacts.data).toEqual(restFacts.data);
    expect(restFacts.data.count).toBe(1);
    expect(restFacts.data.facts[0]?.uuid).toBe(edgeUuid);

    // Search nodes parity: REST POST /v1/search/nodes vs MCP search_nodes
    const restNodes = await restRequest<{
      tenant_id: string;
      nodes: Array<{ uuid: string; name: string; score: number }>;
      count: number;
    }>(harness, "/v1/search/nodes", {
      method: "POST",
      token: readKey,
      body: { query: "Alice TypeScript", group_ids: ["eng"], max_nodes: 5 },
    });
    const mcpNodes = await callMcpTool<{
      tenant_id: string;
      nodes: Array<{ uuid: string; name: string; score: number }>;
      count: number;
    }>(harness, readKey, "search_nodes", {
      query: "Alice TypeScript",
      group_ids: ["eng"],
      max_nodes: 5,
    });

    expect(restNodes.res.status).toBe(200);
    expect(mcpNodes.raw.isError).toBeUndefined();
    expect(mcpNodes.data).toEqual(restNodes.data);
    expect(restNodes.data.nodes.map((n) => n.uuid)).toContain(sourceUuid);
    expect(restNodes.data.nodes.map((n) => n.uuid)).toContain(targetUuid);

    // Edge lookup parity: REST GET /v1/edges/:uuid vs MCP get_entity_edge
    const restEdge = await restRequest<{ uuid: string; fact: string; valid_at: string | null }>(
      harness,
      `/v1/edges/${edgeUuid}`,
      { token: readKey },
    );
    const mcpEdge = await callMcpTool<{ uuid: string; fact: string; valid_at: string | null }>(
      harness,
      readKey,
      "get_entity_edge",
      { uuid: edgeUuid },
    );

    expect(restEdge.res.status).toBe(200);
    expect(mcpEdge.raw.isError).toBeUndefined();
    expect(mcpEdge.data).toEqual(restEdge.data);
    expect(restEdge.data.fact).toBe("Alice uses TypeScript for Cloudflare Workers services");
  });

  it("3 & 4: executes AddEpisodeWorkflow from MCP add_memory & REST POST /v1/episodes, verifies identical provenance & bi-temporal facts, then builds communities and summarizes saga via REST & MCP", async () => {
    const { tenantId, readKey, writeKey, adminKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-workflow",
    );

    const ep1Uuid = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
    const ep2Uuid = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

    // Episode 1 queued via MCP add_memory
    const mcpAddMem = await callMcpTool<{
      workflow_id: string;
      episode_uuid: string;
      tenant_id: string;
      group_id: string;
      status: string;
    }>(harness, writeKey, "add_memory", {
      uuid: ep1Uuid,
      name: "Career Step 1",
      episode_body: "Alice started working at Acme Corp as a systems engineer.",
      group_id: "career",
      source: "message",
      reference_time: "2026-01-10T00:00:00.000Z",
      saga: "career-saga",
    });
    expect(mcpAddMem.raw.isError).toBeUndefined();
    expect(mcpAddMem.data.status).toBe("queued");
    expect(mcpAddMem.data.episode_uuid).toBe(ep1Uuid);

    // Episode 2 queued via REST POST /v1/episodes (contradicts ep1 fact at later valid_at)
    const restAddEp = await restRequest<{
      workflow_id: string;
      episode_uuid: string;
      tenant_id: string;
      group_id: string;
      status: string;
    }>(harness, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        uuid: ep2Uuid,
        name: "Career Step 2",
        episode_body: "Alice left Acme Corp and joined Cloudflare as staff engineer.",
        group_id: "career",
        source: "message",
        reference_time: "2026-06-15T00:00:00.000Z",
        saga: "career-saga",
        saga_previous_episode_uuid: ep1Uuid,
      },
    });
    expect(restAddEp.res.status).toBe(202);
    expect(restAddEp.data.status).toBe("queued");
    expect(restAddEp.data.episode_uuid).toBe(ep2Uuid);
    expect(harness.workflows.addEpisode.calls).toHaveLength(2);

    // Execute AddEpisodeWorkflow pipeline sequentially for both queued episodes
    for (const job of harness.workflows.addEpisode.calls) {
      if (!job.params) {
        throw new Error("Expected queued episode params");
      }
      const { step } = createRecordingStep();
      const wfResult = await runAddEpisodePipeline(job.params, step, harness.env, {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        workflowId: job.id,
        now: () => DEFAULT_TEST_NOW_ISO,
      });
      expect(wfResult.status).toBe("completed");
      expect(wfResult.extractedFactsCount).toBe(1);
    }

    // Verify episodes parity: REST GET /v1/episodes vs MCP get_episodes
    const restEpisodes = await restRequest<{
      tenant_id: string;
      episodes: Array<{ uuid: string; name: string; saga: string | null }>;
      count: number;
    }>(harness, "/v1/episodes?group_id=career&last_n=10", { token: readKey });
    const mcpEpisodes = await callMcpTool<{
      tenant_id: string;
      episodes: Array<{ uuid: string; name: string; saga: string | null }>;
      count: number;
    }>(harness, readKey, "get_episodes", { group_id: "career", last_n: 10 });

    expect(restEpisodes.res.status).toBe(200);
    expect(mcpEpisodes.raw.isError).toBeUndefined();
    expect(mcpEpisodes.data).toEqual(restEpisodes.data);
    expect(restEpisodes.data.count).toBe(2);
    expect(restEpisodes.data.episodes.map((e) => e.uuid)).toEqual([ep2Uuid, ep1Uuid]);

    // Verify episode provenance entities parity: GET /v1/episodes/:uuid/entities vs MCP get_episode_entities
    for (const epUuid of [ep1Uuid, ep2Uuid]) {
      const restEpEntities = await restRequest<{
        episode: { uuid: string };
        entities: Array<{ uuid: string; name: string }>;
        count: number;
      }>(harness, `/v1/episodes/${epUuid}/entities`, { token: readKey });
      const mcpEpEntities = await callMcpTool<{
        episode: { uuid: string };
        entities: Array<{ uuid: string; name: string }>;
        count: number;
      }>(harness, readKey, "get_episode_entities", { uuid: epUuid });

      expect(restEpEntities.res.status).toBe(200);
      expect(mcpEpEntities.raw.isError).toBeUndefined();
      expect(mcpEpEntities.data).toEqual(restEpEntities.data);
      expect(restEpEntities.data.count).toBe(2);
      expect(restEpEntities.data.entities.map((e) => e.name)).toContain("Alice");
    }

    // Verify bi-temporal invalidation parity on active vs historical facts
    const restActiveFacts = await restRequest<{
      facts: Array<{
        uuid: string;
        fact: string;
        valid_at: string | null;
        invalid_at: string | null;
      }>;
      count: number;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: { query: "Alice works at", group_ids: ["career"], only_active: true, max_facts: 10 },
    });
    const mcpActiveFacts = await callMcpTool<{
      facts: Array<{
        uuid: string;
        fact: string;
        valid_at: string | null;
        invalid_at: string | null;
      }>;
      count: number;
    }>(harness, readKey, "search_memory_facts", {
      query: "Alice works at",
      group_ids: ["career"],
      only_active: true,
      max_facts: 10,
    });
    expect(mcpActiveFacts.data).toEqual(restActiveFacts.data);
    expect(restActiveFacts.data.count).toBe(1);
    expect(restActiveFacts.data.facts[0]?.fact).toBe("Alice works at Cloudflare");
    expect(restActiveFacts.data.facts[0]?.invalid_at).toBeNull();

    const restAllFacts = await restRequest<{
      facts: Array<{
        uuid: string;
        fact: string;
        valid_at: string | null;
        invalid_at: string | null;
      }>;
      count: number;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: { query: "Alice works at", group_ids: ["career"], only_active: false, max_facts: 10 },
    });
    const mcpAllFacts = await callMcpTool<{
      facts: Array<{
        uuid: string;
        fact: string;
        valid_at: string | null;
        invalid_at: string | null;
      }>;
      count: number;
    }>(harness, readKey, "search_memory_facts", {
      query: "Alice works at",
      group_ids: ["career"],
      only_active: false,
      max_facts: 10,
    });
    expect(mcpAllFacts.data).toEqual(restAllFacts.data);
    expect(restAllFacts.data.count).toBe(2);
    const superseded = restAllFacts.data.facts.find((f) => f.fact === "Alice works at Acme Corp");
    expect(superseded?.valid_at).toBe("2026-01-10T00:00:00.000Z");
    expect(superseded?.invalid_at).toBe("2026-06-15T00:00:00.000Z");

    // Step 4a: build_communities via REST + MCP -> enforce admin scope & two-phase confirm_token -> execute BuildCommunitiesWorkflow -> verify GET /v1/communities
    const restWriteDenied = await restRequest<{ error: string }>(harness, "/v1/communities/build", {
      method: "POST",
      token: writeKey,
      body: { group_id: "career" },
    });
    expect(restWriteDenied.res.status).toBe(403);
    expect(restWriteDenied.data.error).toBe("insufficient_scope");

    const mcpWriteDenied = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "build_communities",
      { group_id: "career" },
    );
    expect(mcpWriteDenied.raw.isError).toBe(true);
    expect(mcpWriteDenied.data.status).toBe(403);
    expect(mcpWriteDenied.data.error).toBe("insufficient_scope");

    const restMissingToken = await restRequest<{ error: string }>(
      harness,
      "/v1/communities/build",
      {
        method: "POST",
        token: adminKey,
        body: { group_id: "career" },
      },
    );
    expect(restMissingToken.res.status).toBe(403);
    expect(restMissingToken.data.error).toBe("confirm_token_required");

    const mcpMissingToken = await callMcpTool<{ error: string; status: number }>(
      harness,
      adminKey,
      "build_communities",
      { group_id: "career" },
    );
    expect(mcpMissingToken.raw.isError).toBe(true);
    expect(mcpMissingToken.data.status).toBe(403);
    expect(mcpMissingToken.data.error).toBe("confirm_token_required");

    const restDryBuildComm = await restRequest<{
      dry_run: true;
      confirm_token: string;
      impact: { existing_communities: number; entities: number; active_edges: number };
    }>(harness, "/v1/communities/build", {
      method: "POST",
      token: adminKey,
      body: { group_id: "career", dry_run: true },
    });
    expect(restDryBuildComm.res.status).toBe(200);
    expect(restDryBuildComm.data.dry_run).toBe(true);
    expect(restDryBuildComm.data.confirm_token).toMatch(/^fgct_/);
    expect(restDryBuildComm.data.impact.existing_communities).toBe(0);
    expect(restDryBuildComm.data.impact.entities).toBeGreaterThanOrEqual(2);
    expect(restDryBuildComm.data.impact.active_edges).toBeGreaterThanOrEqual(1);

    const restBuildComm = await restRequest<{ workflow_id: string; status: string }>(
      harness,
      "/v1/communities/build",
      {
        method: "POST",
        token: adminKey,
        headers: { "X-Confirm-Token": restDryBuildComm.data.confirm_token },
        body: { group_id: "career" },
      },
    );
    expect(restBuildComm.res.status).toBe(202);
    expect(restBuildComm.data.status).toBe("queued");

    const restReplayBuildComm = await restRequest<{ error: string }>(
      harness,
      "/v1/communities/build",
      {
        method: "POST",
        token: adminKey,
        headers: { "X-Confirm-Token": restDryBuildComm.data.confirm_token },
        body: { group_id: "career" },
      },
    );
    expect(restReplayBuildComm.res.status).toBe(403);

    const mcpDryBuildComm = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { existing_communities: number; entities: number; active_edges: number };
    }>(harness, adminKey, "build_communities", { group_id: "career", dry_run: true });
    expect(mcpDryBuildComm.raw.isError).toBeUndefined();
    expect(mcpDryBuildComm.data.dry_run).toBe(true);
    expect(mcpDryBuildComm.data.confirm_token).toMatch(/^fgct_/);
    expect(mcpDryBuildComm.data.impact).toEqual(restDryBuildComm.data.impact);

    const mcpBuildComm = await callMcpTool<{ workflow_id: string; status: string }>(
      harness,
      adminKey,
      "build_communities",
      { group_id: "career", confirm_token: mcpDryBuildComm.data.confirm_token },
    );
    expect(mcpBuildComm.raw.isError).toBeUndefined();
    expect(mcpBuildComm.data.status).toBe("queued");

    const mcpReplayBuildComm = await callMcpTool<{ error: string; status: number }>(
      harness,
      adminKey,
      "build_communities",
      { group_id: "career", confirm_token: mcpDryBuildComm.data.confirm_token },
    );
    expect(mcpReplayBuildComm.raw.isError).toBe(true);
    expect(mcpReplayBuildComm.data.status).toBe(403);
    expect(harness.workflows.buildCommunities.calls).toHaveLength(2);

    const commJob = harness.workflows.buildCommunities.calls[0];
    expect(commJob?.params).toBeDefined();
    if (!commJob?.params) {
      throw new Error("Expected queued build_communities job");
    }
    const { step: commStep } = createRecordingStep();
    const commResult = await runBuildCommunitiesPipeline(
      {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        extraction: harness.ai.extraction,
        embedding: harness.ai.embedding,
        step: commStep,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
      },
      commJob.params,
    );
    expect(commResult.totalCommunities).toBeGreaterThanOrEqual(1);
    expect(commResult.summarizedCount).toBe(commResult.totalCommunities);

    const listCommRes = await restRequest<{
      tenant_id: string;
      communities: Array<{
        uuid: string;
        name: string;
        summary: string;
        member_entity_uuids: string;
      }>;
      count: number;
    }>(harness, "/v1/communities?group_id=career", { token: readKey });
    expect(listCommRes.res.status).toBe(200);
    expect(listCommRes.data.tenant_id).toBe(tenantId);
    expect(listCommRes.data.count).toBe(commResult.totalCommunities);
    expect(listCommRes.data.communities[0]?.summary).toContain("Cluster summary covering");

    // Step 4b: summarize_saga via MCP and REST updates D1 sagas.summary identically
    const mcpSaga = await callMcpTool<{
      uuid: string;
      name: string;
      summary: string;
      episodeCount: number;
    }>(harness, writeKey, "summarize_saga", {
      group_id: "career",
      saga_name: "career-saga",
    });
    expect(mcpSaga.raw.isError).toBeUndefined();
    expect(mcpSaga.data.name).toBe("career-saga");
    expect(mcpSaga.data.episodeCount).toBe(2);
    expect(mcpSaga.data.summary).toContain("Saga Summary:");

    harness.setNowMs(DEFAULT_TEST_NOW_MS + 5_000);
    const restSaga = await restRequest<{
      uuid: string;
      name: string;
      summary: string;
      episodeCount: number;
      updatedAt: string;
    }>(harness, "/v1/sagas/career-saga/summarize", {
      method: "POST",
      token: writeKey,
      body: { group_id: "career" },
    });
    expect(restSaga.res.status).toBe(200);
    expect(restSaga.data.uuid).toBe(mcpSaga.data.uuid);
    expect(restSaga.data.episodeCount).toBe(2);
    expect(restSaga.data.summary).toBe(mcpSaga.data.summary);

    const sagaRow = await baseEnv.DB.prepare(
      "SELECT summary, updated_at FROM sagas WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, restSaga.data.uuid)
      .first<{ summary: string | null; updated_at: string }>();
    expect(sagaRow?.summary).toBe(restSaga.data.summary);
    expect(sagaRow?.updated_at).toBe(restSaga.data.updatedAt);
  });

  it("5: enforces two-phase destructive guardrails across REST & MCP (delete_episode, delete_entity_edge, clear_graph) with Vectorize cleanup before D1 delete and replay rejection", async () => {
    const { tenantId, writeKey, adminKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-destructive",
    );

    // 5a: Episode with orphaned entity + edge -> DELETE /v1/episodes/:uuid?dry_run=true -> X-Confirm-Token
    const epUuid = "dddddddd-1111-4111-8111-dddddddddddd";
    await restRequest(harness, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        uuid: epUuid,
        name: "Bob D1 Episode",
        episode_body: "Bob uses Cloudflare D1.",
        group_id: "group-del",
        reference_time: DEFAULT_TEST_NOW_ISO,
      },
    });
    const epJob = harness.workflows.addEpisode.calls.shift();
    expect(epJob?.params).toBeDefined();
    if (!epJob?.params) {
      throw new Error("Expected episode job");
    }
    await runAddEpisodePipeline(epJob.params, createRecordingStep().step, harness.env, {
      db: harness.env.DB,
      vectorize: harness.vectorClient,
      ai: harness.ai,
      now: () => DEFAULT_TEST_NOW_ISO,
    });

    const epEntitiesRes = await restRequest<{ entities: Array<{ uuid: string }> }>(
      harness,
      `/v1/episodes/${epUuid}/entities`,
      { token: writeKey },
    );
    const epEdgeRow = await baseEnv.DB.prepare(
      "SELECT uuid FROM edges WHERE tenant_id = ? AND group_id = ? LIMIT 1",
    )
      .bind(tenantId, "group-del")
      .first<{ uuid: string }>();
    expect(epEntitiesRes.data.entities).toHaveLength(2);
    expect(epEdgeRow?.uuid).toBeDefined();

    const entityVecIds = await Promise.all(
      epEntitiesRes.data.entities.map((e) => toVectorId(tenantId, "e", e.uuid)),
    );
    const factVecId = await toVectorId(tenantId, "f", epEdgeRow?.uuid ?? "");
    expect(await harness.vectorize.getByIds([...entityVecIds, factVecId])).toHaveLength(3);

    // Missing confirm token returns 403
    const missingEpConfirm = await restRequest<{ error: string }>(
      harness,
      `/v1/episodes/${epUuid}`,
      { method: "DELETE", token: writeKey },
    );
    expect(missingEpConfirm.res.status).toBe(403);
    expect(missingEpConfirm.data.error).toBe("confirm_token_required");

    // Dry run issues confirm_token
    const dryEpDelete = await restRequest<{
      dry_run: true;
      confirm_token: string;
      impact: { episodes: number; deleted_edges: number; deleted_entities: number };
    }>(harness, `/v1/episodes/${epUuid}?dry_run=true`, {
      method: "DELETE",
      token: writeKey,
    });
    expect(dryEpDelete.res.status).toBe(200);
    expect(dryEpDelete.data.dry_run).toBe(true);
    expect(dryEpDelete.data.impact).toMatchObject({
      episodes: 1,
      deleted_edges: 1,
      deleted_entities: 2,
    });

    // Execute delete with X-Confirm-Token header
    const execEpDelete = await restRequest<{ deleted: true; uuid: string }>(
      harness,
      `/v1/episodes/${epUuid}`,
      {
        method: "DELETE",
        token: writeKey,
        headers: { "X-Confirm-Token": dryEpDelete.data.confirm_token },
      },
    );
    expect(execEpDelete.res.status).toBe(200);
    expect(execEpDelete.data.deleted).toBe(true);

    // Verify "f" and "e" Vectorize IDs removed AND D1 rows deleted
    expect(await harness.vectorize.getByIds([...entityVecIds, factVecId])).toEqual([]);
    const remainingEp = await baseEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, epUuid)
      .first<{ cnt: number }>();
    expect(remainingEp?.cnt).toBe(0);

    // Replaying delete_episode on a deleted record returns 404 (record no longer exists)
    const replayEpDelete = await restRequest<{ error: string }>(harness, `/v1/episodes/${epUuid}`, {
      method: "DELETE",
      token: writeKey,
      headers: { "X-Confirm-Token": dryEpDelete.data.confirm_token },
    });
    expect(replayEpDelete.res.status).toBe(404);

    // 5b: MCP delete_entity_edge (dry_run -> confirm_token) + replay isError: true
    const edgeToDeleteUuid = "44444444-4444-4444-8444-444444444444";
    await restRequest(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        group_id: "group-clear",
        source_entity: { uuid: "55555555-5555-4555-8555-555555555551", name: "Alice" },
        target_entity: { uuid: "55555555-5555-4555-8555-555555555552", name: "Cloudflare" },
        edge: {
          uuid: edgeToDeleteUuid,
          name: "DEPLOYED_ON",
          fact: "Alice deployed on Cloudflare",
        },
      },
    });
    const edgeVecId = await toVectorId(tenantId, "f", edgeToDeleteUuid);
    expect(await harness.vectorize.getByIds([edgeVecId])).toHaveLength(1);

    const dryMcpEdge = await callMcpTool<{ dry_run: true; confirm_token: string }>(
      harness,
      writeKey,
      "delete_entity_edge",
      { uuid: edgeToDeleteUuid, dry_run: true },
    );
    expect(dryMcpEdge.raw.isError).toBeUndefined();

    const execMcpEdge = await callMcpTool<{ deleted: true; uuid: string }>(
      harness,
      writeKey,
      "delete_entity_edge",
      { uuid: edgeToDeleteUuid, confirm_token: dryMcpEdge.data.confirm_token },
    );
    expect(execMcpEdge.raw.isError).toBeUndefined();
    expect(execMcpEdge.data.deleted).toBe(true);
    expect(await harness.vectorize.getByIds([edgeVecId])).toEqual([]);
    const edgeRowAfter = await baseEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, edgeToDeleteUuid)
      .first<{ cnt: number }>();
    expect(edgeRowAfter?.cnt).toBe(0);

    // Replayed MCP delete_entity_edge confirm_token returns isError: true
    const replayMcpEdge = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "delete_entity_edge",
      { uuid: edgeToDeleteUuid, confirm_token: dryMcpEdge.data.confirm_token },
    );
    expect(replayMcpEdge.raw.isError).toBe(true);

    // 5c: REST POST /v1/graph/clear + MCP clear_graph
    // Seed a second group so we test scoped group clear via REST, then full tenant clear via MCP
    await restRequest(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        group_id: "group-keep",
        source_entity: { uuid: "66666666-6666-4666-8666-666666666661", name: "Bob" },
        target_entity: { uuid: "66666666-6666-4666-8666-666666666662", name: "TypeScript" },
        edge: {
          uuid: "66666666-6666-4666-8666-666666666663",
          name: "USES",
          fact: "Bob uses TypeScript",
        },
      },
    });

    const dryRestClear = await restRequest<{ dry_run: true; confirm_token: string }>(
      harness,
      "/v1/graph/clear",
      {
        method: "POST",
        token: adminKey,
        body: { group_id: "group-clear", dry_run: true },
      },
    );
    expect(dryRestClear.res.status).toBe(200);

    const execRestClear = await restRequest<{ cleared: true; group_ids: string[] }>(
      harness,
      "/v1/graph/clear",
      {
        method: "POST",
        token: adminKey,
        body: { group_id: "group-clear", confirm_token: dryRestClear.data.confirm_token },
      },
    );
    expect(execRestClear.res.status).toBe(200);
    expect(execRestClear.data.cleared).toBe(true);
    expect((await harness.vectorize.describe()).vectorCount).toBe(3);

    // Replay REST clear token -> 403
    const replayRestClear = await restRequest<{ error: string }>(harness, "/v1/graph/clear", {
      method: "POST",
      token: adminKey,
      body: { group_id: "group-clear", confirm_token: dryRestClear.data.confirm_token },
    });
    expect(replayRestClear.res.status).toBe(403);

    // Full tenant clear via MCP clear_graph
    const dryMcpClear = await callMcpTool<{ dry_run: true; confirm_token: string }>(
      harness,
      adminKey,
      "clear_graph",
      { dry_run: true },
    );
    expect(dryMcpClear.raw.isError).toBeUndefined();

    const execMcpClear = await callMcpTool<{ cleared: true; group_ids: string }>(
      harness,
      adminKey,
      "clear_graph",
      { confirm_token: dryMcpClear.data.confirm_token },
    );
    expect(execMcpClear.raw.isError).toBeUndefined();
    expect(execMcpClear.data.cleared).toBe(true);
    expect(execMcpClear.data.group_ids).toBe("all");
    expect((await harness.vectorize.describe()).vectorCount).toBe(0);

    const replayMcpClear = await callMcpTool<{ error: string; status: number }>(
      harness,
      adminKey,
      "clear_graph",
      { confirm_token: dryMcpClear.data.confirm_token },
    );
    expect(replayMcpClear.raw.isError).toBe(true);
    expect(replayMcpClear.data.status).toBe(403);
  });

  it("6: captures workflow failure into DLQ, lists & replays via /v1/admin/dlq*, and imports FK-ordered <= 50 records via POST /v1/admin/import", async () => {
    const { tenantId, readKey, writeKey, adminKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-dlq-import",
    );

    const failingEpUuid = "77777777-7777-4777-8777-777777777777";
    await restRequest(harness, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        uuid: failingEpUuid,
        name: "Failing Episode",
        episode_body: "fail-extraction Bob uses Cloudflare D1",
        group_id: "ops",
        reference_time: DEFAULT_TEST_NOW_ISO,
      },
    });
    const failedJob = harness.workflows.addEpisode.calls.shift();
    expect(failedJob?.params).toBeDefined();
    if (!failedJob?.params) {
      throw new Error("Expected queued failing job");
    }

    await expect(
      runAddEpisodePipeline(failedJob.params, createRecordingStep().step, harness.env, {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        workflowId: failedJob.id,
        now: () => DEFAULT_TEST_NOW_ISO,
      }),
    ).rejects.toThrow(/Simulated extraction failure/);

    const listDlqRes = await restRequest<{
      tenant_id: string;
      entries: Array<{
        id: string;
        episode_uuid: string | null;
        step_name: string;
        error_message: string;
        replayed_at: number | null;
      }>;
      count: number;
    }>(harness, "/v1/admin/dlq", { token: adminKey });
    expect(listDlqRes.res.status).toBe(200);
    expect(listDlqRes.data.tenant_id).toBe(tenantId);
    expect(listDlqRes.data.count).toBe(1);
    const dlqEntry = listDlqRes.data.entries[0];
    expect(dlqEntry?.episode_uuid).toBe(failingEpUuid);
    expect(dlqEntry?.step_name).toBe("extract-entities-and-facts");
    expect(dlqEntry?.replayed_at).toBeNull();
    expect(dlqEntry?.error_message).toContain("[REDACTED]");
    expect(dlqEntry?.error_message).not.toContain("secret-upstream-token-999");

    // Replay DLQ entry
    const replayRes = await restRequest<{
      workflow_id: string;
      dlq_id: string;
      episode_uuid: string;
      status: string;
    }>(harness, `/v1/admin/dlq/${dlqEntry?.id}/replay`, {
      method: "POST",
      token: adminKey,
    });
    expect(replayRes.res.status).toBe(202);
    expect(replayRes.data.status).toBe("queued");
    expect(replayRes.data.episode_uuid).toBe(failingEpUuid);

    // Double replay is rejected with 409 Conflict
    const doubleReplay = await restRequest<{ error: string }>(
      harness,
      `/v1/admin/dlq/${dlqEntry?.id}/replay`,
      { method: "POST", token: adminKey },
    );
    expect(doubleReplay.res.status).toBe(409);
    expect(doubleReplay.data.error).toBe("dlq_already_replayed");

    // Execute replayed workflow job with original content preserved (via healthy extraction mock override)
    const replayedJob = harness.workflows.addEpisode.calls.shift();
    expect(replayedJob?.params).toBeDefined();
    if (!replayedJob?.params) {
      throw new Error("Expected replayed workflow job");
    }
    expect(replayedJob.params.replay).toBe(true);
    expect(replayedJob.params.authorizedByKeyId).toBeDefined();
    const baseHealthyAi = createE2EMockAIProviders();
    const healthyAi: AIProviderBundle = {
      ...baseHealthyAi,
      extraction: {
        ...baseHealthyAi.extraction,
        async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
          return params.schema.parse({
            entities: [
              { name: "Bob", labels: ["Person"], summary: "Engineer" },
              { name: "Cloudflare D1", labels: ["Database"], summary: "SQLite database" },
            ],
            facts: [
              {
                source_entity_name: "Bob",
                target_entity_name: "Cloudflare D1",
                name: "USES",
                fact: "Bob uses Cloudflare D1",
                valid_at: DEFAULT_TEST_NOW_ISO,
              },
            ],
          });
        },
      },
    };
    const replayedOutcome = await runAddEpisodePipeline(
      replayedJob.params,
      createRecordingStep().step,
      harness.env,
      {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: healthyAi,
        workflowId: replayedJob.id,
        now: () => DEFAULT_TEST_NOW_ISO,
      },
    );
    expect(replayedOutcome.status).toBe("completed");

    // FK-ordered import <= 50 records via POST /v1/admin/import
    const importEpUuid = "88888888-8888-4888-8888-888888888881";
    const importEnt1Uuid = "88888888-8888-4888-8888-888888888882";
    const importEnt2Uuid = "88888888-8888-4888-8888-888888888883";
    const importEdgeUuid = "88888888-8888-4888-8888-888888888884";

    const importRes = await restRequest<{
      tenant_id: string;
      imported: { episodes: number; entities: number; episode_entities: number; edges: number };
      embedded_count: number;
      vector_count: number;
    }>(harness, "/v1/admin/import", {
      method: "POST",
      token: adminKey,
      body: {
        episodes: [
          {
            uuid: importEpUuid,
            group_id: "imported",
            name: "Imported OrbStack Episode",
            source: "json",
            content: "Imported legacy Neo4j history",
            reference_time: "2025-11-01T00:00:00.000Z",
          },
        ],
        entities: [
          {
            uuid: importEnt1Uuid,
            group_id: "imported",
            name: "Neo4j Legacy",
            labels: ["Database"],
            summary: "Source graph store",
          },
          {
            uuid: importEnt2Uuid,
            group_id: "imported",
            name: "Graphiti CF",
            labels: ["System"],
            summary: "Target Cloudflare Workers graph",
          },
        ],
        episode_entities: [
          { group_id: "imported", episode_uuid: importEpUuid, entity_uuid: importEnt1Uuid },
          { group_id: "imported", episode_uuid: importEpUuid, entity_uuid: importEnt2Uuid },
        ],
        edges: [
          {
            uuid: importEdgeUuid,
            group_id: "imported",
            source_node_uuid: importEnt1Uuid,
            target_node_uuid: importEnt2Uuid,
            name: "MIGRATED_TO",
            fact: "Neo4j Legacy migrated to Graphiti CF",
            episodes: [importEpUuid],
            valid_at: "2025-11-01T00:00:00.000Z",
          },
        ],
      },
    });
    expect(importRes.res.status).toBe(200);
    expect(importRes.data.imported).toEqual({
      episodes: 1,
      entities: 2,
      episode_entities: 2,
      edges: 1,
    });
    expect(importRes.data.embedded_count).toBe(3);
    expect(importRes.data.vector_count).toBe(3);

    // Reject > 50 records in /v1/admin/import
    const oversizedImport = await restRequest<{ error: string }>(harness, "/v1/admin/import", {
      method: "POST",
      token: adminKey,
      body: {
        episodes: Array.from({ length: 51 }, (_, i) => ({
          uuid: `99999999-9999-4999-8999-${String(i).padStart(12, "0")}`,
          group_id: "imported",
          name: `Ep ${i}`,
          content: `Body ${i}`,
          reference_time: DEFAULT_TEST_NOW_ISO,
        })),
      },
    });
    expect(oversizedImport.res.status).toBe(400);
    expect(oversizedImport.data.error).toBe("validation_error");

    // Imported records are immediately queryable via both REST and MCP
    const mcpImportedEdge = await callMcpTool<{ uuid: string; fact: string }>(
      harness,
      readKey,
      "get_entity_edge",
      { uuid: importEdgeUuid },
    );
    const restImportedEdge = await restRequest<{ uuid: string; fact: string }>(
      harness,
      `/v1/edges/${importEdgeUuid}`,
      { token: readKey },
    );
    expect(mcpImportedEdge.data).toEqual(restImportedEdge.data);
    expect(restImportedEdge.data.fact).toBe("Neo4j Legacy migrated to Graphiti CF");
  });

  it("8: /v1/status and MCP get_status return identical tenant D1 counts, omitting global vector_count for read keys and including vector_count + vector_capacity_warning for admin keys", async () => {
    const { tenantId, readKey, writeKey, adminKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-status",
    );

    await restRequest(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        group_id: "main",
        source_entity: { uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", name: "Alice" },
        target_entity: { uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", name: "Cloudflare" },
        edge: {
          uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
          name: "USES",
          fact: "Alice uses Cloudflare",
        },
      },
    });

    const restReadStatus = await restRequest<{
      status: string;
      tenant_id: string;
      counts: {
        episodes: number;
        entities: number;
        edges: number;
        communities: number;
        sagas: number;
        dlq_pending: number;
      };
      vector_capacity_warning: boolean;
      vector_count?: number;
    }>(harness, "/v1/status", { token: readKey });
    const mcpReadStatus = await callMcpTool<typeof restReadStatus.data>(
      harness,
      readKey,
      "get_status",
      {},
    );

    expect(restReadStatus.res.status).toBe(200);
    expect(mcpReadStatus.raw.isError).toBeUndefined();
    expect(mcpReadStatus.data).toEqual(restReadStatus.data);
    expect(restReadStatus.data.tenant_id).toBe(tenantId);
    expect(restReadStatus.data.counts).toEqual({
      episodes: 0,
      entities: 2,
      edges: 1,
      communities: 0,
      sagas: 0,
      dlq_pending: 0,
    });
    expect("vector_count" in restReadStatus.data).toBe(false);
    expect("vector_count" in mcpReadStatus.data).toBe(false);
    expect(restReadStatus.data.vector_capacity_warning).toBe(false);

    const restAdminStatus = await restRequest<typeof restReadStatus.data>(harness, "/v1/status", {
      token: adminKey,
    });
    const mcpAdminStatus = await callMcpTool<typeof restReadStatus.data>(
      harness,
      adminKey,
      "get_status",
      {},
    );

    expect(restAdminStatus.res.status).toBe(200);
    expect(mcpAdminStatus.raw.isError).toBeUndefined();
    expect(mcpAdminStatus.data).toEqual(restAdminStatus.data);
    expect(restAdminStatus.data.vector_count).toBe(3);
    expect(restAdminStatus.data.vector_capacity_warning).toBe(false);
  });

  it("9: enforces REST vs MCP error parity across validation, AIProviderError, SQLITE_CONSTRAINT, SyntaxError, raw ZodError, unhandled Error, allowlisted details, and redactor coverage", async () => {
    const { readKey, writeKey } = await bootstrapTenantAndKeys(harness, "tenant-err-parity");

    // 9a. Single ServiceError class identity across services/errors.ts and services/graphiti.ts
    expect(ReexportedServiceError).toBe(DirectServiceError);

    // 9b. ServiceError / AuthError details allowlist drops arbitrary keys and keeps only safe keys per code
    const unknownGroupEnv = toErrorEnvelope(
      new DirectServiceError(400, "unknown_group", "Unregistered group", {
        valid_groups: ["g1"],
        secret_leak: "SECRET_SENTINEL",
        hint: "not-allowed-on-unknown-group",
      }),
    );
    expect(unknownGroupEnv).toEqual({
      status: 400,
      body: {
        error: "unknown_group",
        message: "Unregistered group",
        valid_groups: ["g1"],
      },
    });
    expect(JSON.stringify(unknownGroupEnv)).not.toContain("SECRET_SENTINEL");

    const confirmReqEnv = toErrorEnvelope(
      new AuthError(403, "confirm_token_required", "confirm_token is required"),
    );
    expect(confirmReqEnv).toEqual({
      status: 403,
      body: {
        error: "confirm_token_required",
        message: "confirm_token is required",
        hint: "Call with dry_run=true first",
      },
    });

    const providerServiceEnv = toErrorEnvelope(
      new DirectServiceError(503, "provider_misconfigured", "Missing key", {
        provider: "openai",
        raw_secret: "SECRET_SENTINEL",
      }),
    );
    expect(providerServiceEnv).toEqual({
      status: 503,
      body: {
        error: "provider_misconfigured",
        message: "Missing key",
        provider: "openai",
      },
    });

    // 9c. Redactor covers fg_, fgct_, gcf_, gcfct_, AIza..., sk-..., and Bearer
    const synFg = ["fg", "0123456789abcdef", "A".repeat(32)].join("_");
    const synGcf = ["gcf", "abcdef0123456789", "B".repeat(32)].join("_");
    const synFgct = ["fgct", "C".repeat(24)].join("_");
    const synGcfct = ["gcfct", "D".repeat(24)].join("_");
    const synAiza = `AIza${"E".repeat(35)}`;
    const synSk = `sk-${"proj-"}${"F".repeat(28)}`;
    const synBearer = `Bearer ${"tok_G".repeat(6)}`;
    const redactedSample = redactText(
      [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, synBearer].join(" | "),
    );
    for (const secret of [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, "tok_G"]) {
      expect(redactedSample).not.toContain(secret);
    }
    expect(redactedSample).toContain("fg_[REDACTED]");
    expect(redactedSample).toContain("gcf_[REDACTED]");
    expect(redactedSample).toContain("fgct_[REDACTED]");
    expect(redactedSample).toContain("gcfct_[REDACTED]");
    expect(redactedSample).toContain("AIza[REDACTED]");
    expect(redactedSample).toContain("sk-[REDACTED]");
    expect(redactedSample).toContain("Bearer [REDACTED]");

    // 9d. Malformed client input -> 400 validation_error with ONLY { path, code, message } issues
    const badSearchPayload = { query: "", max_facts: 999 };
    const restValidation = await restRequest<{
      error: string;
      message: string;
      issues: Array<Record<string, unknown>>;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: badSearchPayload,
    });
    const mcpValidation = await callMcpTool<{
      error: string;
      message: string;
      issues: Array<Record<string, unknown>>;
      status: number;
    }>(harness, readKey, "search_memory_facts", badSearchPayload);

    expect(restValidation.res.status).toBe(400);
    expect(mcpValidation.raw.isError).toBe(true);
    expect(mcpValidation.data.status).toBe(400);
    expect(restValidation.data.error).toBe("validation_error");
    expect(restValidation.data.message).toBe("Request validation failed");
    expect(restValidation.data.issues.length).toBeGreaterThanOrEqual(2);
    for (const issue of [...restValidation.data.issues, ...mcpValidation.data.issues]) {
      expect(Object.keys(issue).sort()).toEqual(["code", "message", "path"]);
      expect("received" in issue).toBe(false);
      expect("input" in issue).toBe(false);
    }
    expect({
      error: mcpValidation.data.error,
      message: mcpValidation.data.message,
      issues: mcpValidation.data.issues,
    }).toEqual(restValidation.data);

    // 9e. Invalid JSON body at readJsonBody boundary -> 400 invalid_json
    const badJsonRes = await harness.app.fetch(
      new Request("https://graphiti.test/v1/search/facts", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readKey}`,
          "Content-Type": "application/json",
        },
        body: "{not-valid-json",
      }),
      harness.env,
    );
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.json()).toEqual({
      error: "invalid_json",
      message: "Request body must be valid JSON",
    });

    // 9f. AIProviderError: provider_request_failed (502 sanitized) + 403/503/502 codes on REST & MCP
    const aiCases: Array<{
      code:
        | "provider_request_failed"
        | "unsupported_provider"
        | "ssrf_blocked"
        | "ssrf_redirect_blocked"
        | "provider_misconfigured"
        | "malformed_structured_output"
        | "invalid_decision_output"
        | "invalid_embedding_dimensions";
      expectedStatus: number;
      provider: string;
      rawMessage: string;
      expectedMessage: string;
    }> = [
      {
        code: "provider_request_failed",
        expectedStatus: 502,
        provider: "openai",
        rawMessage: "Upstream 500 SECRET_SENTINEL failure",
        expectedMessage: "Upstream AI provider request failed",
      },
      {
        code: "unsupported_provider",
        expectedStatus: 400,
        provider: "unknown-ai",
        rawMessage: "Unsupported embedding provider 'unknown-ai'",
        expectedMessage: "Unsupported embedding provider 'unknown-ai'",
      },
      {
        code: "ssrf_blocked",
        expectedStatus: 403,
        provider: "openai-compat",
        rawMessage: "Blocked private IPv4 target",
        expectedMessage: "Blocked private IPv4 target",
      },
      {
        code: "ssrf_redirect_blocked",
        expectedStatus: 403,
        provider: "openai-compat",
        rawMessage: "Blocked unsafe redirect target",
        expectedMessage: "Blocked unsafe redirect target",
      },
      {
        code: "provider_misconfigured",
        expectedStatus: 503,
        provider: "gemini",
        rawMessage: "GEMINI_API_KEY is required",
        expectedMessage: "GEMINI_API_KEY is required",
      },
      {
        code: "malformed_structured_output",
        expectedStatus: 502,
        provider: "gemini",
        rawMessage: "Model output failed schema check",
        expectedMessage: "Model output failed schema check",
      },
      {
        code: "invalid_decision_output",
        expectedStatus: 502,
        provider: "workers-ai",
        rawMessage: "Decision output was malformed",
        expectedMessage: "Decision output was malformed",
      },
      {
        code: "invalid_embedding_dimensions",
        expectedStatus: 502,
        provider: "openai",
        rawMessage: "Expected 768 dimensions",
        expectedMessage: "Expected 768 dimensions",
      },
    ];

    for (const tc of aiCases) {
      harness.setAiOverrides({
        embedding: {
          providerName: tc.provider,
          model: "test-embed",
          async embed() {
            throw new AIProviderError(tc.code, tc.provider, tc.rawMessage);
          },
        },
      });

      const restAi = await restRequest<Record<string, unknown>>(harness, "/v1/search/facts", {
        method: "POST",
        token: readKey,
        body: { query: "Alice" },
      });
      const mcpAi = await callMcpTool<Record<string, unknown>>(
        harness,
        readKey,
        "search_memory_facts",
        { query: "Alice" },
      );

      expect(restAi.res.status).toBe(tc.expectedStatus);
      expect(restAi.data).toEqual({
        error: tc.code,
        provider: tc.provider,
        message: tc.expectedMessage,
      });
      expect(mcpAi.raw.isError).toBe(true);
      expect(mcpAi.data).toEqual({
        error: tc.code,
        provider: tc.provider,
        message: tc.expectedMessage,
        status: tc.expectedStatus,
      });
      expect(JSON.stringify(restAi.data)).not.toContain("SECRET_SENTINEL");
      expect(JSON.stringify(mcpAi.data)).not.toContain("SECRET_SENTINEL");
    }

    // 9g. Raw untagged internal ZodError -> 500 internal_error + request_id on BOTH REST & MCP
    harness.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "mock-768",
        async embed() {
          z.object({ internal_field: z.string() }).parse({ internal_field: 42 });
          return [];
        },
      },
    });
    const restRawZod = await restRequest<Record<string, unknown>>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      headers: { "X-Request-Id": "req-raw-zod-rest" },
      body: { query: "Alice" },
    });
    const mcpRawZod = await callMcpTool<Record<string, unknown>>(
      harness,
      readKey,
      "search_memory_facts",
      { query: "Alice" },
      1,
      { "X-Request-Id": "req-raw-zod-mcp" },
    );
    expect(restRawZod.res.status).toBe(500);
    expect(restRawZod.res.headers.get("X-Request-Id")).toBe("req-raw-zod-rest");
    expect(restRawZod.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-raw-zod-rest",
    });
    expect(mcpRawZod.raw.isError).toBe(true);
    expect(mcpRawZod.res.headers.get("X-Request-Id")).toBe("req-raw-zod-mcp");
    expect(mcpRawZod.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-raw-zod-mcp",
      status: 500,
    });

    // 9h. Internal upstream SyntaxError (outside readJsonBody) -> 500 internal_error (NOT 400 invalid_json)
    harness.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "mock-768",
        async embed() {
          throw new SyntaxError("Unexpected token SECRET_SENTINEL in upstream payload");
        },
      },
    });
    const restInternalSyntax = await restRequest<Record<string, unknown>>(
      harness,
      "/v1/search/facts",
      {
        method: "POST",
        token: readKey,
        headers: { "X-Request-Id": "req-syntax-rest" },
        body: { query: "Alice" },
      },
    );
    const mcpInternalSyntax = await callMcpTool<Record<string, unknown>>(
      harness,
      readKey,
      "search_memory_facts",
      { query: "Alice" },
      1,
      { "X-Request-Id": "req-syntax-mcp" },
    );
    expect(restInternalSyntax.res.status).toBe(500);
    expect(restInternalSyntax.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-syntax-rest",
    });
    expect(mcpInternalSyntax.raw.isError).toBe(true);
    expect(mcpInternalSyntax.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-syntax-mcp",
      status: 500,
    });
    expect(JSON.stringify(restInternalSyntax.data)).not.toContain("SECRET_SENTINEL");
    expect(JSON.stringify(mcpInternalSyntax.data)).not.toContain("SECRET_SENTINEL");

    // 9i. SQLITE_CONSTRAINT -> 400 constraint_violation with fixed sanitized message on BOTH REST & MCP
    const constraintDb = {
      prepare() {
        throw new Error(
          "D1_ERROR: UNIQUE constraint failed: episodes.tenant_id, episodes.uuid (SECRET_SENTINEL)",
        );
      },
      batch() {
        throw new Error("SQLITE_CONSTRAINT: FOREIGN KEY constraint failed: edges.source_node_uuid");
      },
    } as unknown as D1Database;
    const constraintApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => ({
        db: constraintDb,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      }),
    });

    const restConstraintRes = await constraintApp.fetch(
      new Request("https://graphiti.test/v1/episodes", {
        method: "GET",
        headers: { Authorization: `Bearer ${writeKey}` },
      }),
      harness.env,
    );
    expect(restConstraintRes.status).toBe(400);
    const restConstraintBody = (await restConstraintRes.json()) as Record<string, unknown>;
    expect(restConstraintBody).toEqual({
      error: "constraint_violation",
      message: "Database constraint violation",
    });
    expect(JSON.stringify(restConstraintBody)).not.toContain("episodes");
    expect(JSON.stringify(restConstraintBody)).not.toContain("SECRET_SENTINEL");

    const mcpConstraintRes = await constraintApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_episodes", arguments: {} },
        }),
      }),
      harness.env,
    );
    expect(mcpConstraintRes.status).toBe(200);
    const mcpConstraintRpc =
      (await mcpConstraintRes.json()) as JsonRpcResponse<McpToolResponsePayload>;
    expect(mcpConstraintRpc.result.isError).toBe(true);
    const mcpConstraintText = mcpConstraintRpc.result.content[0]?.text ?? "";
    expect(JSON.parse(mcpConstraintText)).toEqual({
      error: "constraint_violation",
      message: "Database constraint violation",
      status: 400,
    });
    expect(mcpConstraintText).not.toContain("episodes");
    expect(mcpConstraintText).not.toContain("SECRET_SENTINEL");
  });

  it("10: SECRET_SENTINEL leak sweep across ALL 15 MCP tools, ALL REST routes, and app.onError", async () => {
    const { adminKey } = await bootstrapTenantAndKeys(harness, "tenant-sentinel");
    const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
    const SENTINEL = "SECRET_SENTINEL";

    const throwingDb = {
      prepare() {
        throw new Error(SENTINEL);
      },
      batch() {
        throw new Error(SENTINEL);
      },
      exec() {
        throw new Error(SENTINEL);
      },
    } as unknown as D1Database;

    const throwingWorkflow = {
      async create() {
        throw new Error(SENTINEL);
      },
      async get() {
        throw new Error(SENTINEL);
      },
    } as unknown as Workflow;

    const sentinelEnv: AppEnv = {
      ...harness.env,
      FEATURE_BULK_REEMBED: "true",
      ADD_EPISODE_WORKFLOW: throwingWorkflow,
      BUILD_COMMUNITIES_WORKFLOW: throwingWorkflow,
      REEMBED_GRAPH_WORKFLOW: throwingWorkflow,
    };

    const sentinelApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => ({
        db: throwingDb,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        env: sentinelEnv,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      }),
    });

    // 10a. Sweep ALL 15 MCP tools
    const mcpToolPayloads: Record<GraphitiMcpToolName, Record<string, unknown>> = {
      add_memory: { name: "ep", episode_body: "body" },
      search_memory_facts: { query: "alice" },
      search_nodes: { query: "alice" },
      add_triplet: {
        source_entity: { name: "A" },
        target_entity: { name: "B" },
        edge: { name: "REL", fact: "A rel B" },
      },
      get_episodes: {},
      delete_episode: { uuid: "11111111-1111-4111-8111-111111111111", dry_run: true },
      get_entity_edge: { uuid: "22222222-2222-4222-8222-222222222222" },
      delete_entity_edge: { uuid: "22222222-2222-4222-8222-222222222222", dry_run: true },
      get_episode_entities: { uuid: "11111111-1111-4111-8111-111111111111" },
      build_communities: { group_id: "main", dry_run: true },
      summarize_saga: { saga_name: "career" },
      clear_graph: { dry_run: true },
      get_status: {},
      register_group: { group_id: "main" },
      list_groups: {},
    };

    const sweptTools: string[] = [];
    for (const toolName of GRAPHITI_MCP_TOOL_NAMES) {
      const reqId = `req-mcp-${toolName}`;
      const res = await sentinelApp.fetch(
        new Request("https://graphiti.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminKey}`,
            Accept: MCP_ACCEPT_HEADER,
            "Content-Type": "application/json",
            "X-Request-Id": reqId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: mcpToolPayloads[toolName] },
          }),
        }),
        sentinelEnv,
      );
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain(SENTINEL);
      const rpc = JSON.parse(rawText) as JsonRpcResponse<McpToolResponsePayload>;
      expect(rpc.result.isError).toBe(true);
      const payload = JSON.parse(rpc.result.content[0]?.text ?? "{}") as Record<string, unknown>;
      expect(payload).toEqual({
        error: "internal_error",
        message: "Internal server error",
        request_id: reqId,
        status: 500,
      });
      sweptTools.push(toolName);
    }
    expect(sweptTools.sort()).toEqual([...GRAPHITI_MCP_TOOL_NAMES].sort());

    // 10b. Sweep ALL 24 REST routes
    const restCases: Array<{
      name: string;
      method: string;
      path: string;
      token: string;
      body?: unknown;
    }> = [
      { name: "status", method: "GET", path: "/v1/status", token: adminKey },
      { name: "list-groups", method: "GET", path: "/v1/groups", token: adminKey },
      {
        name: "register-group",
        method: "POST",
        path: "/v1/groups",
        token: adminKey,
        body: { group_id: "main" },
      },
      {
        name: "add-episode",
        method: "POST",
        path: "/v1/episodes",
        token: adminKey,
        body: { name: "ep", episode_body: "body" },
      },
      {
        name: "add-episode-batch",
        method: "POST",
        path: "/v1/episodes/batch",
        token: adminKey,
        body: { episodes: [{ name: "ep", episode_body: "body" }] },
      },
      { name: "list-episodes", method: "GET", path: "/v1/episodes", token: adminKey },
      {
        name: "episode-entities",
        method: "GET",
        path: "/v1/episodes/11111111-1111-4111-8111-111111111111/entities",
        token: adminKey,
      },
      {
        name: "delete-episode",
        method: "DELETE",
        path: "/v1/episodes/11111111-1111-4111-8111-111111111111?dry_run=true",
        token: adminKey,
      },
      {
        name: "add-triplet",
        method: "POST",
        path: "/v1/triplets",
        token: adminKey,
        body: {
          source_entity: { name: "A" },
          target_entity: { name: "B" },
          edge: { name: "REL", fact: "A rel B" },
        },
      },
      {
        name: "search-facts",
        method: "POST",
        path: "/v1/search/facts",
        token: adminKey,
        body: { query: "alice" },
      },
      {
        name: "search-nodes",
        method: "POST",
        path: "/v1/search/nodes",
        token: adminKey,
        body: { query: "alice" },
      },
      {
        name: "get-edge",
        method: "GET",
        path: "/v1/edges/22222222-2222-4222-8222-222222222222",
        token: adminKey,
      },
      {
        name: "delete-edge",
        method: "DELETE",
        path: "/v1/edges/22222222-2222-4222-8222-222222222222?dry_run=true",
        token: adminKey,
      },
      {
        name: "build-communities",
        method: "POST",
        path: "/v1/communities/build",
        token: adminKey,
        body: { group_id: "main", dry_run: true },
      },
      { name: "list-communities", method: "GET", path: "/v1/communities", token: adminKey },
      {
        name: "summarize-saga",
        method: "POST",
        path: "/v1/sagas/career/summarize",
        token: adminKey,
        body: { group_id: "main" },
      },
      {
        name: "clear-graph",
        method: "POST",
        path: "/v1/graph/clear",
        token: adminKey,
        body: { dry_run: true },
      },
      {
        name: "admin-create-tenant",
        method: "POST",
        path: "/v1/admin/tenants",
        token: bootstrapToken,
        body: { id: "t-new", name: "New Tenant" },
      },
      {
        name: "admin-create-key",
        method: "POST",
        path: "/v1/admin/keys",
        token: adminKey,
        body: { scopes: ["read"] },
      },
      {
        name: "admin-revoke-key",
        method: "POST",
        path: "/v1/admin/keys/0123456789abcdef/revoke",
        token: adminKey,
        body: { dry_run: true },
      },
      { name: "admin-dlq", method: "GET", path: "/v1/admin/dlq", token: adminKey },
      {
        name: "admin-dlq-replay",
        method: "POST",
        path: "/v1/admin/dlq/dlq-1/replay",
        token: adminKey,
      },
      {
        name: "admin-import",
        method: "POST",
        path: "/v1/admin/import",
        token: adminKey,
        body: { episodes: [] },
      },
      {
        name: "admin-reembed",
        method: "POST",
        path: "/v1/admin/reembed",
        token: adminKey,
        body: { group_id: "main", dry_run: true },
      },
    ];

    for (const rc of restCases) {
      const reqId = `req-rest-${rc.name}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${rc.token}`,
        "X-Request-Id": reqId,
      };
      if (rc.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      const res = await sentinelApp.fetch(
        new Request(`https://graphiti.test${rc.path}`, {
          method: rc.method,
          headers,
          ...(rc.body !== undefined ? { body: JSON.stringify(rc.body) } : {}),
        }),
        sentinelEnv,
      );
      expect(res.status, `route ${rc.name} should return 500`).toBe(500);
      const rawText = await res.text();
      expect(rawText, `route ${rc.name} leaked sentinel`).not.toContain(SENTINEL);
      expect(JSON.parse(rawText)).toEqual({
        error: "internal_error",
        message: "Internal server error",
        request_id: reqId,
      });
    }

    // 10c. app.onError delegates to handleRouteError even when depsFactory throws directly
    const throwingFactoryApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => {
        throw new Error(SENTINEL);
      },
    });
    const onErrorRes = await throwingFactoryApp.fetch(
      new Request("https://graphiti.test/v1/status", {
        headers: {
          Authorization: `Bearer ${adminKey}`,
          "X-Request-Id": "req-on-error",
        },
      }),
      harness.env,
    );
    expect(onErrorRes.status).toBe(500);
    const onErrorText = await onErrorRes.text();
    expect(onErrorText).not.toContain(SENTINEL);
    expect(JSON.parse(onErrorText)).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-on-error",
    });

    const mcpOnErrorRes = await throwingFactoryApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Request-Id": "req-mcp-on-error",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_status", arguments: {} },
        }),
      }),
      harness.env,
    );
    expect(mcpOnErrorRes.status).toBe(500);
    const mcpOnErrorText = await mcpOnErrorRes.text();
    expect(mcpOnErrorText).not.toContain(SENTINEL);
    expect(JSON.parse(mcpOnErrorText)).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-mcp-on-error",
    });
  });

  it("11: enforces tenant-boundary & group-scope regressions (body tenant_id rejection, cross-tenant mint block, confirm_token cross-tenant/op rejection, unknown_group valid_groups filtering, and Vectorize tenant_id filter)", async () => {
    const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
    const tenantA = await bootstrapTenantAndKeys(harness, "tenant-iso-a");
    const tenantB = await bootstrapTenantAndKeys(harness, "tenant-iso-b");

    // 11a. Tenant key specifying another tenant_id in body is rejected with 403 tenant_forbidden (REST & MCP)
    const restCrossBody = await restRequest<{ error: string }>(harness, "/v1/search/facts", {
      method: "POST",
      token: tenantA.readKey,
      body: { tenant_id: tenantB.tenantId, query: "Alice" },
    });
    expect(restCrossBody.res.status).toBe(403);
    expect(restCrossBody.data.error).toBe("tenant_forbidden");

    const mcpCrossBody = await callMcpTool<{ error: string; status: number }>(
      harness,
      tenantA.writeKey,
      "add_memory",
      {
        tenant_id: tenantB.tenantId,
        name: "Cross-tenant write",
        episode_body: "Should be blocked",
      },
    );
    expect(mcpCrossBody.raw.isError).toBe(true);
    expect(mcpCrossBody.data.error).toBe("tenant_forbidden");
    expect(mcpCrossBody.data.status).toBe(403);

    // 11b. Tenant admin blocked from cross-tenant key mint
    const crossTenantMint = await restRequest<{ error: string }>(harness, "/v1/admin/keys", {
      method: "POST",
      token: tenantA.adminKey,
      body: { tenant_id: tenantB.tenantId, scopes: ["read"] },
    });
    expect(crossTenantMint.res.status).toBe(403);
    expect(crossTenantMint.data.error).toBe("tenant_forbidden");

    // 11c. confirm_token cross-tenant and cross-operation rejected
    const edgeUuid = "12121212-1212-4121-8121-121212121212";
    await restRequest(harness, "/v1/triplets", {
      method: "POST",
      token: tenantA.writeKey,
      body: {
        group_id: "g1",
        source_entity: { uuid: "12121212-1212-4121-8121-121212121210", name: "Alice" },
        target_entity: { uuid: "12121212-1212-4121-8121-121212121211", name: "Workers" },
        edge: { uuid: edgeUuid, name: "USES", fact: "Alice uses Workers" },
      },
    });

    const dryDeleteEdgeA = await restRequest<{ dry_run: true; confirm_token: string }>(
      harness,
      `/v1/edges/${edgeUuid}?dry_run=true`,
      { method: "DELETE", token: tenantA.adminKey },
    );
    expect(dryDeleteEdgeA.res.status).toBe(200);
    const tokenForEdgeA = dryDeleteEdgeA.data.confirm_token;

    // Cross-operation: try using delete_edge token on clear_graph for same tenant
    const crossOpClear = await restRequest<{ error: string }>(harness, "/v1/graph/clear", {
      method: "POST",
      token: tenantA.adminKey,
      body: { confirm_token: tokenForEdgeA },
    });
    expect(crossOpClear.res.status).toBe(403);
    expect(crossOpClear.data.error).toMatch(/^confirm_token_/);

    // Cross-tenant: try using Tenant A's token on Tenant B's clear_graph
    const crossTenantClear = await restRequest<{ error: string }>(harness, "/v1/graph/clear", {
      method: "POST",
      token: tenantB.adminKey,
      body: { confirm_token: tokenForEdgeA },
    });
    expect(crossTenantClear.res.status).toBe(403);
    expect(crossTenantClear.data.error).toMatch(/^confirm_token_/);

    // 11d. unknown_group valid_groups filtered by caller's allowed_group_ids (REST & MCP)
    // Register g2 and secret-g3 first, leaving g1 unregistered
    await restRequest(harness, "/v1/groups", {
      method: "POST",
      token: tenantA.writeKey,
      body: { group_id: "g2" },
    });
    await restRequest(harness, "/v1/groups", {
      method: "POST",
      token: tenantA.writeKey,
      body: { group_id: "secret-g3" },
    });

    const mintRestricted = async (allowedGroupIds: string[]): Promise<string> => {
      const res = await restRequest<{ api_key: string }>(harness, "/v1/admin/keys", {
        method: "POST",
        token: bootstrapToken,
        body: {
          tenant_id: tenantA.tenantId,
          scopes: ["read", "write"],
          allowed_group_ids: allowedGroupIds,
        },
      });
      expect(res.res.status).toBe(201);
      return res.data.api_key;
    };

    // Case 1: Key restricted to ["g1"] writes to unregistered "g1" -> valid_groups is [] (never exposes g2 or secret-g3)
    const keyOnlyG1 = await mintRestricted(["g1"]);
    const restUnknownEmpty = await restRequest<{
      error: string;
      message: string;
      valid_groups?: string[];
    }>(harness, "/v1/episodes", {
      method: "POST",
      token: keyOnlyG1,
      body: { group_id: "g1", name: "Test", episode_body: "Unregistered g1" },
    });
    expect(restUnknownEmpty.res.status).toBe(400);
    expect(restUnknownEmpty.data.error).toBe("unknown_group");
    expect(restUnknownEmpty.data.valid_groups).toEqual([]);
    expect(restUnknownEmpty.data.message).not.toContain("g2");
    expect(restUnknownEmpty.data.message).not.toContain("secret-g3");

    const mcpUnknownEmpty = await callMcpTool<{
      error: string;
      message: string;
      valid_groups?: string[];
      status: number;
    }>(harness, keyOnlyG1, "add_memory", {
      group_id: "g1",
      name: "Test",
      episode_body: "Unregistered g1",
    });
    expect(mcpUnknownEmpty.raw.isError).toBe(true);
    expect(mcpUnknownEmpty.data.status).toBe(400);
    expect(mcpUnknownEmpty.data.error).toBe("unknown_group");
    expect(mcpUnknownEmpty.data.valid_groups).toEqual([]);
    expect(mcpUnknownEmpty.data.message).not.toContain("g2");
    expect(mcpUnknownEmpty.data.message).not.toContain("secret-g3");

    // Case 2: Register g1; key restricted to ["g1", "g_unregistered"] writes to "g_unregistered" -> valid_groups is ["g1"] only
    await restRequest(harness, "/v1/groups", {
      method: "POST",
      token: tenantA.writeKey,
      body: { group_id: "g1" },
    });
    const keyG1AndUnreg = await mintRestricted(["g1", "g_unregistered"]);
    const restUnknownFiltered = await restRequest<{
      error: string;
      message: string;
      valid_groups?: string[];
    }>(harness, "/v1/triplets", {
      method: "POST",
      token: keyG1AndUnreg,
      body: {
        group_id: "g_unregistered",
        source_entity: { name: "A" },
        target_entity: { name: "B" },
        edge: { name: "REL", fact: "A rel B" },
      },
    });
    expect(restUnknownFiltered.res.status).toBe(400);
    expect(restUnknownFiltered.data.error).toBe("unknown_group");
    expect(restUnknownFiltered.data.valid_groups).toEqual(["g1"]);
    expect(restUnknownFiltered.data.message).not.toContain("g2");
    expect(restUnknownFiltered.data.message).not.toContain("secret-g3");

    const mcpUnknownFiltered = await callMcpTool<{
      error: string;
      message: string;
      valid_groups?: string[];
      status: number;
    }>(harness, keyG1AndUnreg, "add_memory", {
      group_id: "g_unregistered",
      name: "Test",
      episode_body: "Unregistered",
    });
    expect(mcpUnknownFiltered.raw.isError).toBe(true);
    expect(mcpUnknownFiltered.data.status).toBe(400);
    expect(mcpUnknownFiltered.data.error).toBe("unknown_group");
    expect(mcpUnknownFiltered.data.valid_groups).toEqual(["g1"]);
    expect(mcpUnknownFiltered.data.message).not.toContain("g2");
    expect(mcpUnknownFiltered.data.message).not.toContain("secret-g3");

    // 11e. Vectorize query always carries tenant_id filter on both REST and MCP
    const querySpy = vi.spyOn(harness.vectorize, "query");
    const restSearch = await restRequest(harness, "/v1/search/facts", {
      method: "POST",
      token: tenantA.readKey,
      body: { query: "Alice Workers", group_ids: ["g1"] },
    });
    expect(restSearch.res.status).toBe(200);

    const mcpSearch = await callMcpTool(harness, tenantA.readKey, "search_nodes", {
      query: "Alice Workers",
      group_ids: ["g1"],
    });
    expect(mcpSearch.raw.isError).toBeUndefined();

    expect(querySpy).toHaveBeenCalled();
    for (const call of querySpy.mock.calls) {
      const opts = call[1] as { filter?: Record<string, unknown> } | undefined;
      expect(opts?.filter?.tenant_id).toBe(tenantA.tenantId);
    }
    querySpy.mockRestore();
  });

  it("12: safely parses GET query params (last_n, limit, empty strings, and include_replayed boolean parsing)", async () => {
    const { tenantId, readKey, adminKey } = await bootstrapTenantAndKeys(harness, "tenant-query");

    // Seed 6 episodes, 3 communities, and 3 DLQ entries (2 pending + 1 replayed)
    const statements: D1PreparedStatement[] = [];
    for (let i = 1; i <= 6; i++) {
      const iso = new Date(DEFAULT_TEST_NOW_MS + i * 1000).toISOString();
      statements.push(
        baseEnv.DB.prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, source_description,
            content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          tenantId,
          `ep-q-${i}`,
          "main",
          `Episode ${i}`,
          "text",
          null,
          `Episode content ${i}`,
          `sha-ep-${i}`,
          iso,
          null,
          null,
          iso,
        ),
      );
    }

    for (let i = 1; i <= 3; i++) {
      const iso = new Date(DEFAULT_TEST_NOW_MS + i * 1000).toISOString();
      statements.push(
        baseEnv.DB.prepare(
          `INSERT INTO communities (
            tenant_id, uuid, group_id, name, summary, member_entity_uuids,
            text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          tenantId,
          `comm-q-${i}`,
          "main",
          `Community ${i}`,
          `Summary ${i}`,
          "[]",
          `sha-comm-${i}`,
          iso,
          iso,
        ),
      );
    }

    const dlqRows = [
      { id: "dlq-q-1", createdAt: DEFAULT_TEST_NOW_MS + 1000, replayedAt: null },
      { id: "dlq-q-2", createdAt: DEFAULT_TEST_NOW_MS + 2000, replayedAt: null },
      {
        id: "dlq-q-3",
        createdAt: DEFAULT_TEST_NOW_MS + 3000,
        replayedAt: DEFAULT_TEST_NOW_MS + 4000,
      },
    ];
    for (const row of dlqRows) {
      statements.push(
        baseEnv.DB.prepare(
          `INSERT INTO ingestion_dlq (
            id, tenant_id, group_id, workflow_id, episode_uuid, step_name,
            error_message, payload, created_at, replayed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          row.id,
          tenantId,
          "main",
          `wf-${row.id}`,
          null,
          "extract-entities",
          "Transient error",
          "{}",
          row.createdAt,
          row.replayedAt,
        ),
      );
    }
    await baseEnv.DB.batch(statements);

    // GET /v1/episodes: ?last_n=5, ?last_n= (normalized to undefined -> default 10), and invalid values
    const epLast5 = await restRequest<{ count: number; episodes: Array<{ uuid: string }> }>(
      harness,
      "/v1/episodes?last_n=5",
      { token: readKey },
    );
    expect(epLast5.res.status).toBe(200);
    expect(epLast5.data.count).toBe(5);

    const epEmptyLastN = await restRequest<{ count: number }>(harness, "/v1/episodes?last_n=", {
      token: readKey,
    });
    expect(epEmptyLastN.res.status).toBe(200);
    expect(epEmptyLastN.data.count).toBe(6);

    const epBadLastN = await restRequest<{ error: string }>(harness, "/v1/episodes?last_n=abc", {
      token: readKey,
    });
    expect(epBadLastN.res.status).toBe(400);
    expect(epBadLastN.data.error).toBe("validation_error");

    const epZeroLastN = await restRequest<{ error: string }>(harness, "/v1/episodes?last_n=0", {
      token: readKey,
    });
    expect(epZeroLastN.res.status).toBe(400);
    expect(epZeroLastN.data.error).toBe("validation_error");

    // GET /v1/communities: ?limit=2, ?limit=10, ?limit= (normalized to undefined -> default 20), and invalid values
    const commLimit2 = await restRequest<{ count: number }>(harness, "/v1/communities?limit=2", {
      token: readKey,
    });
    expect(commLimit2.res.status).toBe(200);
    expect(commLimit2.data.count).toBe(2);

    const commLimit10 = await restRequest<{ count: number }>(harness, "/v1/communities?limit=10", {
      token: readKey,
    });
    expect(commLimit10.res.status).toBe(200);
    expect(commLimit10.data.count).toBe(3);

    const commEmptyLimit = await restRequest<{ count: number }>(harness, "/v1/communities?limit=", {
      token: readKey,
    });
    expect(commEmptyLimit.res.status).toBe(200);
    expect(commEmptyLimit.data.count).toBe(3);

    const commBadLimit = await restRequest<{ error: string }>(harness, "/v1/communities?limit=-1", {
      token: readKey,
    });
    expect(commBadLimit.res.status).toBe(400);
    expect(commBadLimit.data.error).toBe("validation_error");

    // GET /v1/admin/dlq: include_replayed=false MUST evaluate to false (never true), include_replayed=true includes replayed, ?limit= normalizes to default
    const dlqFalse = await restRequest<{
      count: number;
      entries: Array<{ id: string; replayed_at: number | null }>;
    }>(harness, "/v1/admin/dlq?include_replayed=false", { token: adminKey });
    expect(dlqFalse.res.status).toBe(200);
    expect(dlqFalse.data.count).toBe(2);
    expect(dlqFalse.data.entries.every((e) => e.replayed_at === null)).toBe(true);

    const dlqZero = await restRequest<{ count: number }>(
      harness,
      "/v1/admin/dlq?include_replayed=0",
      { token: adminKey },
    );
    expect(dlqZero.res.status).toBe(200);
    expect(dlqZero.data.count).toBe(2);

    const dlqTrue = await restRequest<{
      count: number;
      entries: Array<{ id: string; replayed_at: number | null }>;
    }>(harness, "/v1/admin/dlq?include_replayed=true", { token: adminKey });
    expect(dlqTrue.res.status).toBe(200);
    expect(dlqTrue.data.count).toBe(3);
    expect(dlqTrue.data.entries.some((e) => e.id === "dlq-q-3" && e.replayed_at !== null)).toBe(
      true,
    );

    const dlqOne = await restRequest<{ count: number }>(
      harness,
      "/v1/admin/dlq?include_replayed=1",
      { token: adminKey },
    );
    expect(dlqOne.res.status).toBe(200);
    expect(dlqOne.data.count).toBe(3);

    const dlqLimit10 = await restRequest<{ count: number }>(
      harness,
      "/v1/admin/dlq?limit=10&include_replayed=false",
      { token: adminKey },
    );
    expect(dlqLimit10.res.status).toBe(200);
    expect(dlqLimit10.data.count).toBe(2);

    const dlqLimit1 = await restRequest<{ count: number }>(
      harness,
      "/v1/admin/dlq?limit=1&include_replayed=true",
      { token: adminKey },
    );
    expect(dlqLimit1.res.status).toBe(200);
    expect(dlqLimit1.data.count).toBe(1);

    const dlqEmptyLimit = await restRequest<{ count: number }>(
      harness,
      "/v1/admin/dlq?limit=&include_replayed=false",
      { token: adminKey },
    );
    expect(dlqEmptyLimit.res.status).toBe(200);
    expect(dlqEmptyLimit.data.count).toBe(2);

    const dlqBadBool = await restRequest<{ error: string }>(
      harness,
      "/v1/admin/dlq?include_replayed=notabool",
      { token: adminKey },
    );
    expect(dlqBadBool.res.status).toBe(400);
    expect(dlqBadBool.data.error).toBe("invalid_input");

    const dlqBadLimit = await restRequest<{ error: string }>(harness, "/v1/admin/dlq?limit=abc", {
      token: adminKey,
    });
    expect(dlqBadLimit.res.status).toBe(400);
    expect(dlqBadLimit.data.error).toBe("validation_error");
  });

  it("13: enforces MCP & REST parity for add_triplet, delete_episode, register_group, and list_groups (completing 15/15 GRAPHITI_MCP_TOOL_NAMES coverage)", async () => {
    const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
    const { tenantId, readKey, writeKey } = await bootstrapTenantAndKeys(
      harness,
      "tenant-parity-15",
    );

    // 13a. register_group & list_groups parity: MCP register_group vs REST POST /v1/groups, MCP list_groups vs REST GET /v1/groups
    const mcpRegAlpha = await callMcpTool<{
      tenant_id: string;
      group_id: string;
      description: string | null;
      created: boolean;
    }>(harness, writeKey, "register_group", {
      group_id: "Alpha-Team",
      description: "Core alpha memory",
    });
    expect(mcpRegAlpha.raw.isError).toBeUndefined();
    expect(mcpRegAlpha.data.tenant_id).toBe(tenantId);
    expect(mcpRegAlpha.data.group_id).toBe("alpha-team");
    expect(mcpRegAlpha.data.description).toBe("Core alpha memory");
    expect(mcpRegAlpha.data.created).toBe(true);

    // Re-registering via REST updates description idempotently (200, created: false)
    const restUpdateAlpha = await restRequest<{
      tenant_id: string;
      group_id: string;
      description: string | null;
      created: boolean;
    }>(harness, "/v1/groups", {
      method: "POST",
      token: writeKey,
      body: { group_id: "alpha-team", description: "Updated alpha memory" },
    });
    expect(restUpdateAlpha.res.status).toBe(200);
    expect(restUpdateAlpha.data).toMatchObject({
      tenant_id: tenantId,
      group_id: "alpha-team",
      description: "Updated alpha memory",
      created: false,
    });

    // Register a second group via REST POST /v1/groups (201, created: true)
    const restRegBeta = await restRequest<{
      tenant_id: string;
      group_id: string;
      description: string | null;
      created: boolean;
    }>(harness, "/v1/groups", {
      method: "POST",
      token: writeKey,
      body: { group_id: "Beta-Team", description: "Beta workspace" },
    });
    expect(restRegBeta.res.status).toBe(201);
    expect(restRegBeta.data).toMatchObject({
      tenant_id: tenantId,
      group_id: "beta-team",
      description: "Beta workspace",
      created: true,
    });

    // Updating second group via MCP register_group returns created: false
    const mcpUpdateBeta = await callMcpTool<{
      tenant_id: string;
      group_id: string;
      description: string | null;
      created: boolean;
    }>(harness, writeKey, "register_group", {
      group_id: "beta-team",
      description: "Updated beta workspace",
    });
    expect(mcpUpdateBeta.raw.isError).toBeUndefined();
    expect(mcpUpdateBeta.data).toMatchObject({
      tenant_id: tenantId,
      group_id: "beta-team",
      description: "Updated beta workspace",
      created: false,
    });

    // list_groups parity: unrestricted read key sees identical payload across REST & MCP
    const restListGroups = await restRequest<{
      tenant_id: string;
      count: number;
      groups: Array<{ group_id: string; description: string | null }>;
    }>(harness, "/v1/groups", { token: readKey });
    const mcpListGroups = await callMcpTool<typeof restListGroups.data>(
      harness,
      readKey,
      "list_groups",
      {},
    );
    expect(restListGroups.res.status).toBe(200);
    expect(mcpListGroups.raw.isError).toBeUndefined();
    expect(mcpListGroups.data).toEqual(restListGroups.data);
    expect(restListGroups.data.count).toBe(2);
    expect(restListGroups.data.groups.map((g) => g.group_id)).toEqual(["alpha-team", "beta-team"]);

    // Group-restricted key sees only allowed groups identically on REST & MCP
    const restrictedKeyRes = await restRequest<{ api_key: string }>(harness, "/v1/admin/keys", {
      method: "POST",
      token: bootstrapToken,
      body: {
        tenant_id: tenantId,
        scopes: ["read"],
        allowed_group_ids: ["alpha-team"],
      },
    });
    expect(restrictedKeyRes.res.status).toBe(201);
    const restrictedReadKey = restrictedKeyRes.data.api_key;

    const restScopedGroups = await restRequest<typeof restListGroups.data>(harness, "/v1/groups", {
      token: restrictedReadKey,
    });
    const mcpScopedGroups = await callMcpTool<typeof restListGroups.data>(
      harness,
      restrictedReadKey,
      "list_groups",
      {},
    );
    expect(restScopedGroups.res.status).toBe(200);
    expect(mcpScopedGroups.raw.isError).toBeUndefined();
    expect(mcpScopedGroups.data).toEqual(restScopedGroups.data);
    expect(restScopedGroups.data.groups.map((g) => g.group_id)).toEqual(["alpha-team"]);

    // 13b. add_triplet parity: MCP add_triplet vs REST POST /v1/triplets
    const mcpSrcUuid = "e1111111-1111-4111-8111-111111111111";
    const mcpTgtUuid = "e2222222-2222-4222-8222-222222222222";
    const mcpEdgeUuid = "e3333333-3333-4333-8333-333333333333";

    const mcpAddTriplet = await callMcpTool<{
      tenant_id: string;
      group_id: string;
      source_entity: { uuid: string; name: string; created: boolean };
      target_entity: { uuid: string; name: string; created: boolean };
      edge: { uuid: string; name: string; fact: string; created: boolean };
      embedded_count: number;
      vector_ids: string[];
    }>(harness, writeKey, "add_triplet", {
      group_id: "alpha-team",
      source_entity: {
        uuid: mcpSrcUuid,
        name: "Alice",
        labels: ["Person"],
        summary: "Distributed systems architect",
      },
      target_entity: {
        uuid: mcpTgtUuid,
        name: "Cloudflare",
        labels: ["Organization"],
        summary: "Edge compute platform",
      },
      edge: {
        uuid: mcpEdgeUuid,
        name: "WORKS_AT",
        fact: "Alice works at Cloudflare on Workers",
        valid_at: "2026-02-01T00:00:00.000Z",
      },
    });
    expect(mcpAddTriplet.raw.isError).toBeUndefined();
    expect(mcpAddTriplet.data.tenant_id).toBe(tenantId);
    expect(mcpAddTriplet.data.group_id).toBe("alpha-team");
    expect(mcpAddTriplet.data.source_entity).toMatchObject({ uuid: mcpSrcUuid, created: true });
    expect(mcpAddTriplet.data.target_entity).toMatchObject({ uuid: mcpTgtUuid, created: true });
    expect(mcpAddTriplet.data.edge).toMatchObject({ uuid: mcpEdgeUuid, created: true });
    expect(mcpAddTriplet.data.embedded_count).toBe(3);
    expect(mcpAddTriplet.data.vector_ids).toHaveLength(3);

    // Same triplet payload via REST POST /v1/triplets into beta-team produces matching structural shape
    const restSrcUuid = "f1111111-1111-4111-8111-111111111111";
    const restTgtUuid = "f2222222-2222-4222-8222-222222222222";
    const restEdgeUuid = "f3333333-3333-4333-8333-333333333333";

    const restAddTriplet = await restRequest<typeof mcpAddTriplet.data>(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        group_id: "beta-team",
        source_entity: {
          uuid: restSrcUuid,
          name: "Alice",
          labels: ["Person"],
          summary: "Distributed systems architect",
        },
        target_entity: {
          uuid: restTgtUuid,
          name: "Cloudflare",
          labels: ["Organization"],
          summary: "Edge compute platform",
        },
        edge: {
          uuid: restEdgeUuid,
          name: "WORKS_AT",
          fact: "Alice works at Cloudflare on Workers",
          valid_at: "2026-02-01T00:00:00.000Z",
        },
      },
    });
    expect(restAddTriplet.res.status).toBe(200);
    expect(Object.keys(mcpAddTriplet.data).sort()).toEqual(Object.keys(restAddTriplet.data).sort());
    expect(restAddTriplet.data.embedded_count).toBe(mcpAddTriplet.data.embedded_count);
    expect(restAddTriplet.data.vector_ids).toHaveLength(3);

    // Cross-transport readback: MCP-created triplet is identically readable via REST GET /v1/edges/:uuid
    const restReadMcpEdge = await restRequest<{ uuid: string; fact: string }>(
      harness,
      `/v1/edges/${mcpEdgeUuid}`,
      { token: readKey },
    );
    const mcpReadMcpEdge = await callMcpTool<{ uuid: string; fact: string }>(
      harness,
      readKey,
      "get_entity_edge",
      { uuid: mcpEdgeUuid },
    );
    expect(restReadMcpEdge.res.status).toBe(200);
    expect(mcpReadMcpEdge.data).toEqual(restReadMcpEdge.data);
    expect(restReadMcpEdge.data.fact).toBe("Alice works at Cloudflare on Workers");

    // 13c. delete_episode parity: MCP delete_episode (two-phase dry_run -> confirm_token -> replay) vs REST DELETE /v1/episodes/:uuid
    const mcpDelEpUuid = "cccccccc-1111-4111-8111-cccccccccccc";
    const restDelEpUuid = "cccccccc-2222-4222-8222-cccccccccccc";

    await callMcpTool(harness, writeKey, "add_memory", {
      uuid: mcpDelEpUuid,
      name: "MCP Delete Episode",
      episode_body: "Bob uses D1 for MCP delete parity.",
      group_id: "alpha-team",
      reference_time: DEFAULT_TEST_NOW_ISO,
    });
    await restRequest(harness, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        uuid: restDelEpUuid,
        name: "REST Delete Episode",
        episode_body: "Bob uses D1 for REST delete parity.",
        group_id: "beta-team",
        reference_time: DEFAULT_TEST_NOW_ISO,
      },
    });

    expect(harness.workflows.addEpisode.calls).toHaveLength(2);
    for (const job of harness.workflows.addEpisode.calls) {
      if (!job.params) {
        throw new Error("Expected queued episode params");
      }
      await runAddEpisodePipeline(job.params, createRecordingStep().step, harness.env, {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        now: () => DEFAULT_TEST_NOW_ISO,
      });
    }

    // Missing confirm_token on MCP delete_episode returns isError: true with 403 confirm_token_required
    const mcpMissingToken = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "delete_episode",
      { uuid: mcpDelEpUuid },
    );
    expect(mcpMissingToken.raw.isError).toBe(true);
    expect(mcpMissingToken.data.error).toBe("confirm_token_required");
    expect(mcpMissingToken.data.status).toBe(403);

    // Dry-run parity between MCP delete_episode and REST DELETE /v1/episodes/:uuid?dry_run=true
    const mcpDryDel = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { episodes: number; deleted_edges: number; deleted_entities: number };
    }>(harness, writeKey, "delete_episode", { uuid: mcpDelEpUuid, dry_run: true });
    const restDryDel = await restRequest<typeof mcpDryDel.data>(
      harness,
      `/v1/episodes/${restDelEpUuid}?dry_run=true`,
      { method: "DELETE", token: writeKey },
    );
    expect(mcpDryDel.raw.isError).toBeUndefined();
    expect(restDryDel.res.status).toBe(200);
    expect(Object.keys(mcpDryDel.data).sort()).toEqual(Object.keys(restDryDel.data).sort());
    expect(mcpDryDel.data.impact).toEqual(restDryDel.data.impact);
    expect(mcpDryDel.data.impact).toMatchObject({
      episodes: 1,
      deleted_edges: 1,
      deleted_entities: 2,
    });

    // Execute delete via MCP delete_episode and REST DELETE /v1/episodes/:uuid
    const mcpExecDel = await callMcpTool<{ deleted: true; uuid: string }>(
      harness,
      writeKey,
      "delete_episode",
      { uuid: mcpDelEpUuid, confirm_token: mcpDryDel.data.confirm_token },
    );
    const restExecDel = await restRequest<{ deleted: true; uuid: string }>(
      harness,
      `/v1/episodes/${restDelEpUuid}`,
      {
        method: "DELETE",
        token: writeKey,
        headers: { "X-Confirm-Token": restDryDel.data.confirm_token },
      },
    );
    expect(mcpExecDel.raw.isError).toBeUndefined();
    expect(restExecDel.res.status).toBe(200);
    expect(Object.keys(mcpExecDel.data).sort()).toEqual(Object.keys(restExecDel.data).sort());
    expect(mcpExecDel.data).toMatchObject({ deleted: true, uuid: mcpDelEpUuid });
    expect(restExecDel.data).toMatchObject({ deleted: true, uuid: restDelEpUuid });

    // Replaying MCP delete_episode after deletion returns isError: true with 404
    const mcpReplayDel = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "delete_episode",
      { uuid: mcpDelEpUuid, confirm_token: mcpDryDel.data.confirm_token },
    );
    expect(mcpReplayDel.raw.isError).toBe(true);
    expect(mcpReplayDel.data.status).toBe(404);

    // Verify D1 episodes deleted for both MCP and REST
    const remaining = await baseEnv.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM episodes WHERE tenant_id = ? AND uuid IN (?, ?)",
    )
      .bind(tenantId, mcpDelEpUuid, restDelEpUuid)
      .first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);

    // 13d. Guardrail: every tool in GRAPHITI_MCP_TOOL_NAMES (all 15) is accounted for in this parity suite
    const parityExercisedTools: readonly GraphitiMcpToolName[] = [
      "add_memory",
      "search_memory_facts",
      "search_nodes",
      "add_triplet",
      "get_episodes",
      "delete_episode",
      "get_entity_edge",
      "delete_entity_edge",
      "get_episode_entities",
      "build_communities",
      "summarize_saga",
      "clear_graph",
      "get_status",
      "register_group",
      "list_groups",
    ];
    expect([...parityExercisedTools].sort()).toEqual([...GRAPHITI_MCP_TOOL_NAMES].sort());
  });
});
