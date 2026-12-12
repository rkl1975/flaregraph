import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DecisionProvider } from "../src/ai/decisions";
import { type EmbeddingProvider, EXPECTED_EMBEDDING_DIMENSIONS } from "../src/ai/embeddings";
import type { ExtractionProvider } from "../src/ai/extraction";
import { AIProviderError } from "../src/ai/provider";
import { generateApiKey, sha256Hex } from "../src/auth/keys";
import { createTenant, insertApiKey } from "../src/db/tenants";
import { createMcpRoutes } from "../src/mcp/server";
import { GRAPHITI_MCP_TOOL_NAMES } from "../src/mcp/tools";
import { authMiddleware, type HonoAppEnv, securityHeadersMiddleware } from "../src/middleware/auth";
import type { AppEnv } from "../src/types/env";
import { TenantVectorizeClient } from "../src/vector/client";
import { MockVectorize } from "./helpers/mock-vectorize";

const baseEnv = env as unknown as AppEnv;
const BASE_NOW_MS = 1_796_600_000_000;
const BASE_NOW_ISO = new Date(BASE_NOW_MS).toISOString();
const MCP_ACCEPT = "application/json, text/event-stream";

function makeDeterministicVector(seedText: string): number[] {
  const vec = new Array<number>(EXPECTED_EMBEDDING_DIMENSIONS).fill(0);
  const lower = seedText.toLowerCase();
  if (lower.includes("alice") || lower.includes("typescript")) {
    vec[0] = 0.9;
    vec[1] = 0.4;
  } else if (lower.includes("bob") || lower.includes("cloudflare")) {
    vec[2] = 0.9;
    vec[3] = 0.4;
  } else {
    vec[4] = 0.9;
    vec[5] = 0.4;
  }
  let acc = 0;
  for (let i = 0; i < lower.length; i++) {
    acc = (acc + lower.charCodeAt(i) * (i + 1)) % EXPECTED_EMBEDDING_DIMENSIONS;
  }
  vec[acc] = (vec[acc] ?? 0) + 0.25;
  return vec;
}

function makeMockEmbedding(): EmbeddingProvider {
  return {
    providerName: "mock-embed",
    model: "mock-bge-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => makeDeterministicVector(text));
    },
  };
}

function makeMockExtraction(): ExtractionProvider {
  return {
    providerName: "mock-extract",
    model: "mock-gemini",
    async extractStructured<T>(params: {
      system: string;
      prompt: string;
      schema: import("zod").ZodType<T>;
      schemaName: string;
    }): Promise<T> {
      throw new AIProviderError(
        "malformed_structured_output",
        "mock-extract",
        `Unexpected structured call for ${params.schemaName}`,
      );
    },
    async generateText(params: { system: string; prompt: string }): Promise<string> {
      return `Saga narrative summary: ${params.prompt.replace(/\s+/g, " ").slice(0, 120)}`;
    },
  };
}

function makeMockDecision(): DecisionProvider {
  return {
    providerName: "mock-decision",
    model: "mock-decision-1",
    async decideYesNo() {
      return { answer: true, confidence: 0.9, yesProbability: 0.9 };
    },
    async decideChoice<K extends string>(params: { options: Record<K, string> }) {
      const keys = Object.keys(params.options) as K[];
      const choice = keys[0] as K;
      const probabilities = Object.fromEntries(
        keys.map((k, idx) => [k, idx === 0 ? 1 : 0]),
      ) as Record<K, number>;
      return { choice, confidence: 1, probabilities };
    },
  };
}

interface WorkflowCallRecord {
  workflow: "add_episode" | "build_communities";
  id: string;
  params: unknown;
}

interface McpTestHarness {
  app: Hono<HonoAppEnv>;
  env: AppEnv;
  vectorize: MockVectorize;
  workflowCalls: WorkflowCallRecord[];
  nowMs: () => number;
  setNowMs: (next: number) => void;
}

