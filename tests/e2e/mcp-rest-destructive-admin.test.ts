import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import { toVectorId } from "../../src/vector/client";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { createTestHarness, type TestHarness } from "../helpers/app";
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

describe("src/mcp + src/routes: End-to-End Miniflare Worker MCP & REST Parity (Destructive & Admin)", () => {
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

  it("8: /v1/status and MCP get_status return identical tenant D1 counts, omitting global vector_count for read and tenant admin keys and returning it only for bootstrap", async () => {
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
    expect("vector_count" in restAdminStatus.data).toBe(false);
    expect("vector_count" in mcpAdminStatus.data).toBe(false);
    expect(restAdminStatus.data.vector_capacity_warning).toBe(false);

    const bootstrapToken = harness.env.BOOTSTRAP_ADMIN_TOKEN;
    if (!bootstrapToken) {
      throw new Error("Expected BOOTSTRAP_ADMIN_TOKEN in test harness");
    }
    const restBootstrapStatus = await restRequest<typeof restReadStatus.data>(
      harness,
      `/v1/status?tenant_id=${encodeURIComponent(tenantId)}`,
      { token: bootstrapToken },
    );
    const mcpBootstrapStatus = await callMcpTool<typeof restReadStatus.data>(
      harness,
      bootstrapToken,
      "get_status",
      { tenant_id: tenantId },
    );
    expect(restBootstrapStatus.res.status).toBe(200);
    expect(mcpBootstrapStatus.raw.isError).toBeUndefined();
    expect(mcpBootstrapStatus.data).toEqual(restBootstrapStatus.data);
    expect(restBootstrapStatus.data.vector_count).toBe(3);
    expect(restBootstrapStatus.data.vector_capacity_warning).toBe(false);
  });

  it("9: enforces edge.uuid immutability identically across REST POST /v1/triplets and MCP add_triplet", async () => {
    const { readKey, writeKey } = await bootstrapTenantAndKeys(harness, "tenant-edge-immut");
    const edgeUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";
    const baseTriplet = {
      group_id: "main",
      source_entity: { uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", name: "Alice" },
      target_entity: { uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", name: "FlareGraph" },
      edge: {
        uuid: edgeUuid,
        name: "MAINTAINS",
        fact: "Alice maintains FlareGraph",
        valid_at: "2026-01-01T00:00:00.000Z",
      },
    };

    const created = await restRequest(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: baseTriplet,
    });
    expect(created.res.status).toBe(200);

    // Exact-idempotent replay succeeds on both REST and MCP
    const restReplay = await restRequest<{ edge: { created: boolean; embedded: boolean } }>(
      harness,
      "/v1/triplets",
      { method: "POST", token: writeKey, body: baseTriplet },
    );
    expect(restReplay.res.status).toBe(200);
    expect(restReplay.data.edge.created).toBe(false);
    expect(restReplay.data.edge.embedded).toBe(false);

    const mcpReplay = await callMcpTool<{ edge: { created: boolean; embedded: boolean } }>(
      harness,
      writeKey,
      "add_triplet",
      baseTriplet,
    );
    expect(mcpReplay.raw.isError).toBeUndefined();
    expect(mcpReplay.data.edge.created).toBe(false);
    expect(mcpReplay.data.edge.embedded).toBe(false);

    // Overwriting fact via REST returns 409 edge_conflict
    const restOverwrite = await restRequest<{ error: string }>(harness, "/v1/triplets", {
      method: "POST",
      token: writeKey,
      body: {
        ...baseTriplet,
        edge: { ...baseTriplet.edge, fact: "Replacement fact" },
      },
    });
    expect(restOverwrite.res.status).toBe(409);
    expect(restOverwrite.data.error).toBe("edge_conflict");

    // Silent invalidation via MCP returns isError: true with 409 edge_conflict
    const mcpInvalidate = await callMcpTool<{ error: string; status: number }>(
      harness,
      writeKey,
      "add_triplet",
      {
        ...baseTriplet,
        edge: { ...baseTriplet.edge, invalid_at: "2026-06-01T00:00:00.000Z" },
      },
    );
    expect(mcpInvalidate.raw.isError).toBe(true);
    expect(mcpInvalidate.data.status).toBe(409);
    expect(mcpInvalidate.data.error).toBe("edge_conflict");

    // Original edge remains active in search_memory_facts
    const search = await callMcpTool<{ facts: Array<{ uuid: string; fact: string }> }>(
      harness,
      readKey,
      "search_memory_facts",
      { query: "maintains FlareGraph", only_active: true },
    );
    expect(search.raw.isError).toBeUndefined();
    expect(search.data.facts.map((fact) => fact.uuid)).toContain(edgeUuid);
  });
});
