import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AIProviderError } from "../../src/ai/errors";
import { sha256Hex } from "../../src/lib/crypto";
import { createMcpRoutes } from "../../src/mcp/server";
import { GRAPHITI_MCP_TOOL_NAMES, UNTRUSTED_STORED_DATA_NOTICE } from "../../src/mcp/tools";
import { authMiddleware, type HonoAppEnv } from "../../src/middleware/auth";
import { securityHeadersMiddleware } from "../../src/middleware/security-headers";
import type { AppEnv } from "../../src/types/env";
import { TenantVectorizeClient } from "../../src/vector/client";
import {
  callMcpTool as callMcpToolHelper,
  type JsonRpcResponse,
  MCP_ACCEPT_HEADER,
  type McpToolResponsePayload,
  postMcpRpc,
} from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import {
  createStubWorkflowBindings,
  createTestAIProviders,
  MockVectorize,
  type StubWorkflowBindings,
} from "../helpers/pure";

const baseEnv = env as unknown as TestAppEnv;

interface McpTestHarness {
  app: Hono<HonoAppEnv>;
  env: AppEnv;
  vectorize: MockVectorize;
  workflows: StubWorkflowBindings;
}

function createMcpTestHarness(): McpTestHarness {
  const vectorize = new MockVectorize();
  const vectorClient = new TenantVectorizeClient(vectorize);
  const workflows = createStubWorkflowBindings();
  const ai = createTestAIProviders({
    extraction: {
      extractStructured: async (params) => {
        throw new AIProviderError(
          "malformed_structured_output",
          "mock-extract",
          `Unexpected structured call for ${params.schemaName}`,
        );
      },
      generateText: async (params) =>
        `Saga narrative summary: ${params.prompt.replace(/\s+/g, " ").slice(0, 120)}`,
    },
    decision: {
      defaultYesNo: { answer: true, confidence: 0.9, yesProbability: 0.9 },
    },
  });

  const testEnv: AppEnv = {
    ...baseEnv,
    ...workflows.envBindings,
  };

  const app = new Hono<HonoAppEnv>();
  app.use("/mcp", securityHeadersMiddleware());
  app.use("/mcp", authMiddleware({ nowMs: () => DEFAULT_TEST_NOW_MS }));
  app.route(
    "/",
    createMcpRoutes({
      depsFactory: (runtimeEnv) => ({
        db: runtimeEnv.DB,
        vectorize: vectorClient,
        ai,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      }),
    }),
  );

  return {
    app,
    env: testEnv,
    vectorize,
    workflows,
  };
}

async function callMcpTool<T = Record<string, unknown>>(
  harness: McpTestHarness,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id: number = 1,
): Promise<{ res: Response; raw: McpToolResponsePayload; data: T }> {
  const result = await callMcpToolHelper<T>(harness.app, harness.env, name, args, {
    token,
    id,
  });
  expect(result.res.status).toBe(200);
  return result;
}