function createMcpTestHarness(): McpTestHarness {
  let currentNowMs = BASE_NOW_MS;
  const vectorize = new MockVectorize();
  const vectorClient = new TenantVectorizeClient(vectorize);
  const workflowCalls: WorkflowCallRecord[] = [];
  let seq = 0;

  const testEnv: AppEnv = {
    ...baseEnv,
    ADD_EPISODE_WORKFLOW: {
      async create(options?: { id?: string; params?: unknown }) {
        seq += 1;
        const id = options?.id ?? `wf-ep-${seq}`;
        workflowCalls.push({ workflow: "add_episode", id, params: options?.params });
        return { id } as WorkflowInstance;
      },
      async get(id: string) {
        return { id } as WorkflowInstance;
      },
    } as unknown as Workflow,
    BUILD_COMMUNITIES_WORKFLOW: {
      async create(options?: { id?: string; params?: unknown }) {
        seq += 1;
        const id = options?.id ?? `wf-comm-${seq}`;
        workflowCalls.push({ workflow: "build_communities", id, params: options?.params });
        return { id } as WorkflowInstance;
      },
      async get(id: string) {
        return { id } as WorkflowInstance;
      },
    } as unknown as Workflow,
  };

  const app = new Hono<HonoAppEnv>();
  app.use("/mcp", securityHeadersMiddleware());
  app.use("/mcp", authMiddleware({ nowMs: () => currentNowMs }));
  app.route(
    "/",
    createMcpRoutes({
      depsFactory: (runtimeEnv) => ({
        db: runtimeEnv.DB,
        vectorize: vectorClient,
        ai: {
          embedding: makeMockEmbedding(),
          extraction: makeMockExtraction(),
          decision: makeMockDecision(),
        },
        nowMs: () => currentNowMs,
      }),
    }),
  );

  return {
    app,
    env: testEnv,
    vectorize,
    workflowCalls,
    nowMs: () => currentNowMs,
    setNowMs: (next: number) => {
      currentNowMs = next;
    },
  };
}

interface JsonRpcSuccess<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result: T;
}

interface McpToolResponsePayload {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function postMcpRpc<T = unknown>(
  harness: McpTestHarness,
  token: string,
  body: Record<string, unknown>,
  acceptHeader: string | null = MCP_ACCEPT,
): Promise<{ res: Response; json: JsonRpcSuccess<T> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  if (acceptHeader !== null) {
    headers.Accept = acceptHeader;
  }

  const res = await harness.app.fetch(
    new Request("https://graphiti.test/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    harness.env,
  );
  const json = (await res.json()) as JsonRpcSuccess<T>;
  return { res, json };
}

async function callMcpTool<T = Record<string, unknown>>(
  harness: McpTestHarness,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id: number = 1,
): Promise<{ res: Response; raw: McpToolResponsePayload; data: T }> {
  const { res, json } = await postMcpRpc<McpToolResponsePayload>(harness, token, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
    },
  });

