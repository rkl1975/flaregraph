import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtractStructuredParams } from "../../src/ai/extraction";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode-pipeline";
import { createMockEmbeddingProvider } from "../helpers/ai";
import { createTestHarness, restRequest } from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector, makeDeterministicVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const baseEnv = env as unknown as TestAppEnv;

function createRegressionHarness(vectorize?: MockVectorize) {
  return createTestHarness({
    baseEnv,
    nowMs: DEFAULT_TEST_NOW_MS,
    vectorize,
    ai: {
      embedding: {
        providerName: "mock",
        embed: (texts: string[]) => texts.map((_, idx) => makeBasisVector(idx)),
      },
      extraction: {
        providerName: "mock",
        extractStructured: <T>(params: ExtractStructuredParams<T>): T => {
          const payload = JSON.parse(params.prompt) as { content?: string };
          return params.schema.parse({
            entities: [
              { name: "ProbeEntity", labels: ["Concept"], summary: payload.content ?? "probe" },
            ],
            facts: [],
          });
        },
        generateText: () => "summary",
      },
      decision: {
        providerName: "mock",
        defaultYesNo: { answer: true, confidence: 0.95, yesProbability: 0.95 },
      },
    },
  });
}

async function req<T = Record<string, unknown>>(
  h: ReturnType<typeof createRegressionHarness>,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ res: Response; data: T }> {
  return restRequest<T>(h.app, h.env, path, { ...options, baseUrl: "https://probe.test" });
}

async function setupTenant(
  h: ReturnType<typeof createRegressionHarness>,
  tenantId = "probe-tenant",
) {
  const boot = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
  await req(h, "/v1/admin/tenants", {
    method: "POST",
    token: boot,
    body: { id: tenantId, name: tenantId },
  });
  const mint = async (scopes: string[], allowedGroupIds: string[] | null) => {
    const r = await req<{ api_key: string; key: { id: string } }>(h, "/v1/admin/keys", {
      method: "POST",
      token: boot,
      body: { tenant_id: tenantId, scopes, allowed_group_ids: allowedGroupIds },
    });
    return { rawKey: r.data.api_key, keyId: r.data.key.id };
  };
  return { tenantId, boot, mint };
}

