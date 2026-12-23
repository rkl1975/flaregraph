import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness, type TestHarness } from "../helpers/app";
import { DEFAULT_TEST_NOW_MS, ensureTestMigrations, resetAllTables } from "../helpers/db";
import {
  baseEnv,
  bootstrapTenantAndKeys,
  callMcpTool,
  createE2EMockAIProviders,
  restRequest,
} from "./_parity-helpers";

describe("src/mcp + src/routes: End-to-End Miniflare Worker MCP & REST Parity (Isolation & Parsing)", () => {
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

  it("keeps parseable non-canonical timestamps searchable through temporal filters", async () => {
    const { readKey, writeKey } = await bootstrapTenantAndKeys(harness, "tenant-timeparse");
    const edgeUuid = "44444444-4444-4444-8444-444444444444";

    const addTriplet = await restRequest<{ edge: { uuid: string; valid_at: string | null } }>(
      harness,
      "/v1/triplets",
      {
        method: "POST",
        token: writeKey,
        body: {
          group_id: "main",
          source_entity: { name: "Temporal Alice" },
          target_entity: { name: "Temporal Workers" },
          edge: {
            uuid: edgeUuid,
            name: "USES",
            fact: "Temporal Alice uses Temporal Workers for timestamp normalization proof",
            valid_at: "Mon, 01 Jan 2026 00:00:00 GMT",
          },
        },
      },
    );
    expect(addTriplet.res.status).toBe(200);
    expect(addTriplet.data.edge.uuid).toBe(edgeUuid);
    expect(addTriplet.data.edge.valid_at).toBe("2026-01-01T00:00:00.000Z");

    const filtered = await restRequest<{
      facts: Array<{ uuid: string }>;
      count: number;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: {
        query: "timestamp normalization proof",
        valid_at: "2025-12-01T00:00:00.000Z",
        max_facts: 5,
      },
    });
    expect(filtered.res.status).toBe(200);
    expect(filtered.data.facts.map((fact) => fact.uuid)).toContain(edgeUuid);

    const addEpisode = await restRequest(harness, "/v1/episodes", {
      method: "POST",
      token: writeKey,
      body: {
        name: "Timestamp episode",
        episode_body: "Cloudflare timestamp normalization episode",
        reference_time: "Mon, 01 Jan 2026 00:00:00 GMT",
      },
    });
    expect(addEpisode.res.status).toBe(202);
    expect(harness.workflows.addEpisode.calls.at(-1)?.params?.referenceTime).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });
});
