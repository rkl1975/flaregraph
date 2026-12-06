import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DecisionProvider } from "../../src/ai/decisions";
import { type EmbeddingProvider, EXPECTED_EMBEDDING_DIMENSIONS } from "../../src/ai/embeddings";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import {
  type AIProviderBundle,
  AIProviderError,
  createMockAIProviders,
} from "../../src/ai/provider";
import { createApp } from "../../src/index";
import type { HonoAppEnv } from "../../src/middleware/auth";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import {
  type AddEpisodeParams,
  runAddEpisodePipeline,
  type WorkflowStepLike,
} from "../../src/workflows/add-episode";
import {
  type BuildCommunitiesParams,
  runBuildCommunitiesPipeline,
} from "../../src/workflows/build-communities";
import { MockVectorize } from "../helpers/mock-vectorize";

const baseEnv = env as unknown as AppEnv;
const BASE_NOW_MS = 1_796_600_000_000;
const BASE_NOW_ISO = new Date(BASE_NOW_MS).toISOString();
const MCP_ACCEPT = "application/json, text/event-stream";

function normalizeUnitVector(vec: number[]): number[] {
  let normSq = 0;
  for (const v of vec) {
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => v / norm);
}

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
        const refTime = payload.reference_time ?? BASE_NOW_ISO;

        if (content.includes("fail-extraction")) {
          throw new AIProviderError(
            "provider_request_failed",
            "mock",
            "Simulated extraction failure with Bearer secret-upstream-token-999 and gcf_0123456789abcdef_secretsecretsecretsecretsecret",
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

interface QueuedAddEpisodeJob {
  id: string;
  params: AddEpisodeParams;
}

interface QueuedBuildCommunitiesJob {
  id: string;
  params: BuildCommunitiesParams;
}

interface E2EHarness {
  app: Hono<HonoAppEnv>;
  env: AppEnv;
  vectorize: MockVectorize;
  vectorClient: TenantVectorizeClient;
  ai: AIProviderBundle;
  queuedEpisodes: QueuedAddEpisodeJob[];
  queuedCommunities: QueuedBuildCommunitiesJob[];
  nowMs: () => number;
  setNowMs: (next: number) => void;
  setAiOverrides: (overrides: Partial<AIProviderBundle>) => void;
  resetAi: () => void;
}

function createE2EHarness(): E2EHarness {
  let currentNowMs = BASE_NOW_MS;
  const vectorize = new MockVectorize({
    indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
  });
  const vectorClient = new TenantVectorizeClient(vectorize);
  let ai = createE2EMockAIProviders();
  const queuedEpisodes: QueuedAddEpisodeJob[] = [];
  const queuedCommunities: QueuedBuildCommunitiesJob[] = [];
  let seq = 0;

  const testEnv: AppEnv = {
    ...baseEnv,
    ADD_EPISODE_WORKFLOW: {
      async create(options?: { id?: string; params?: AddEpisodeParams }) {
        seq += 1;
        const id = options?.id ?? `wf-ep-${seq}`;
        if (!options?.params) {
          throw new Error("ADD_EPISODE_WORKFLOW.create called without params");
        }
        queuedEpisodes.push({ id, params: options.params });
        return { id } as WorkflowInstance;
      },
      async get(id: string) {
        return { id } as WorkflowInstance;
      },
    } as unknown as Workflow,
    BUILD_COMMUNITIES_WORKFLOW: {
      async create(options?: { id?: string; params?: BuildCommunitiesParams }) {
        seq += 1;
        const id = options?.id ?? `wf-comm-${seq}`;
        if (!options?.params) {
          throw new Error("BUILD_COMMUNITIES_WORKFLOW.create called without params");
        }
        queuedCommunities.push({ id, params: options.params });
        return { id } as WorkflowInstance;
      },
      async get(id: string) {
        return { id } as WorkflowInstance;
      },
    } as unknown as Workflow,
  };

  const app = createApp({
    authOptions: {
      nowMs: () => currentNowMs,
    },
    depsFactory: (runtimeEnv) => ({
      db: runtimeEnv.DB,
      vectorize: vectorClient,
      ai,
      nowMs: () => currentNowMs,
    }),
  });

  return {
    app,
    env: testEnv,
    vectorize,
    vectorClient,
    ai,
    queuedEpisodes,
    queuedCommunities,
    nowMs: () => currentNowMs,
    setNowMs: (next: number) => {
      currentNowMs = next;
    },
    setAiOverrides: (overrides) => {
      ai = createMockAIProviders({
        embedding: overrides.embedding ?? ai.embedding,
        extraction: overrides.extraction ?? ai.extraction,
        decision: overrides.decision ?? ai.decision,
      });
    },
    resetAi: () => {
      ai = createE2EMockAIProviders();
    },
  };
}

function createStepRunner(): { step: WorkflowStepLike; stepNames: string[] } {
  const stepNames: string[] = [];
  const step: WorkflowStepLike = {
    async do<T extends Rpc.Serializable<T>>(name: string, callback: () => Promise<T>): Promise<T> {
      stepNames.push(name);
      return callback();
    },
  };
  return { step, stepNames };
}

async function resetDatabase(): Promise<void> {
  await baseEnv.DB.batch([
    baseEnv.DB.prepare("DELETE FROM ingestion_dlq"),
    baseEnv.DB.prepare("DELETE FROM confirm_tokens"),
    baseEnv.DB.prepare("DELETE FROM sagas"),
    baseEnv.DB.prepare("DELETE FROM communities"),
    baseEnv.DB.prepare("DELETE FROM edges"),
    baseEnv.DB.prepare("DELETE FROM episode_entities"),
    baseEnv.DB.prepare("DELETE FROM entities"),
    baseEnv.DB.prepare("DELETE FROM episodes"),
    baseEnv.DB.prepare("DELETE FROM api_keys"),
    baseEnv.DB.prepare("DELETE FROM tenants"),
  ]);
}

async function restRequest<T = Record<string, unknown>>(
  harness: E2EHarness,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ res: Response; data: T }> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await harness.app.fetch(
    new Request(`https://graphiti.test${path}`, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    harness.env,
  );
  const data = (await res.json()) as T;
  return { res, data };
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result: T;
}

interface McpToolResultPayload {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function callMcpTool<T = Record<string, unknown>>(
  harness: E2EHarness,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
): Promise<{ res: Response; raw: McpToolResultPayload; data: T }> {
  const res = await harness.app.fetch(
    new Request("https://graphiti.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: MCP_ACCEPT,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    harness.env,
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

  const rpc = (await res.json()) as JsonRpcResponse<McpToolResultPayload>;
  const text = rpc.result.content[0]?.text ?? "{}";
  const data = JSON.parse(text) as T;
  return { res, raw: rpc.result, data };
}

async function bootstrapTenantAndKeys(
  harness: E2EHarness,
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
    expect(keyRes.data.api_key).toMatch(/^gcf_[0-9a-f]{16}_/);
    return keyRes.data.api_key;
  };

  const [readKey, writeKey, adminKey] = await Promise.all([
    mintKey(["read"]),
    mintKey(["read", "write"]),
    mintKey(["read", "write", "admin"]),
  ]);

  return { tenantId, readKey, writeKey, adminKey };
}

describe("M5 S5.4: End-to-End Miniflare Worker MCP & REST Parity", () => {
  let harness: E2EHarness;

  beforeAll(async () => {
    await applyD1Migrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await resetDatabase();
    harness = createE2EHarness();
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
            Accept: MCP_ACCEPT,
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
    const { tenantId, readKey, writeKey } = await bootstrapTenantAndKeys(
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
    expect(harness.queuedEpisodes).toHaveLength(2);

    // Execute AddEpisodeWorkflow pipeline sequentially for both queued episodes
    for (const job of harness.queuedEpisodes) {
      const { step } = createStepRunner();
      const wfResult = await runAddEpisodePipeline(job.params, step, harness.env, {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        workflowId: job.id,
        now: () => BASE_NOW_ISO,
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

    // Step 4a: build_communities via REST + MCP -> execute BuildCommunitiesWorkflow -> verify GET /v1/communities
    const restBuildComm = await restRequest<{ workflow_id: string; status: string }>(
      harness,
      "/v1/communities/build",
      {
        method: "POST",
        token: writeKey,
        body: { group_id: "career" },
      },
    );
    expect(restBuildComm.res.status).toBe(202);
    expect(restBuildComm.data.status).toBe("queued");

    const mcpBuildComm = await callMcpTool<{ workflow_id: string; status: string }>(
      harness,
      writeKey,
      "build_communities",
      { group_id: "career" },
    );
    expect(mcpBuildComm.raw.isError).toBeUndefined();
    expect(mcpBuildComm.data.status).toBe("queued");
    expect(harness.queuedCommunities).toHaveLength(2);

    const commJob = harness.queuedCommunities[0];
    expect(commJob).toBeDefined();
    if (!commJob) {
      throw new Error("Expected queued build_communities job");
    }
    const { step: commStep } = createStepRunner();
    const commResult = await runBuildCommunitiesPipeline(
      {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        extraction: harness.ai.extraction,
        embedding: harness.ai.embedding,
        step: commStep,
        now: () => new Date(BASE_NOW_MS),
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

    harness.setNowMs(BASE_NOW_MS + 5_000);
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
        reference_time: BASE_NOW_ISO,
      },
    });
    const epJob = harness.queuedEpisodes.shift();
    expect(epJob).toBeDefined();
    if (!epJob) {
      throw new Error("Expected episode job");
    }
    await runAddEpisodePipeline(epJob.params, createStepRunner().step, harness.env, {
      db: harness.env.DB,
      vectorize: harness.vectorClient,
      ai: harness.ai,
      now: () => BASE_NOW_ISO,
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
        reference_time: BASE_NOW_ISO,
      },
    });
    const failedJob = harness.queuedEpisodes.shift();
    expect(failedJob).toBeDefined();
    if (!failedJob) {
      throw new Error("Expected queued failing job");
    }

    await expect(
      runAddEpisodePipeline(failedJob.params, createStepRunner().step, harness.env, {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        workflowId: failedJob.id,
        now: () => BASE_NOW_ISO,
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

    // Execute replayed workflow job with repaired content (via healthy extraction mock override)
    const replayedJob = harness.queuedEpisodes.shift();
    expect(replayedJob).toBeDefined();
    if (!replayedJob) {
      throw new Error("Expected replayed workflow job");
    }
    expect(replayedJob.params.replay).toBe(true);
    const healthyAi = createE2EMockAIProviders();
    const repairedParams: AddEpisodeParams = {
      ...replayedJob.params,
      content: "Bob uses Cloudflare D1 for graph storage",
    };
    const replayedOutcome = await runAddEpisodePipeline(
      repairedParams,
      createStepRunner().step,
      harness.env,
      {
        db: harness.env.DB,
        vectorize: harness.vectorClient,
        ai: healthyAi,
        workflowId: replayedJob.id,
        now: () => BASE_NOW_ISO,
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
          reference_time: BASE_NOW_ISO,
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
});
