import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtractStructuredParams } from "../../src/ai/extraction";
import type { AppEnv } from "../../src/types/env";
import { runAddEpisodePipeline } from "../../src/workflows/add-episode";
import { createTestHarness, restRequest } from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import { makeBasisVector } from "../helpers/vectors";
import { createRecordingStep } from "../helpers/workflows";

const baseEnv = env as unknown as AppEnv;

function createRegressionHarness() {
  return createTestHarness({
    baseEnv,
    nowMs: DEFAULT_TEST_NOW_MS,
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
});
