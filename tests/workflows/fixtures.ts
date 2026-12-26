import { env as workerEnv } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, vi } from "vitest";
import type { DecisionProvider } from "../../src/ai/decisions";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import type { ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import type { EpisodeExtraction } from "../../src/graph/extraction-schema";
import { computeEntityTextSha256, normalizeEntityName } from "../../src/graph/text";
import { sha256Hex } from "../../src/lib/crypto";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createTestAIProviders } from "../helpers/ai";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";

export const WORKFLOW_TEST_NOW_ISO = "2026-12-06T10:00:00.000Z";

export interface GraphSuiteContext {
  env: TestAppEnv;
  mockIndex: MockVectorize;
  vectorize: TenantVectorizeClient;
}

/**
 * Registers `beforeAll` (D1 migrations) and `beforeEach` (fresh `MockVectorize`,
 * reset tables, and seeded `tenant-a` / `tenant-b`) for graph and workflow suites.
 */
export function setupGraphSuite(onEach?: (ctx: GraphSuiteContext) => void): GraphSuiteContext {
  const testEnv = workerEnv as unknown as TestAppEnv;
  const mockIndex = new MockVectorize({ indexedMetadataKeys: ["tenant_id", "group_id", "kind"] });
  const ctx: GraphSuiteContext = {
    env: testEnv,
    mockIndex,
    vectorize: new TenantVectorizeClient(mockIndex),
  };

  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    ctx.mockIndex = new MockVectorize({ indexedMetadataKeys: ["tenant_id", "group_id", "kind"] });
    ctx.vectorize = new TenantVectorizeClient(ctx.mockIndex);

    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: "tenant-a", name: "Tenant A" });
    await seedTenant(testEnv.DB, { id: "tenant-b", name: "Tenant B" });
    onEach?.(ctx);
  });

  return ctx;
}

export function makeMockAi(overrides?: {
  extract?: (params: ExtractStructuredParams<unknown>) => Promise<EpisodeExtraction>;
  embed?: EmbeddingProvider["embed"];
  decideYesNo?: DecisionProvider["decideYesNo"];
}): {
  ai: AIProviderBundle;
  extractSpy: ReturnType<typeof vi.fn>;
  embedSpy: ReturnType<typeof vi.fn>;
  decideYesNoSpy: ReturnType<typeof vi.fn>;
} {
  const extractSpy = vi.fn(
    overrides?.extract ??
      (async () => ({
        entities: [],
        facts: [],
      })),
  );
  const embedSpy = vi.fn(
    overrides?.embed ?? (async (texts: string[]) => texts.map((_, idx) => makeBasisVector(idx))),
  );
  const decideYesNoSpy = vi.fn(
    overrides?.decideYesNo ??
      (async () => ({
        answer: false,
        confidence: 0.75,
        yesProbability: 0.25,
      })),
  );

  const ai = createTestAIProviders({
    extraction: {
      providerName: "mock-extraction",
      model: "mock-extract-1",
      extractStructured: async <T>(params: ExtractStructuredParams<T>): Promise<T> => {
        const raw = await extractSpy(params as ExtractStructuredParams<unknown>);
        return params.schema.parse(raw);
      },
      generateText: async () => "summary",
    },
    embedding: {
      providerName: "mock-embedding",
      model: "mock-embed-768",
      embed: embedSpy as unknown as EmbeddingProvider["embed"],
    },
    decision: {
      providerName: "mock-decision",
      model: "mock-decision-1",
      decideYesNo: decideYesNoSpy as unknown as DecisionProvider["decideYesNo"],
    },
  });

  return { ai, extractSpy, embedSpy, decideYesNoSpy };
}

export async function seedEpisodeRow(
  db: D1Database,
  input: {
    tenantId: string;
    groupId: string;
    episodeUuid: string;
    name?: string;
    content: string;
    referenceTime?: string;
    createdAt?: string;
  },
): Promise<void> {
  const contentSha256 = await sha256Hex(input.content);
  const createdAt = input.createdAt ?? WORKFLOW_TEST_NOW_ISO;
  await db
    .prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description,
        content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
      ) VALUES (?, ?, ?, ?, 'message', NULL, ?, ?, ?, NULL, NULL, ?)
      ON CONFLICT(tenant_id, uuid) DO NOTHING`,
    )
    .bind(
      input.tenantId,
      input.episodeUuid,
      input.groupId,
      input.name ?? "Seed Episode",
      input.content,
      contentSha256,
      input.referenceTime ?? createdAt,
      createdAt,
    )
    .run();
}

export async function seedEntityRow(
  db: D1Database,
  vectorize: TenantVectorizeClient,
  input: {
    tenantId: string;
    groupId: string;
    uuid: string;
    name: string;
    summary?: string;
    labels?: string[];
    vector?: number[];
    nowIso?: string;
  },
): Promise<void> {
  const normalizedName = normalizeEntityName(input.name);
  const summary = input.summary ?? "";
  const textSha256 = await computeEntityTextSha256(input.name, summary);
  const labels = JSON.stringify(input.labels ?? ["Entity"]);
  const nowIso = input.nowIso ?? WORKFLOW_TEST_NOW_ISO;

  await db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(tenant_id, uuid) DO UPDATE SET
        summary = excluded.summary,
        labels = excluded.labels,
        text_sha256 = excluded.text_sha256,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      normalizedName,
      labels,
      summary,
      textSha256,
      nowIso,
      nowIso,
    )
    .run();

  if (input.vector) {
    await vectorize.upsertRecords(input.tenantId, input.groupId, [
      { kind: "e", uuid: input.uuid, values: input.vector },
    ]);
  }
}
