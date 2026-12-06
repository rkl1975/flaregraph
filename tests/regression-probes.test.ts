import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DecisionProvider } from "../src/ai/decisions";
import { type EmbeddingProvider, EXPECTED_EMBEDDING_DIMENSIONS } from "../src/ai/embeddings";
import type { ExtractionProvider, ExtractStructuredParams } from "../src/ai/extraction";
import { type AIProviderBundle, createMockAIProviders } from "../src/ai/provider";
import { createApp } from "../src/index";
import type { HonoAppEnv } from "../src/middleware/auth";
import type { AppEnv } from "../src/types/env";
import { TenantVectorizeClient } from "../src/vector/client";
import {
  type AddEpisodeParams,
  runAddEpisodePipeline,
  type WorkflowStepLike,
} from "../src/workflows/add-episode";
import { MockVectorize } from "./helpers/mock-vectorize";

const baseEnv = env as unknown as AppEnv;
const BASE_NOW_MS = 1_796_600_000_000;
const BASE_NOW_ISO = new Date(BASE_NOW_MS).toISOString();

function createRegressionHarness() {
  const vectorize = new MockVectorize({
    indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
  });
  const vectorClient = new TenantVectorizeClient(vectorize);
  const queuedEpisodes: Array<{ id: string; params: AddEpisodeParams }> = [];
  let seq = 0;

  const embedding: EmbeddingProvider = {
    providerName: "mock",
    model: "mock-768",
    async embed(texts: string[]) {
      return texts.map((_, idx) => {
        const vec = new Array<number>(EXPECTED_EMBEDDING_DIMENSIONS).fill(0);
        vec[idx % EXPECTED_EMBEDDING_DIMENSIONS] = 1;
        return vec;
      });
    },
  };

  const extraction: ExtractionProvider = {
    providerName: "mock",
    model: "mock-extraction",
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      const payload = JSON.parse(params.prompt) as { content?: string };
      return params.schema.parse({
        entities: [
          { name: "ProbeEntity", labels: ["Concept"], summary: payload.content ?? "probe" },
        ],
        facts: [],
      });
    },
    async generateText() {
      return "summary";
    },
  };

  const decision: DecisionProvider = {
    providerName: "mock",
    model: "mock-decision",
    async decideYesNo() {
      return { answer: true, confidence: 0.95, yesProbability: 0.95 };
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

  const ai: AIProviderBundle = createMockAIProviders({ embedding, extraction, decision });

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
      async create(options?: { id?: string }) {
        seq += 1;
        return { id: options?.id ?? `wf-comm-${seq}` } as WorkflowInstance;
      },
      async get(id: string) {
        return { id } as WorkflowInstance;
      },
    } as unknown as Workflow,
  };

  const app: Hono<HonoAppEnv> = createApp({
    authOptions: { nowMs: () => BASE_NOW_MS },
    depsFactory: (runtimeEnv) => ({
      db: runtimeEnv.DB,
      vectorize: vectorClient,
      ai,
      nowMs: () => BASE_NOW_MS,
    }),
  });

  return { app, env: testEnv, vectorize, vectorClient, ai, queuedEpisodes };
}

function createStepRunner(): WorkflowStepLike {
  return {
    async do<T extends Rpc.Serializable<T>>(_name: string, callback: () => Promise<T>): Promise<T> {
      return callback();
    },
  };
}

async function resetDb() {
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
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await h.app.fetch(
    new Request(`https://probe.test${path}`, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    h.env,
  );
  const data = (await res.json()) as T;
  return { res, data };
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

describe("Gate 2 Regression Probes", () => {
  let h: ReturnType<typeof createRegressionHarness>;

  beforeAll(async () => {
    await applyD1Migrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await resetDb();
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
            reference_time: BASE_NOW_ISO,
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
        reference_time: BASE_NOW_ISO,
      },
    });

    if (hijackRes.res.status === 202 && h.queuedEpisodes.length > 0) {
      const job = h.queuedEpisodes.shift();
      if (!job) {
        throw new Error("Expected queued episode");
      }
      await expect(
        runAddEpisodePipeline(job.params, createStepRunner(), h.env, {
          db: h.env.DB,
          vectorize: h.vectorClient,
          ai: h.ai,
          now: () => BASE_NOW_ISO,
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
            reference_time: BASE_NOW_ISO,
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
      expect(h.queuedEpisodes[0]?.params.content).toBe("Actual content");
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