  expect(res.status).toBe(200);
  const text = json.result.content[0]?.text ?? "{}";
  const data = JSON.parse(text) as T;
  return { res, raw: json.result, data };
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

async function mintTestKey(options: {
  tenantId: string;
  scopes: Array<"read" | "write" | "admin">;
  allowedGroupIds: string[] | null;
}): Promise<string> {
  const generated = await generateApiKey(baseEnv.API_KEY_PEPPER);
  await insertApiKey(baseEnv.DB, {
    id: generated.keyId,
    tenantId: options.tenantId,
    keyHash: generated.keyHash,
    scopes: options.scopes,
    allowedGroupIds: options.allowedGroupIds,
    createdAt: BASE_NOW_MS,
    expiresAt: null,
  });
  return generated.rawKey;
}

describe("Stateless Streamable HTTP MCP Server (/mcp)", () => {
  let harness: McpTestHarness;
  let adminKey: string;
  let writeKey: string;
  let readKey: string;
  let denyAllGroupKey: string;
  let restrictedGroupKey: string;

  beforeAll(async () => {
    const migrations = baseEnv.TEST_MIGRATIONS ?? [];
    await applyD1Migrations(baseEnv.DB, migrations);
  });

  beforeEach(async () => {
    await resetDatabase();
    harness = createMcpTestHarness();

    await createTenant(baseEnv.DB, {
      id: "tenant-alpha",
      name: "Tenant Alpha",
      createdAt: BASE_NOW_ISO,
    });
    await createTenant(baseEnv.DB, {
      id: "tenant-beta",
      name: "Tenant Beta",
      createdAt: BASE_NOW_ISO,
    });

    adminKey = await mintTestKey({
      tenantId: "tenant-alpha",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    writeKey = await mintTestKey({
      tenantId: "tenant-alpha",
      scopes: ["read", "write"],
      allowedGroupIds: null,
    });
    readKey = await mintTestKey({
      tenantId: "tenant-alpha",
      scopes: ["read"],
      allowedGroupIds: null,
    });
    denyAllGroupKey = await mintTestKey({
      tenantId: "tenant-alpha",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: [],
    });
    restrictedGroupKey = await mintTestKey({
      tenantId: "tenant-alpha",
      scopes: ["read", "write"],
      allowedGroupIds: ["group-a"],
    });
  });

  it("enforces auth, Accept header (406), method restrictions (405 + Allow: POST), security headers, and 64 KB body limit (413)", async () => {
    const unauthRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Accept: MCP_ACCEPT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      harness.env,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("Cache-Control")).toBe("no-store");
    expect(unauthRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const noAccept = await postMcpRpc(
      harness,
      readKey,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      "application/json",
    );
    expect(noAccept.res.status).toBe(406);
    expect(noAccept.res.headers.get("Cache-Control")).toBe("no-store");
    expect(noAccept.res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const getRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${readKey}`,
          Accept: MCP_ACCEPT,
        },
      }),
      harness.env,
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("Allow")).toBe("POST");
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    expect(getRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const deleteRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${readKey}`,
        },
      }),
      harness.env,
    );
    expect(deleteRes.status).toBe(405);
    expect(deleteRes.headers.get("Allow")).toBe("POST");
    expect(deleteRes.headers.get("Cache-Control")).toBe("no-store");
    expect(deleteRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "add_memory",
        arguments: {
          name: "huge",
          episode_body: "x".repeat(66 * 1024),
        },
      },
    });
    const oversizedRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT,
          "Content-Type": "application/json",
        },
        body: oversizedPayload,
      }),
      harness.env,
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("Cache-Control")).toBe("no-store");
    expect(oversizedRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const oversizedChunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversizedPayload));
        controller.close();
      },
    });
    const oversizedChunkedRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT,
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
        },
        body: oversizedChunkedStream,
      }),
      harness.env,
    );
    expect(oversizedChunkedRes.status).toBe(413);
  });

  it("lists all 13 Graphiti tools via tools/list without requiring initialize", async () => {
    const { res, json } = await postMcpRpc<{
      tools: Array<{ name: string; inputSchema: { type?: string } }>;
    }>(harness, readKey, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Mcp-Session-Id")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const names = json.result.tools.map((t) => t.name).sort();
    expect(names).toEqual([...GRAPHITI_MCP_TOOL_NAMES].sort());
    expect(names).toHaveLength(15);

    for (const tool of json.result.tools) {
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("executes add_triplet, search_memory_facts, search_nodes, get_entity_edge, and get_status (read vs admin)", async () => {
    const tripletRes = await callMcpTool<{
      tenant_id: string;
      group_id: string;
      source_entity: { uuid: string; name: string };
      target_entity: { uuid: string; name: string };
      edge: { uuid: string; name: string; fact: string };
      embedded_count: number;
    }>(harness, writeKey, "add_triplet", {
      group_id: "group-a",
      source_entity: {
        uuid: "11111111-1111-4111-8111-111111111111",
        name: "Alice",
        labels: ["Person"],
        summary: "Principal TypeScript engineer",
      },
      target_entity: {
        uuid: "22222222-2222-4222-8222-222222222222",
        name: "TypeScript",
        labels: ["Language"],
        summary: "Typed superset of JavaScript",
      },
      edge: {
        uuid: "33333333-3333-4333-8333-333333333333",
        name: "USES",
        fact: "Alice uses TypeScript on Cloudflare Workers",
        valid_at: BASE_NOW_ISO,
      },
    });

    expect(tripletRes.raw.isError).toBeUndefined();
    expect(tripletRes.data.tenant_id).toBe("tenant-alpha");
    expect(tripletRes.data.group_id).toBe("group-a");
    expect(tripletRes.data.edge.uuid).toBe("33333333-3333-4333-8333-333333333333");
    expect(tripletRes.data.embedded_count).toBe(3);

    const factsRes = await callMcpTool<{
      facts: Array<{ uuid: string; fact: string; score: number }>;
      count: number;
    }>(harness, readKey, "search_memory_facts", {
      query: "Alice TypeScript",
      group_ids: ["group-a"],
      max_facts: 5,
    });
    expect(factsRes.raw.isError).toBeUndefined();
    expect(factsRes.data.count).toBe(1);
    expect(factsRes.data.facts[0]?.uuid).toBe("33333333-3333-4333-8333-333333333333");

    const nodesRes = await callMcpTool<{
      nodes: Array<{ uuid: string; name: string; score: number }>;
      count: number;
    }>(harness, readKey, "search_nodes", {
      query: "Alice",
      group_ids: ["group-a"],
      max_nodes: 5,
    });
    expect(nodesRes.raw.isError).toBeUndefined();
    expect(nodesRes.data.count).toBeGreaterThanOrEqual(1);
    expect(nodesRes.data.nodes.some((n) => n.name === "Alice")).toBe(true);

    const edgeRes = await callMcpTool<{ uuid: string; fact: string }>(
      harness,
      readKey,
      "get_entity_edge",
      { uuid: "33333333-3333-4333-8333-333333333333" },
    );
    expect(edgeRes.raw.isError).toBeUndefined();
    expect(edgeRes.data.fact).toBe("Alice uses TypeScript on Cloudflare Workers");

    const readStatus = await callMcpTool<{
      status: string;
      tenant_id: string;
      counts: { entities: number; edges: number };
      vector_count?: number;
    }>(harness, readKey, "get_status", {});
    expect(readStatus.raw.isError).toBeUndefined();
    expect(readStatus.data.status).toBe("ok");
    expect(readStatus.data.counts.entities).toBe(2);
    expect(readStatus.data.counts.edges).toBe(1);
    expect(readStatus.data.vector_count).toBeUndefined();

    const adminStatus = await callMcpTool<{
      vector_count?: number;
      vector_capacity_warning: boolean;
    }>(harness, adminKey, "get_status", {});
    expect(adminStatus.raw.isError).toBeUndefined();
    expect(adminStatus.data.vector_count).toBe(3);
    expect(adminStatus.data.vector_capacity_warning).toBe(false);
  });

  it("executes add_memory, get_episodes, get_episode_entities, build_communities, and summarize_saga", async () => {
    const addMemRes = await callMcpTool<{
      workflow_id: string;
      episode_uuid: string;
      tenant_id: string;
      group_id: string;
      status: string;
    }>(harness, writeKey, "add_memory", {
      name: "Episode 1",
      episode_body: "Bob deployed Cloudflare Workers in group-a",
      group_id: "group-a",
      saga: "deploy-saga",
    });
    expect(addMemRes.raw.isError).toBeUndefined();
    expect(addMemRes.data.status).toBe("queued");
    expect(addMemRes.data.tenant_id).toBe("tenant-alpha");
    expect(harness.workflowCalls).toHaveLength(1);
    expect(harness.workflowCalls[0]?.workflow).toBe("add_episode");

    // Seed an episode, linked entity, and saga in D1 so read/synthesis tools can operate deterministically
    const epUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const entUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sagaUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const contentSha = await sha256Hex("Bob deployed Workers");

    await baseEnv.DB.batch([
      baseEnv.DB.prepare(
        `INSERT INTO episodes (
          tenant_id, uuid, group_id, name, source, source_description, content, content_sha256, reference_time, saga, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-alpha",
        epUuid,
        "group-a",
        "Deploy Episode",
        "text",
        null,
        "Bob deployed Workers",
        contentSha,
        BASE_NOW_ISO,
        "deploy-saga",
        BASE_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-alpha",
        entUuid,
        "group-a",
        "Bob",
        "bob",
        '["Person"]',
        "Platform engineer",
        "sha-bob",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("tenant-alpha", "group-a", epUuid, entUuid, BASE_NOW_ISO),
      baseEnv.DB.prepare(
        `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-alpha",
        sagaUuid,
        "group-a",
        "deploy-saga",
        null,
        JSON.stringify([epUuid]),
        BASE_NOW_ISO,
      ),
    ]);

    const episodesRes = await callMcpTool<{
      episodes: Array<{ uuid: string; name: string }>;
      count: number;
    }>(harness, readKey, "get_episodes", { group_id: "group-a", last_n: 5 });
    expect(episodesRes.raw.isError).toBeUndefined();
    expect(episodesRes.data.count).toBe(1);
    expect(episodesRes.data.episodes[0]?.uuid).toBe(epUuid);

    const epEntitiesRes = await callMcpTool<{
      episode: { uuid: string };
      entities: Array<{ uuid: string; name: string }>;
      count: number;
    }>(harness, readKey, "get_episode_entities", { uuid: epUuid });
    expect(epEntitiesRes.raw.isError).toBeUndefined();
    expect(epEntitiesRes.data.count).toBe(1);
    expect(epEntitiesRes.data.entities[0]?.name).toBe("Bob");

    const buildCommRes = await callMcpTool<{
      workflow_id: string;
      status: string;
      group_id: string;
    }>(harness, writeKey, "build_communities", { group_id: "group-a" });
    expect(buildCommRes.raw.isError).toBeUndefined();
    expect(buildCommRes.data.status).toBe("queued");
    expect(harness.workflowCalls.some((w) => w.workflow === "build_communities")).toBe(true);

    const sagaRes = await callMcpTool<{
      uuid: string;
      name: string;
      summary: string;
      episodeCount: number;
    }>(harness, writeKey, "summarize_saga", {
      group_id: "group-a",
      saga_name: "deploy-saga",
    });
    expect(sagaRes.raw.isError).toBeUndefined();
    expect(sagaRes.data.name).toBe("deploy-saga");
    expect(sagaRes.data.episodeCount).toBe(1);
    expect(sagaRes.data.summary).toContain("Saga narrative summary:");
  });

  it("enforces two-phase dry_run -> confirm_token for delete_entity_edge, delete_episode, and clear_graph", async () => {
    await callMcpTool(harness, writeKey, "add_triplet", {
      group_id: "group-a",
      source_entity: {
        uuid: "11111111-1111-4111-8111-111111111111",
        name: "Alice",
      },
      target_entity: {
        uuid: "22222222-2222-4222-8222-222222222222",
        name: "Cloudflare",
      },
      edge: {
        uuid: "33333333-3333-4333-8333-333333333333",
        name: "WORKS_WITH",
        fact: "Alice works with Cloudflare",
      },
    });

    const missingEdgeToken = await callMcpTool<{ error: string; hint?: string }>(
      harness,
      writeKey,
      "delete_entity_edge",
      { uuid: "33333333-3333-4333-8333-333333333333" },
    );
    expect(missingEdgeToken.raw.isError).toBe(true);
    expect(missingEdgeToken.data.error).toBe("confirm_token_required");
    expect(missingEdgeToken.data.hint).toBe("Call with dry_run=true first");

    const dryEdge = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { edges: number };
    }>(harness, writeKey, "delete_entity_edge", {
      uuid: "33333333-3333-4333-8333-333333333333",
      dry_run: true,
    });
    expect(dryEdge.raw.isError).toBeUndefined();
    expect(dryEdge.data.dry_run).toBe(true);
    expect(dryEdge.data.confirm_token).toMatch(/^fgct_/);

    const delEdge = await callMcpTool<{ deleted: true; uuid: string }>(
      harness,
      writeKey,
      "delete_entity_edge",
      {
        uuid: "33333333-3333-4333-8333-333333333333",
        confirm_token: dryEdge.data.confirm_token,
      },
    );
    expect(delEdge.raw.isError).toBeUndefined();
    expect(delEdge.data.deleted).toBe(true);

    const replayEdge = await callMcpTool<{ error: string }>(
      harness,
      writeKey,
      "delete_entity_edge",
      {
        uuid: "33333333-3333-4333-8333-333333333333",
        confirm_token: dryEdge.data.confirm_token,
      },
    );
    expect(replayEdge.raw.isError).toBe(true);

    const epUuid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const orphanEntityUuid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const contentSha = await sha256Hex("Orphan ep");

    await baseEnv.DB.batch([
      baseEnv.DB.prepare(
        `INSERT INTO episodes (
          tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-alpha",
        epUuid,
        "group-a",
        "Orphan Ep",
        "text",
        "Orphan ep",
        contentSha,
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "tenant-alpha",
        orphanEntityUuid,
        "group-a",
        "OrphanEntity",
        "orphanentity",
        '["Entity"]',
        "Only in ep",
        "sha-orphan",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("tenant-alpha", "group-a", epUuid, orphanEntityUuid, BASE_NOW_ISO),
    ]);

    const dryEp = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { episodes: number; deleted_entities: number };
    }>(harness, writeKey, "delete_episode", {
      uuid: epUuid,
      dry_run: true,
    });
    expect(dryEp.raw.isError).toBeUndefined();
    expect(dryEp.data.impact.episodes).toBe(1);
    expect(dryEp.data.impact.deleted_entities).toBe(1);

    const delEp = await callMcpTool<{ deleted: true; uuid: string }>(
      harness,
      writeKey,
      "delete_episode",
      {
        uuid: epUuid,
        confirm_token: dryEp.data.confirm_token,
      },
    );
    expect(delEp.raw.isError).toBeUndefined();
    expect(delEp.data.deleted).toBe(true);

    const writeClear = await callMcpTool<{ error: string }>(harness, writeKey, "clear_graph", {
      group_id: "group-a",
      dry_run: true,
    });
    expect(writeClear.raw.isError).toBe(true);
    expect(writeClear.data.error).toBe("insufficient_scope");

    const dryClear = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { entities: number };
    }>(harness, adminKey, "clear_graph", {
      group_id: "group-a",
      dry_run: true,
    });
    expect(dryClear.raw.isError).toBeUndefined();
    expect(dryClear.data.impact.entities).toBe(2);

    const execClear = await callMcpTool<{ cleared: true; group_ids: string[] }>(
      harness,
      adminKey,
      "clear_graph",
      {
        group_id: "group-a",
        confirm_token: dryClear.data.confirm_token,
      },
    );
    expect(execClear.raw.isError).toBeUndefined();
    expect(execClear.data.cleared).toBe(true);
    expect(execClear.data.group_ids).toEqual(["group-a"]);
    expect((await harness.vectorize.describe()).vectorCount).toBe(0);
  });

  it("denies read-only keys on write/admin tools and denies allowed_group_ids: [] across all group-scoped tools", async () => {
    const readAddTriplet = await callMcpTool<{ error: string }>(harness, readKey, "add_triplet", {
      group_id: "group-a",
      source_entity: { name: "A" },
      target_entity: { name: "B" },
      edge: { name: "REL", fact: "A relates to B" },
    });
    expect(readAddTriplet.raw.isError).toBe(true);
    expect(readAddTriplet.data.error).toBe("insufficient_scope");

    const readAddMemory = await callMcpTool<{ error: string }>(harness, readKey, "add_memory", {
      name: "Blocked",
      episode_body: "Body",
    });
    expect(readAddMemory.raw.isError).toBe(true);
    expect(readAddMemory.data.error).toBe("insufficient_scope");

    const readDeleteEp = await callMcpTool<{ error: string }>(harness, readKey, "delete_episode", {
      uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      dry_run: true,
    });
    expect(readDeleteEp.raw.isError).toBe(true);
    expect(readDeleteEp.data.error).toBe("insufficient_scope");

    const readClear = await callMcpTool<{ error: string }>(harness, readKey, "clear_graph", {
      dry_run: true,
    });
    expect(readClear.raw.isError).toBe(true);
    expect(readClear.data.error).toBe("insufficient_scope");

    const denyEpisodes = await callMcpTool<{ error: string }>(
      harness,
      denyAllGroupKey,
      "get_episodes",
      {},
    );
    expect(denyEpisodes.raw.isError).toBe(true);
    expect(denyEpisodes.data.error).toBe("group_forbidden");

    const denyStatus = await callMcpTool<{ error: string }>(
      harness,
      denyAllGroupKey,
      "get_status",
      {},
    );
    expect(denyStatus.raw.isError).toBe(true);
    expect(denyStatus.data.error).toBe("group_forbidden");

    const denySearch = await callMcpTool<{ error: string }>(
      harness,
      denyAllGroupKey,
      "search_memory_facts",
      { query: "Alice" },
    );
    expect(denySearch.raw.isError).toBe(true);
    expect(denySearch.data.error).toBe("group_forbidden");

    const forbiddenGroupWrite = await callMcpTool<{ error: string }>(
      harness,
      restrictedGroupKey,
      "add_triplet",
      {
        group_id: "group-b",
        source_entity: { name: "X" },
        target_entity: { name: "Y" },
        edge: { name: "REL", fact: "X relates to Y" },
      },
    );
    expect(forbiddenGroupWrite.raw.isError).toBe(true);
    expect(forbiddenGroupWrite.data.error).toBe("group_forbidden");
  });

  it("supports bootstrap admin with tenant_id and redacts secrets in MCP tool errors", async () => {
    const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
    const statusMissingTenant = await callMcpTool<{ error: string }>(
      harness,
      bootstrapToken,
      "get_status",
      {},
    );
    expect(statusMissingTenant.raw.isError).toBe(true);
    expect(statusMissingTenant.data.error).toBe("tenant_id_required");

    const statusWithTenant = await callMcpTool<{
      tenant_id: string;
      vector_count?: number;
    }>(harness, bootstrapToken, "get_status", { tenant_id: "tenant-alpha" });
    expect(statusWithTenant.raw.isError).toBeUndefined();
    expect(statusWithTenant.data.tenant_id).toBe("tenant-alpha");
    expect(statusWithTenant.data.vector_count).toBe(0);

    const leakyHarness = createMcpTestHarness();
    const leakyApp = new Hono<HonoAppEnv>();
    leakyApp.use("/mcp", securityHeadersMiddleware());
    leakyApp.use("/mcp", authMiddleware({ nowMs: () => BASE_NOW_MS }));
    leakyApp.route(
      "/",
      createMcpRoutes({
        depsFactory: (runtimeEnv) => ({
          db: runtimeEnv.DB,
          vectorize: new TenantVectorizeClient(leakyHarness.vectorize),
          ai: {
            embedding: {
              providerName: "mock-embed",
              model: "mock-768",
              async embed() {
                throw new AIProviderError(
                  "provider_request_failed",
                  "openai",
                  "Upstream failed with Bearer sk-secret-12345 and key fg_0123456789abcdef_secretsecretsecretsecretsecret",
                );
              },
            },
            extraction: makeMockExtraction(),
            decision: makeMockDecision(),
          },
        }),
      }),
    );

    const leakyRes = await leakyApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: {
            name: "search_nodes",
            arguments: { query: "Alice" },
          },
        }),
      }),
      leakyHarness.env,
    );
    expect(leakyRes.status).toBe(200);
    const leakyJson = (await leakyRes.json()) as JsonRpcSuccess<McpToolResponsePayload>;
    expect(leakyJson.result.isError).toBe(true);
    const errText = leakyJson.result.content[0]?.text ?? "";
    const errPayload = JSON.parse(errText) as {
      error: string;
      provider: string;
      message: string;
      status: number;
    };
    expect(errPayload).toEqual({
      error: "provider_request_failed",
      provider: "openai",
      message: "Upstream AI provider request failed",
      status: 502,
    });
    expect(errText).not.toContain("sk-secret-12345");
    expect(errText).not.toContain("fg_0123456789abcdef_");
  });
});