describe("src/routes + src/services: group isolation, admin import & key-scoping regressions", () => {
  let h: ReturnType<typeof createRegressionHarness>;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    h = createRegressionHarness();
  });

  it("prevents cross-group episode overwrite & entity leakage via POST /v1/episodes + AddEpisodeWorkflow", async () => {
    const { tenantId, mint } = await setupTenant(h);
    const adminAll = await mint(["read", "write", "admin"], null);
    const writerPub = await mint(["read", "write"], ["public"]);

    const secretEpUuid = "11111111-1111-4111-8111-000000000001";
    const secretEntUuid = "11111111-1111-4111-8111-000000000002";

    await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: {
        episodes: [
          {
            uuid: secretEpUuid,
            group_id: "secret",
            name: "Confidential Episode",
            content: "Top secret salary data",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: secretEntUuid,
            group_id: "secret",
            name: "SecretProjectX",
            summary: "Confidential acquisition target",
          },
        ],
        episode_entities: [
          { group_id: "secret", episode_uuid: secretEpUuid, entity_uuid: secretEntUuid },
        ],
      },
    });

    const hijackRes = await req(h, "/v1/episodes", {
      method: "POST",
      token: writerPub.rawKey,
      body: {
        uuid: secretEpUuid,
        group_id: "public",
        name: "Hijacked",
        episode_body: "Overwritten by public",
        reference_time: DEFAULT_TEST_NOW_ISO,
      },
    });

    if (hijackRes.res.status === 202 && h.workflows.addEpisode.calls.length > 0) {
      const job = h.workflows.addEpisode.calls.shift();
      if (!job?.params) {
        throw new Error("Expected queued episode");
      }
      await expect(
        runAddEpisodePipeline(job.params, createRecordingStep().step, h.env, {
          db: h.env.DB,
          vectorize: h.vectorClient,
          ai: h.ai,
          now: () => DEFAULT_TEST_NOW_ISO,
        }),
      ).rejects.toThrow();
    } else {
      expect([403, 409]).toContain(hijackRes.res.status);
    }

    // SEC-014: an unauthorized-group UUID is indistinguishable from a missing one.
    const leakCheck = await req(h, `/v1/episodes/${secretEpUuid}/entities`, {
      token: writerPub.rawKey,
    });
    const missingCheck = await req(
      h,
      "/v1/episodes/11111111-1111-4111-8111-00000000ffff/entities",
      {
        token: writerPub.rawKey,
      },
    );
    expect(leakCheck.res.status).toBe(404);
    expect(missingCheck.res.status).toBe(404);
    expect(JSON.stringify(leakCheck.data)).not.toContain("secret");
    expect((leakCheck.data as { error?: string }).error).toBe(
      (missingCheck.data as { error?: string }).error,
    );

    const dbRow = await baseEnv.DB.prepare(
      "SELECT group_id, content FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, secretEpUuid)
      .first<{ group_id: string; content: string }>();
    expect(dbRow?.group_id).toBe("secret");
    expect(dbRow?.content).toBe("Top secret salary data");
  });

  it("prevents cross-group overwrite & linkage via POST /v1/admin/import with restricted allowed_group_ids", async () => {
    const { tenantId, mint } = await setupTenant(h);
    const adminAll = await mint(["read", "write", "admin"], null);
    const adminPub = await mint(["read", "write", "admin"], ["public"]);

    const secretEntUuid = "22222222-2222-4222-8222-000000000001";
    const pubEpUuid = "22222222-2222-4222-8222-000000000002";

    await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: {
        episodes: [
          {
            uuid: pubEpUuid,
            group_id: "public",
            name: "Public Episode",
            content: "Public text",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: secretEntUuid,
            group_id: "secret",
            name: "SecretEntity",
            summary: "Secret summary",
          },
        ],
      },
    });

    const moveRes = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminPub.rawKey,
      body: {
        entities: [
          {
            uuid: secretEntUuid,
            group_id: "public",
            name: "Hijacked",
            summary: "Moved",
          },
        ],
      },
    });
    // Unreadable existing group looks missing in lookup; upsert fails with generic group conflict.
    expect(moveRes.res.status).toBe(409);
    expect(moveRes.data.error).toBe("group_conflict");

    const linkRes = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminPub.rawKey,
      body: {
        episode_entities: [
          {
            group_id: "public",
            episode_uuid: pubEpUuid,
            entity_uuid: secretEntUuid,
          },
        ],
      },
    });
    // Unreadable entity reference looks missing, matching nonexistent-reference response.
    expect(linkRes.res.status).toBe(400);
    expect(linkRes.data.error).toBe("invalid_reference");

    const entRow = await baseEnv.DB.prepare(
      "SELECT group_id FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, secretEntUuid)
      .first<{ group_id: string }>();
    expect(entRow?.group_id).toBe("secret");
  });

  it("prevents group-restricted admin key from minting unrestricted or out-of-scope keys", async () => {
    const { mint } = await setupTenant(h);
    const adminPub = await mint(["read", "write", "admin"], ["public"]);
    const adminDeny = await mint(["read", "write", "admin"], []);

    const escalateNull = await req(h, "/v1/admin/keys", {
      method: "POST",
      token: adminPub.rawKey,
      body: { scopes: ["read", "write", "admin"], allowed_group_ids: null },
    });
    expect(escalateNull.res.status).toBe(403);

    const escalateOtherGroup = await req(h, "/v1/admin/keys", {
      method: "POST",
      token: adminPub.rawKey,
      body: { scopes: ["read"], allowed_group_ids: ["secret"] },
    });
    expect(escalateOtherGroup.res.status).toBe(403);

    const escalateDenyAll = await req(h, "/v1/admin/keys", {
      method: "POST",
      token: adminDeny.rawKey,
      body: { scopes: ["read"], allowed_group_ids: ["public"] },
    });
    expect(escalateDenyAll.res.status).toBe(403);
  });

  it("does not commit admin import changes when Vectorize upsert fails, allowing a retry to re-embed", async () => {
    const vectorize = new MockVectorize({
      indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
    });
    const originalUpsert = vectorize.upsert.bind(vectorize);
    let failVectorUpserts = false;
    vectorize.upsert = async (vectors) => {
      if (failVectorUpserts) {
        throw new Error("injected vectorize failure");
      }
      return originalUpsert(vectors);
    };
    h = createRegressionHarness(vectorize);
    h.setAiOverrides({ embedding: createMockEmbeddingProvider() });

    const { tenantId, mint } = await setupTenant(h);
    const adminKey = await mint(["read", "write", "admin"], null);
    const entityUuid = "33333333-3333-4333-8333-000000000001";
    const entityName = "VectorPersistenceEntity";
    const originalSummary = "original import summary";
    const updatedSummary = "updated import summary";
    const importEntity = (summary: string) => ({
      entities: [
        {
          uuid: entityUuid,
          group_id: "main",
          name: entityName,
          summary,
        },
      ],
    });

    const initial = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: importEntity(originalSummary),
    });
    expect(initial.res.status).toBe(200);

    failVectorUpserts = true;
    const failedUpdate = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: importEntity(updatedSummary),
    });
    const rowAfterFailure = await baseEnv.DB.prepare(
      "SELECT summary, text_sha256 FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, entityUuid)
      .first<{ summary: string; text_sha256: string }>();

    failVectorUpserts = false;
    const retry = await req<{ embedded_count: number; vector_count: number }>(
      h,
      "/v1/admin/import",
      {
        method: "POST",
        token: adminKey.rawKey,
        body: importEntity(updatedSummary),
      },
    );

    const updatedVector = makeDeterministicVector(`${entityName}\n${updatedSummary}`);
    const matches = await vectorize.query(updatedVector, {
      topK: 5,
      filter: { tenant_id: tenantId, kind: "entity" },
      returnMetadata: "all",
      returnValues: true,
    });
    const match = matches.matches.find((item) => item.metadata?.uuid === entityUuid);
    const actualValues = match?.values === undefined ? undefined : Array.from(match.values);
    const vectorMatchesUpdated =
      actualValues !== undefined &&
      actualValues.length === updatedVector.length &&
      actualValues.every((value, index) => value === updatedVector[index]);

    expect({
      failedStatus: failedUpdate.res.status,
      textShaAfterFailure: rowAfterFailure?.text_sha256,
      retryStatus: retry.res.status,
      retryEmbeddedCount: retry.data.embedded_count,
      retryVectorCount: retry.data.vector_count,
      vectorMatchesUpdated,
    }).toEqual({
      failedStatus: 500,
      textShaAfterFailure: "",
      retryStatus: 200,
      retryEmbeddedCount: 1,
      retryVectorCount: 1,
      vectorMatchesUpdated: true,
    });
  });

  it("returns 400 (not 500) on POST /v1/admin/import when FK references do not exist", async () => {
    const { mint } = await setupTenant(h);
    const adminKey = await mint(["read", "write", "admin"], null);

    const badFk = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: {
        edges: [
          {
            uuid: "edge-missing-fk",
            group_id: "main",
            source_node_uuid: "does-not-exist-1",
            target_node_uuid: "does-not-exist-2",
            name: "LINKS",
            fact: "Broken FK edge",
          },
        ],
      },
    });
    expect(badFk.res.status).toBe(400);
  });

  it("skips re-embedding unchanged import records and embeds only changed entities and edges", async () => {
    const embedding = createMockEmbeddingProvider();
    const importHarness = createTestHarness({
      baseEnv,
      nowMs: DEFAULT_TEST_NOW_MS,
      ai: { embedding },
    });
    const { tenantId, mint } = await setupTenant(importHarness, "import-reembed-tenant");
    const adminKey = await mint(["read", "write", "admin"], null);

    const baseImport = {
      episodes: [
        {
          uuid: "33333333-3333-4333-8333-000000000001",
          group_id: "imported",
          name: "Imported migration episode",
          content: "Imported migration history",
          reference_time: DEFAULT_TEST_NOW_ISO,
        },
      ],
      entities: [
        {
          uuid: "33333333-3333-4333-8333-000000000002",
          group_id: "imported",
          name: "Neo4j Legacy",
          labels: ["Database"],
          summary: "Source graph store",
        },
        {
          uuid: "33333333-3333-4333-8333-000000000003",
          group_id: "imported",
          name: "FlareGraph",
          labels: ["System"],
          summary: "Target Cloudflare Workers graph",
        },
      ],
      episode_entities: [
        {
          group_id: "imported",
          episode_uuid: "33333333-3333-4333-8333-000000000001",
          entity_uuid: "33333333-3333-4333-8333-000000000002",
        },
        {
          group_id: "imported",
          episode_uuid: "33333333-3333-4333-8333-000000000001",
          entity_uuid: "33333333-3333-4333-8333-000000000003",
        },
      ],
      edges: [
        {
          uuid: "33333333-3333-4333-8333-000000000004",
          group_id: "imported",
          source_node_uuid: "33333333-3333-4333-8333-000000000002",
          target_node_uuid: "33333333-3333-4333-8333-000000000003",
          name: "MIGRATED_TO",
          fact: "Neo4j Legacy migrated to FlareGraph",
          episodes: ["33333333-3333-4333-8333-000000000001"],
          valid_at: DEFAULT_TEST_NOW_ISO,
        },
      ],
    };

    const first = await req<{ embedded_count: number; vector_count: number }>(
      importHarness,
      "/v1/admin/import",
      {
        method: "POST",
        token: adminKey.rawKey,
        body: baseImport,
      },
    );
    expect(first.res.status).toBe(200);
    expect(first.data.embedded_count).toBe(3);
    expect(first.data.vector_count).toBe(3);
    expect(embedding.calls).toHaveLength(1);
    expect(embedding.calls[0]).toHaveLength(3);
    expect((await importHarness.vectorize.describe()).vectorsCount).toBe(3);

    const identical = await req<{ embedded_count: number; vector_count: number }>(
      importHarness,
      "/v1/admin/import",
      {
        method: "POST",
        token: adminKey.rawKey,
        body: baseImport,
      },
    );
    expect(identical.res.status).toBe(200);
    expect(identical.data.embedded_count).toBe(0);
    expect(identical.data.vector_count).toBe(0);
    expect(embedding.calls).toHaveLength(1);
    expect((await importHarness.vectorize.describe()).vectorsCount).toBe(3);

    const changed = await req<{ embedded_count: number; vector_count: number }>(
      importHarness,
      "/v1/admin/import",
      {
        method: "POST",
        token: adminKey.rawKey,
        body: {
          ...baseImport,
          entities: [
            {
              uuid: "33333333-3333-4333-8333-000000000002",
              group_id: "imported",
              name: "Neo4j Legacy",
              labels: ["Database"],
              summary: "Changed source graph store",
            },
            {
              uuid: "33333333-3333-4333-8333-000000000003",
              group_id: "imported",
              name: "FlareGraph",
              labels: ["System"],
              summary: "Target Cloudflare Workers graph",
            },
          ],
          edges: [
            {
              uuid: "33333333-3333-4333-8333-000000000004",
              group_id: "imported",
              source_node_uuid: "33333333-3333-4333-8333-000000000002",
              target_node_uuid: "33333333-3333-4333-8333-000000000003",
              name: "MIGRATED_TO",
              fact: "Neo4j Legacy fully migrated to FlareGraph",
              episodes: ["33333333-3333-4333-8333-000000000001"],
              valid_at: DEFAULT_TEST_NOW_ISO,
            },
          ],
        },
      },
    );
    expect(changed.res.status).toBe(200);
    expect(changed.data.embedded_count).toBe(2);
    expect(changed.data.vector_count).toBe(2);
    expect(embedding.calls).toHaveLength(2);
    expect(embedding.calls[1]).toEqual([
      "Neo4j Legacy\nChanged source graph store",
      "MIGRATED_TO\nNeo4j Legacy fully migrated to FlareGraph",
    ]);
    expect((await importHarness.vectorize.describe()).vectorsCount).toBe(3);

    const changedEntity = await baseEnv.DB.prepare(
      "SELECT summary FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, "33333333-3333-4333-8333-000000000002")
      .first<{ summary: string }>();
    const changedEdge = await baseEnv.DB.prepare(
      "SELECT fact FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, "33333333-3333-4333-8333-000000000004")
      .first<{ fact: string }>();
    expect(changedEntity?.summary).toBe("Changed source graph store");
    expect(changedEdge?.fact).toBe("Neo4j Legacy fully migrated to FlareGraph");
  });

  it("does not select whitespace-only episode_body over non-empty content in AddMemory", async () => {
    const { mint } = await setupTenant(h);
    const writeKey = await mint(["read", "write"], null);

    const wsRes = await req<{ episode_uuid: string }>(h, "/v1/episodes", {
      method: "POST",
      token: writeKey.rawKey,
      body: {
        name: "WS Test",
        episode_body: "   ",
        content: "Actual content",
      },
    });
    if (wsRes.res.status === 202) {
      expect(h.workflows.addEpisode.calls[0]?.params?.content).toBe("Actual content");
    } else {
      expect(wsRes.res.status).toBe(400);
    }
  });

  it("rejects oversized allowed_group_ids arrays at key creation instead of crashing D1 queries with 500", async () => {
    const { boot } = await setupTenant(h);
    const manyGroups = Array.from({ length: 120 }, (_, i) => `grp-${i}`);
    const manyKeyRes = await req<{ api_key?: string }>(h, "/v1/admin/keys", {
      method: "POST",
      token: boot,
      body: { tenant_id: "probe-tenant", scopes: ["read", "write"], allowed_group_ids: manyGroups },
    });

    if (manyKeyRes.res.status === 201 && manyKeyRes.data.api_key) {
      const listRes = await req(h, "/v1/episodes", { token: manyKeyRes.data.api_key });
      expect(listRes.res.status).toBe(200);
    } else {
      expect(manyKeyRes.res.status).toBe(400);
    }
  });

  it("keeps semantic search isolated when entity UUID spellings differ only by UUID formatting", async () => {
    h.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "uniform-768",
        embed: async (texts: string[]) => texts.map(() => makeBasisVector(0)),
      },
    });

    const { mint } = await setupTenant(h);
    const writerSecret = await mint(["read", "write"], ["secret"]);
    const writerPublic = await mint(["read", "write"], ["public"]);

    const secretUuid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const publicAliasUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

    const tripletBody = (
      groupId: string,
      sourceUuid: string,
      sourceName: string,
      suffix: string,
    ) => ({
      group_id: groupId,
      source_entity: {
        uuid: sourceUuid,
        name: sourceName,
        summary: `${sourceName} summary`,
      },
      target_entity: {
        uuid: `target-${suffix}`,
        name: `Target ${suffix}`,
        summary: `Target ${suffix} summary`,
      },
      edge: {
        uuid: `edge-${suffix}`,
        name: "LINKS",
        fact: `${sourceName} links Target ${suffix}`,
      },
    });

    const secretWrite = await req(h, "/v1/triplets", {
      method: "POST",
      token: writerSecret.rawKey,
      body: tripletBody("secret", secretUuid, "SecretCollisionEntity", "secret"),
    });
    expect(secretWrite.res.status).toBe(200);

    const publicWrite = await req(h, "/v1/triplets", {
      method: "POST",
      token: writerPublic.rawKey,
      body: tripletBody("public", publicAliasUuid, "PublicCollisionEntity", "public"),
    });
    expect(publicWrite.res.status).toBe(200);

    const search = await req<{ nodes: Array<{ uuid: string }> }>(h, "/v1/search/nodes", {
      method: "POST",
      token: writerSecret.rawKey,
      body: {
        query: "zxqvbnm",
        group_ids: ["secret"],
        max_nodes: 10,
      },
    });

    expect(search.res.status).toBe(200);
    expect(search.data.nodes.map((node) => node.uuid)).toContain(secretUuid);
  });

  it("aborts concurrent cross-group import races with 409 before touching Vectorize, rejects same-group duplicate UUIDs, and recomputes hashes server-side", async () => {
    const vectorize = new MockVectorize({
      indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
    });
    const raceUuid = "44444444-4444-4444-8444-000000000001";
    const raceEpUuid = "44444444-4444-4444-8444-000000000002";
    const g1Vector = makeBasisVector(7);
    let activeTenantId = "";
    let injectedRace = false;

    const raceHarness = createRegressionHarness(vectorize);
    raceHarness.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "race-768",
        embed: async (texts: string[]) => {
          if (!injectedRace && texts.some((t) => t.startsWith("RaceWinner"))) {
            injectedRace = true;
            await baseEnv.DB.prepare(
              `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
               VALUES (?, ?, 'g1', 'ExistingG1', 'existingg1', '["Entity"]', 'G1 summary', 'sha-g1', ?, ?)`,
            )
              .bind(activeTenantId, raceUuid, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO)
              .run();
            await raceHarness.vectorClient.upsertRecords(activeTenantId, "g1", [
              { kind: "e", uuid: raceUuid, values: g1Vector },
            ]);
          }
          return texts.map((_, idx) => makeBasisVector((idx + 12) % 64));
        },
      },
    });

    const { tenantId, mint } = await setupTenant(raceHarness, "import-race-tenant");
    activeTenantId = tenantId;
    const adminKey = await mint(["read", "write", "admin"], null);

    const raceRes = await req<{ error: string }>(raceHarness, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: {
        episodes: [
          {
            uuid: raceEpUuid,
            group_id: "g2",
            name: "G2 Ep",
            content: "G2 content",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: raceUuid,
            group_id: "g2",
            name: "RaceWinner",
            summary: "Should fail",
          },
        ],
        episode_entities: [{ group_id: "g2", episode_uuid: raceEpUuid, entity_uuid: raceUuid }],
      },
    });
    expect(raceRes.res.status).toBe(409);
    expect(raceRes.data.error).toBe("group_conflict");

    // Verify g1 D1 row, g1 vector, and absence of g2 episode/link rows
    const g1Row = await baseEnv.DB.prepare(
      "SELECT group_id, name FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, raceUuid)
      .first<{ group_id: string; name: string }>();
    expect(g1Row).toEqual({ group_id: "g1", name: "ExistingG1" });

    const g2Ep = await baseEnv.DB.prepare(
      "SELECT uuid FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, raceEpUuid)
      .first();
    expect(g2Ep).toBeNull();

    const g1Matches = await vectorize.query(g1Vector, {
      topK: 5,
      filter: { tenant_id: tenantId, kind: "entity", group_id: "g1" },
      returnMetadata: "all",
    });
    expect(g1Matches.matches.map((m) => m.metadata?.uuid)).toEqual([raceUuid]);

    // Same-group duplicate UUID in one batch returns 400 invalid_input
    const dupRes = await req<{ error: string }>(raceHarness, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: {
        entities: [
          { uuid: "dup-ent", group_id: "g1", name: "First", summary: "A" },
          { uuid: "dup-ent", group_id: "g1", name: "Second", summary: "B" },
        ],
      },
    });
    expect(dupRes.res.status).toBe(400);
    expect(dupRes.data.error).toBe("invalid_input");

    // Stale caller-supplied text_sha256 / content_sha256 are ignored in favor of server-computed hashes
    const hashEntUuid = "44444444-4444-4444-8444-000000000099";
    const hashEpUuid = "44444444-4444-4444-8444-000000000098";
    const firstHashRes = await req<{ embedded_count: number }>(raceHarness, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: {
        episodes: [
          {
            uuid: hashEpUuid,
            group_id: "g1",
            name: "Ep",
            content: "Original body",
            content_sha256: "stale-caller-ep-hash",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          {
            uuid: hashEntUuid,
            group_id: "g1",
            name: "HashNode",
            summary: "Original summary",
            text_sha256: "stale-caller-ent-hash",
          },
        ],
      },
    });
    expect(firstHashRes.res.status).toBe(200);
    expect(firstHashRes.data.embedded_count).toBe(1);

    const epStored = await baseEnv.DB.prepare(
      "SELECT content_sha256 FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, hashEpUuid)
      .first<{ content_sha256: string }>();
    expect(epStored?.content_sha256).not.toBe("stale-caller-ep-hash");

    const secondHashRes = await req<{ embedded_count: number }>(raceHarness, "/v1/admin/import", {
      method: "POST",
      token: adminKey.rawKey,
      body: {
        entities: [
          {
            uuid: hashEntUuid,
            group_id: "g1",
            name: "HashNode",
            summary: "Updated summary",
            text_sha256: "stale-caller-ent-hash",
          },
        ],
      },
    });
    expect(secondHashRes.res.status).toBe(200);
    expect(secondHashRes.data.embedded_count).toBe(1);
  });

  it("returns identical responses for missing and unauthorized-group UUIDs across lookups (SEC-014)", async () => {
    const { mint } = await setupTenant(h);
    const adminAll = await mint(["read", "write", "admin"], null);
    const pubKey = await mint(["read", "write"], ["public"]);
    const secretEp = "44444444-4444-4444-8444-000000000001";
    const secretEntA = "44444444-4444-4444-8444-000000000002";
    const secretEntB = "44444444-4444-4444-8444-000000000003";
    const secretEdge = "44444444-4444-4444-8444-000000000004";
    const missing = "44444444-4444-4444-8444-00000000ffff";

    const seed = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: {
        episodes: [
          {
            uuid: secretEp,
            group_id: "secret",
            name: "Secret",
            content: "Secret body",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          { uuid: secretEntA, group_id: "secret", name: "SecretA" },
          { uuid: secretEntB, group_id: "secret", name: "SecretB" },
        ],
        edges: [
          {
            uuid: secretEdge,
            group_id: "secret",
            source_node_uuid: secretEntA,
            target_node_uuid: secretEntB,
            name: "LINKS",
            fact: "SecretA links SecretB",
            episodes: [secretEp],
          },
        ],
      },
    });
    expect(seed.res.status).toBe(200);

    const compare = async (
      hitPath: string,
      missPath: string,
      options: { method?: string; body?: unknown } = {},
    ) => {
      const hit = await req(h, hitPath, { ...options, token: pubKey.rawKey });
      const miss = await req(h, missPath, { ...options, token: pubKey.rawKey });
      expect(hit.res.status, hitPath).toBe(miss.res.status);
      expect(hit.data.error, hitPath).toBe(miss.data.error);
      expect(JSON.stringify(hit.data)).not.toMatch(/secret/i);
      return hit;
    };

    expect(
      (await compare(`/v1/episodes/${secretEp}/entities`, `/v1/episodes/${missing}/entities`)).res
        .status,
    ).toBe(404);
    expect((await compare(`/v1/edges/${secretEdge}`, `/v1/edges/${missing}`)).res.status).toBe(404);
    expect(
      (
        await compare(`/v1/edges/${secretEdge}`, `/v1/edges/${missing}`, {
          method: "DELETE",
          body: { dry_run: true },
        })
      ).res.status,
    ).toBe(404);
    expect(
      (
        await compare(`/v1/episodes/${secretEp}`, `/v1/episodes/${missing}`, {
          method: "DELETE",
          body: { dry_run: true },
        })
      ).res.status,
    ).toBe(404);

    const addHit = await req<{ status?: string }>(h, "/v1/episodes", {
      method: "POST",
      token: pubKey.rawKey,
      body: { uuid: secretEp, group_id: "public", name: "Probe", content: "Probe body" },
    });
    const addMiss = await req<{ status?: string }>(h, "/v1/episodes", {
      method: "POST",
      token: pubKey.rawKey,
      body: { uuid: missing, group_id: "public", name: "Probe", content: "Probe body" },
    });
    expect(addHit.res.status).toBe(202);
    expect(addMiss.res.status).toBe(202);

    for (const path of ["/v1/search/facts", "/v1/search/nodes"]) {
      const searchHit = await req(h, path, {
        method: "POST",
        token: pubKey.rawKey,
        body: { query: "SecretA", center_node_uuid: secretEntA },
      });
      const searchMiss = await req(h, path, {
        method: "POST",
        token: pubKey.rawKey,
        body: { query: "SecretA", center_node_uuid: missing },
      });
      expect(searchHit.res.status, path).toBe(200);
      expect(searchHit.data).toEqual(searchMiss.data);
    }

    const row = await baseEnv.DB.prepare(
      "SELECT group_id, content FROM episodes WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("probe-tenant", secretEp)
      .first<{ group_id: string; content: string }>();
    expect(row).toEqual({ group_id: "secret", content: "Secret body" });
  });

  it("filters stale cross-group episode_entities links in GET /v1/episodes/:uuid/entities (SEC-021)", async () => {
    const { tenantId, mint } = await setupTenant(h);
    const adminAll = await mint(["read", "write", "admin"], null);
    const pubEp = "55555555-5555-4555-8555-000000000001";
    const pubEnt = "55555555-5555-4555-8555-000000000002";
    const secretEnt = "55555555-5555-4555-8555-000000000003";
    const seed = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: {
        episodes: [
          {
            uuid: pubEp,
            group_id: "public",
            name: "Public",
            content: "Public body",
            reference_time: DEFAULT_TEST_NOW_ISO,
          },
        ],
        entities: [
          { uuid: pubEnt, group_id: "public", name: "PublicEntity" },
          { uuid: secretEnt, group_id: "secret", name: "SecretEntity" },
        ],
        episode_entities: [{ group_id: "public", episode_uuid: pubEp, entity_uuid: pubEnt }],
      },
    });
    expect(seed.res.status).toBe(200);

    // Out-of-band stale rows: one labelled with the episode group, one with the entity group.
    await baseEnv.DB.prepare(
      "INSERT INTO episode_entities (tenant_id, group_id, episode_uuid, entity_uuid, created_at) VALUES (?, 'public', ?, ?, ?)",
    )
      .bind(tenantId, pubEp, secretEnt, DEFAULT_TEST_NOW_ISO)
      .run();

    const res = await req<{ entities: Array<{ uuid: string }>; count: number }>(
      h,
      `/v1/episodes/${pubEp}/entities`,
      { token: adminAll.rawKey },
    );
    expect(res.res.status).toBe(200);
    expect(res.data.entities.map((e) => e.uuid)).toEqual([pubEnt]);
    expect(res.data.count).toBe(1);
  });

  it("validates admin import edge episode references, field bounds, and strict group registry (SEC-007)", async () => {
    const { mint } = await setupTenant(h);
    const adminAll = await mint(["read", "write", "admin"], null);
    const adminPub = await mint(["read", "write", "admin"], ["public"]);
    const pubEp = "66666666-6666-4666-8666-000000000001";
    const secretEp = "66666666-6666-4666-8666-000000000002";
    const entA = "66666666-6666-4666-8666-000000000003";
    const entB = "66666666-6666-4666-8666-000000000004";
    const missingEp = "66666666-6666-4666-8666-00000000ffff";
    const episode = (uuid: string, groupId: string) => ({
      uuid,
      group_id: groupId,
      name: `Episode ${groupId}`,
      content: `Body ${groupId}`,
      reference_time: DEFAULT_TEST_NOW_ISO,
    });

    const seed = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: {
        episodes: [episode(pubEp, "public"), episode(secretEp, "secret")],
        entities: [
          { uuid: entA, group_id: "public", name: "EntityA" },
          { uuid: entB, group_id: "public", name: "EntityB" },
        ],
      },
    });
    expect(seed.res.status).toBe(200);

    const importEdge = (token: string, episodes: string[]) =>
      req(h, "/v1/admin/import", {
        method: "POST",
        token,
        body: {
          edges: [
            {
              uuid: "66666666-6666-4666-8666-0000000000e1",
              group_id: "public",
              source_node_uuid: entA,
              target_node_uuid: entB,
              name: "LINKS",
              fact: "EntityA links EntityB",
              episodes,
            },
          ],
        },
      });

    for (const token of [adminAll.rawKey, adminPub.rawKey]) {
      const missingRes = await importEdge(token, [pubEp, missingEp]);
      const crossGroupRes = await importEdge(token, [pubEp, secretEp]);
      expect(missingRes.res.status).toBe(400);
      expect(missingRes.data.error).toBe("invalid_reference");
      expect(crossGroupRes.res.status).toBe(missingRes.res.status);
      expect(crossGroupRes.data).toEqual(missingRes.data);
    }
    expect((await importEdge(adminPub.rawKey, [pubEp])).res.status).toBe(200);

    const tooManyRefs = await importEdge(
      adminAll.rawKey,
      Array.from({ length: 201 }, (_, i) => `ref-${i}`),
    );
    expect(tooManyRefs.res.status).toBe(400);

    for (const override of [
      { source: "html" },
      { content: "c".repeat(32_769) },
      { name: "n".repeat(513) },
      { saga_previous_episode_uuid: "p".repeat(129) },
    ]) {
      const bad = await req(h, "/v1/admin/import", {
        method: "POST",
        token: adminAll.rawKey,
        body: {
          episodes: [{ ...episode("66666666-6666-4666-8666-0000000000b1", "public"), ...override }],
        },
      });
      expect(bad.res.status, JSON.stringify(override).slice(0, 60)).toBe(400);
      expect(bad.data.error).toBe("validation_error");
    }

    const register = await req(h, "/v1/groups", {
      method: "POST",
      token: adminAll.rawKey,
      body: { group_id: "public" },
    });
    expect(register.res.status).toBeLessThan(300);

    const unregistered = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: { episodes: [episode("66666666-6666-4666-8666-0000000000c1", "unregistered")] },
    });
    expect(unregistered.res.status).toBe(400);
    expect(unregistered.data.error).toBe("unknown_group");

    const registered = await req(h, "/v1/admin/import", {
      method: "POST",
      token: adminAll.rawKey,
      body: { episodes: [episode("66666666-6666-4666-8666-0000000000c2", "public")] },
    });
    expect(registered.res.status).toBe(200);
  });

  it("rejects over-limit saga_name on POST /v1/sagas/:name/summarize (SEC-012)", async () => {
    const { mint } = await setupTenant(h);
    const writer = await mint(["read", "write"], null);
    const res = await req(h, `/v1/sagas/${"s".repeat(513)}/summarize`, {
      method: "POST",
      token: writer.rawKey,
      body: {},
    });
    expect(res.res.status).toBe(400);
    expect(JSON.stringify(res.data)).not.toContain("s".repeat(513));
  });
});
