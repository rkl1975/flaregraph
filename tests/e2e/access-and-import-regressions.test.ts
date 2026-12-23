import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtractStructuredParams } from "../../src/ai/extraction";
import type { AppEnv } from "../../src/types/env";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode";
import { createMockEmbeddingProvider } from "../helpers/ai";
import { createTestHarness, restRequest } from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector, makeDeterministicVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const baseEnv = env as unknown as AppEnv;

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

    const leakCheck = await req(h, `/v1/episodes/${secretEpUuid}/entities`, {
      token: writerPub.rawKey,
    });
    expect(leakCheck.res.status).toBe(403);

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
    expect(moveRes.res.status).toBe(403);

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
    expect(linkRes.res.status).toBe(403);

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
      "SELECT summary FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind(tenantId, entityUuid)
      .first<{ summary: string }>();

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
      summaryAfterFailure: rowAfterFailure?.summary,
      retryStatus: retry.res.status,
      retryEmbeddedCount: retry.data.embedded_count,
      retryVectorCount: retry.data.vector_count,
      vectorMatchesUpdated,
    }).toEqual({
      failedStatus: 500,
      summaryAfterFailure: originalSummary,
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
});