describe("src/mcp: Stateless Streamable HTTP MCP Server (/mcp)", () => {
  let harness: McpTestHarness;
  let adminKey: string;
  let writeKey: string;
  let readKey: string;
  let denyAllGroupKey: string;
  let restrictedGroupKey: string;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createMcpTestHarness();

    await seedTenant(baseEnv.DB, {
      id: "tenant-alpha",
      name: "Tenant Alpha",
      createdAt: DEFAULT_TEST_NOW_ISO,
    });
    await seedTenant(baseEnv.DB, {
      id: "tenant-beta",
      name: "Tenant Beta",
      createdAt: DEFAULT_TEST_NOW_ISO,
    });

    adminKey = (
      await mintTestKey(baseEnv, {
        tenantId: "tenant-alpha",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      })
    ).rawKey;
    writeKey = (
      await mintTestKey(baseEnv, {
        tenantId: "tenant-alpha",
        scopes: ["read", "write"],
        allowedGroupIds: null,
      })
    ).rawKey;
    readKey = (
      await mintTestKey(baseEnv, {
        tenantId: "tenant-alpha",
        scopes: ["read"],
        allowedGroupIds: null,
      })
    ).rawKey;
    denyAllGroupKey = (
      await mintTestKey(baseEnv, {
        tenantId: "tenant-alpha",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: [],
      })
    ).rawKey;
    restrictedGroupKey = (
      await mintTestKey(baseEnv, {
        tenantId: "tenant-alpha",
        scopes: ["read", "write"],
        allowedGroupIds: ["group-a"],
      })
    ).rawKey;
  });

  it("enforces auth, Accept header (406), method restrictions (405 + Allow: POST), security headers, and 64 KB body limit (413)", async () => {
    const unauthRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Accept: MCP_ACCEPT_HEADER,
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
      harness.app,
      harness.env,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { token: readKey, accept: "application/json" },
    );
    expect(noAccept.res.status).toBe(406);
    expect(noAccept.res.headers.get("Cache-Control")).toBe("no-store");
    expect(noAccept.res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const getRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${readKey}`,
          Accept: MCP_ACCEPT_HEADER,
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
          Accept: MCP_ACCEPT_HEADER,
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
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
        },
        body: oversizedChunkedStream,
      }),
      harness.env,
    );
    expect(oversizedChunkedRes.status).toBe(413);
  });

  it("lists all 15 Graphiti tools via tools/list without requiring initialize", async () => {
    const { res, json } = await postMcpRpc<{
      tools: Array<{ name: string; inputSchema: { type?: string } }>;
    }>(
      harness.app,
      harness.env,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      },
      { token: readKey },
    );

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
        valid_at: DEFAULT_TEST_NOW_ISO,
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
      vector_capacity_warning?: boolean;
    }>(harness, adminKey, "get_status", {});
    expect(adminStatus.raw.isError).toBeUndefined();
    expect(adminStatus.data.vector_count).toBeUndefined();
    expect(adminStatus.data.vector_capacity_warning).toBeUndefined();

    const bootstrapToken = harness.env.BOOTSTRAP_ADMIN_TOKEN;
    if (!bootstrapToken) {
      throw new Error("Expected BOOTSTRAP_ADMIN_TOKEN in test harness");
    }
    const bootstrapStatus = await callMcpTool<{
      vector_count?: number;
      vector_capacity_warning: boolean;
    }>(harness, bootstrapToken, "get_status", { tenant_id: "tenant-alpha" });
    expect(bootstrapStatus.raw.isError).toBeUndefined();
    expect(bootstrapStatus.data.vector_count).toBe(3);
    expect(bootstrapStatus.data.vector_capacity_warning).toBe(false);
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
    expect(harness.workflows.addEpisode.calls).toHaveLength(1);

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
        DEFAULT_TEST_NOW_ISO,
        "deploy-saga",
        DEFAULT_TEST_NOW_ISO,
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
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("tenant-alpha", "group-a", epUuid, entUuid, DEFAULT_TEST_NOW_ISO),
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
        DEFAULT_TEST_NOW_ISO,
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

    const writeBuildCommDenied = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "build_communities",
      { group_id: "group-a" },
    );
    expect(writeBuildCommDenied.raw.isError).toBe(true);
    expect(writeBuildCommDenied.data.status).toBe(403);
    expect(writeBuildCommDenied.data.error).toBe("insufficient_scope");

    const adminBuildCommMissingToken = await callMcpTool<{
      error: string;
      status: number;
      hint?: string;
    }>(harness, adminKey, "build_communities", { group_id: "group-a" });
    expect(adminBuildCommMissingToken.raw.isError).toBe(true);
    expect(adminBuildCommMissingToken.data.status).toBe(403);
    expect(adminBuildCommMissingToken.data.error).toBe("confirm_token_required");
    expect(adminBuildCommMissingToken.data.hint).toBe("Call with dry_run=true first");

    const dryBuildComm = await callMcpTool<{
      dry_run: true;
      confirm_token: string;
      impact: { existing_communities: number; entities: number; active_edges: number };
    }>(harness, adminKey, "build_communities", { group_id: "group-a", dry_run: true });
    expect(dryBuildComm.raw.isError).toBeUndefined();
    expect(dryBuildComm.data.dry_run).toBe(true);
    expect(dryBuildComm.data.confirm_token).toMatch(/^fgct_/);
    expect(dryBuildComm.data.impact).toEqual({
      existing_communities: 0,
      entities: 1,
      active_edges: 0,
    });
    expect(harness.workflows.buildCommunities.calls).toHaveLength(0);

    const buildCommRes = await callMcpTool<{
      workflow_id: string;
      status: string;
      group_id: string;
    }>(harness, adminKey, "build_communities", {
      group_id: "group-a",
      confirm_token: dryBuildComm.data.confirm_token,
    });
    expect(buildCommRes.raw.isError).toBeUndefined();
    expect(buildCommRes.data.status).toBe("queued");
    expect(buildCommRes.data.group_id).toBe("group-a");
    expect(harness.workflows.buildCommunities.calls).toHaveLength(1);

    const replayBuildComm = await callMcpTool<{ error: string; status: number }>(
      harness,
      adminKey,
      "build_communities",
      {
        group_id: "group-a",
        confirm_token: dryBuildComm.data.confirm_token,
      },
    );
    expect(replayBuildComm.raw.isError).toBe(true);
    expect(replayBuildComm.data.status).toBe(403);
    expect(harness.workflows.buildCommunities.calls).toHaveLength(1);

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
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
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
        DEFAULT_TEST_NOW_ISO,
        DEFAULT_TEST_NOW_ISO,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("tenant-alpha", "group-a", epUuid, orphanEntityUuid, DEFAULT_TEST_NOW_ISO),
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
    leakyApp.use("/mcp", authMiddleware({ nowMs: () => DEFAULT_TEST_NOW_MS }));
    leakyApp.route(
      "/",
      createMcpRoutes({
        depsFactory: (runtimeEnv) => ({
          db: runtimeEnv.DB,
          vectorize: new TenantVectorizeClient(leakyHarness.vectorize),
          ai: createTestAIProviders({
            embedding: {
              embed: async () => {
                throw new AIProviderError(
                  "provider_request_failed",
                  "openai",
                  "Upstream failed with Bearer sk-secret-12345 and key fg_0123456789abcdef_secretsecretsecretsecretsecret",
                );
              },
            },
          }),
        }),
      }),
    );

    const leakyRes = await leakyApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT_HEADER,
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
    const leakyJson = (await leakyRes.json()) as JsonRpcResponse<McpToolResponsePayload>;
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

  it("rejects clear_graph with empty group_ids: [] and handles depsFactory errors via createServiceRouter", async () => {
    const emptyGroupIds = await callMcpTool<{ error: string }>(harness, adminKey, "clear_graph", {
      group_ids: [],
      dry_run: true,
    });
    expect(emptyGroupIds.raw.isError).toBe(true);
    expect(emptyGroupIds.data.error).toBe("validation_error");

    const failingApp = new Hono<HonoAppEnv>();
    failingApp.use("/mcp", securityHeadersMiddleware());
    failingApp.use("/mcp", authMiddleware({ nowMs: () => DEFAULT_TEST_NOW_MS }));
    failingApp.route(
      "/",
      createMcpRoutes({
        depsFactory: () => {
          throw new Error("depsFactory exploded");
        },
      }),
    );
    const res = await failingApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/list",
        }),
      }),
      harness.env,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("internal_error");
  });

  it("caps MCP JSON-RPC batch size at 5 (SEC-008) and marks all stored-data tools with untrusted-data notice (SEC-010, SEC-031)", async () => {
    const oversizedBatch = Array.from({ length: 6 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/list",
    }));
    const batchRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readKey}`,
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(oversizedBatch),
      }),
      harness.env,
    );
    expect(batchRes.status).toBe(400);
    expect(((await batchRes.json()) as { error: string }).error).toBe("batch_limit_exceeded");

    const okBatch = Array.from({ length: 2 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/list",
    }));
    const okBatchRes = await harness.app.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readKey}`,
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(okBatch),
      }),
      harness.env,
    );
    expect(okBatchRes.status).toBe(200);

    const { json } = await postMcpRpc<{
      tools: Array<{ name: string; description: string }>;
    }>(
      harness.app,
      harness.env,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { token: readKey },
    );
    const byName = new Map(json.result.tools.map((t) => [t.name, t.description]));
    // Every tool whose result can echo tenant-stored content carries the notice (SEC-010).
    const storedDataTools = [
      "search_memory_facts",
      "search_nodes",
      "add_triplet",
      "get_episodes",
      "get_entity_edge",
      "get_episode_entities",
      "summarize_saga",
      "get_status",
      "register_group",
      "list_groups",
    ];
    for (const tool of storedDataTools) {
      expect(byName.get(tool), `missing notice on ${tool}`).toContain(UNTRUSTED_STORED_DATA_NOTICE);
    }
    expect(UNTRUSTED_STORED_DATA_NOTICE).toContain("untrusted stored data");
  });
});
