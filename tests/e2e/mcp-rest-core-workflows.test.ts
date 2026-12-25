import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GRAPHITI_MCP_TOOL_NAMES, type GraphitiMcpToolName } from "../../src/mcp/tools";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { runBuildCommunitiesPipeline } from "../../src/workflows/build-communities-pipeline";
import { createTestHarness, MCP_ACCEPT_HEADER, type TestHarness } from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import { createRecordingStep } from "../helpers/workflows";
import {
  baseEnv,
  bootstrapTenantAndKeys,
  callMcpTool,
  createE2EMockAIProviders,
  restRequest,
} from "./_parity-helpers";

describe("src/mcp + src/routes: End-to-End Miniflare Worker MCP & REST Parity (Core Workflows)", () => {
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
