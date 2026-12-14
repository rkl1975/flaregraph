import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type CliStorage,
  parseCliArgs,
  type RawSourceExport,
  runMigration,
} from "../../scripts/migrate-from-orbstack";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import { ImportRecordsSchema } from "../../src/schemas/graphiti";
import { importRecordsService, resolveServiceDeps } from "../../src/services/graphiti";
import type { AppEnv } from "../../src/types/env";
import { VECTOR_DIMENSIONS } from "../../src/vector/client";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import { MockVectorize } from "../helpers/mock-vectorize";

const testEnv = env as unknown as AppEnv;

function createMemoryStorage(initialFiles: Record<string, string> = {}): {
  storage: CliStorage;
  files: Map<string, string>;
} {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const storage: CliStorage = {
    async exists(filePath: string): Promise<boolean> {
      return files.has(filePath);
    },
    async readText(filePath: string): Promise<string> {
      const val = files.get(filePath);
      if (val === undefined) {
        throw new Error(`ENOENT: ${filePath}`);
      }
      return val;
    },
    async writeText(filePath: string, content: string): Promise<void> {
      files.set(filePath, content);
    },
  };
  return { storage, files };
}

function createDeterministicEmbeddingProvider(): EmbeddingProvider {
  return {
    providerName: "mock-migration-embed",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text, idx) => {
        const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
        vec[0] = ((text.length % 100) + 1) / 100;
        vec[1] = ((idx % 50) + 1) / 50;
        return vec;
      });
    },
  };
}

describe("scripts/migrate-from-orbstack.ts: offline D1 + MockVectorize import integration", () => {
  let mockVectorize: MockVectorize;

  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    mockVectorize = new MockVectorize();
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, {
      id: "tenant-mig-e2e",
      name: "Migration E2E Tenant",
      createdAt: "2026-06-01T00:00:00.000Z",
    });
  });

  it("imports exported Neo4j batches into D1 and MockVectorize preserving temporal fields", async () => {
    const { storage } = createMemoryStorage();
    const deps = resolveServiceDeps(testEnv, {
      vectorizeBinding: mockVectorize as unknown as VectorizeIndex,
      ai: {
        embedding: createDeterministicEmbeddingProvider(),
      },
    });
    const adminAuth = makeApiKeyAuth({
      tenantId: "tenant-mig-e2e",
      keyId: "key-admin",
      scopes: ["read", "write", "admin"],
    });

    const rawExport: RawSourceExport = {
      episodes: [
        {
          uuid: "ep-mig-1",
          group_id: "g-prod",
          name: "Onboarding",
          source: "text",
          content: "Bob uses Cloudflare Workers",
          reference_time: "2026-02-01T12:00:00.000Z",
          created_at: "2026-02-01T12:00:05.000Z",
        },
      ],
      entities: [
        {
          uuid: "ent-bob",
          group_id: "g-prod",
          name: "Bob",
          labels: ["Person"],
          summary: "Platform engineer",
          created_at: "2026-02-01T12:00:06.000Z",
        },
        {
          uuid: "ent-cfw",
          group_id: "g-prod",
          name: "Cloudflare Workers",
          labels: ["Technology"],
          summary: "Edge runtime",
          created_at: "2026-02-01T12:00:07.000Z",
        },
      ],
      episode_entities: [
        {
          group_id: "g-prod",
          episode_uuid: "ep-mig-1",
          entity_uuid: "ent-bob",
          created_at: "2026-02-01T12:00:08.000Z",
        },
        {
          group_id: "g-prod",
          episode_uuid: "ep-mig-1",
          entity_uuid: "ent-cfw",
          created_at: "2026-02-01T12:00:08.000Z",
        },
      ],
      edges: [
        {
          uuid: "edge-bob-cfw",
          group_id: "g-prod",
          source_node_uuid: "ent-bob",
          target_node_uuid: "ent-cfw",
          name: "USES",
          fact: "Bob uses Cloudflare Workers",
          episodes: ["ep-mig-1"],
          created_at: "2026-02-01T12:00:09.000Z",
          valid_at: "2026-02-01T12:00:00.000Z",
          invalid_at: null,
          expired_at: null,
        },
      ],
    };

    const opts = parseCliArgs([
      "--source",
      "neo4j",
      "--uri",
      "bolt://localhost:7687",
      "--target",
      "https://graphiti.example.workers.dev",
      "--api-key",
      "gcf_0123456789abcdef_secret",
      "--tenant-id",
      "tenant-mig-e2e",
      "--group-id",
      "g-prod",
      "--checkpoint",
      "e2e.jsonl",
      "--batch-size",
      "2",
    ]);

    const result = await runMigration(opts, {
      storage,
      sourceFactory: async () => ({
        exportAll: async () => rawExport,
      }),
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe("https://graphiti.example.workers.dev/v1/admin/import");
        const payload = ImportRecordsSchema.parse(JSON.parse(String(init?.body ?? "{}")));
        const imported = await importRecordsService(deps, adminAuth, payload);
        return new Response(JSON.stringify(imported), { status: 200 });
      }) as typeof fetch,
      log: () => {},
    });

    expect(result.uploadedRecords).toBe(6);

    const edgeRow = await testEnv.DB.prepare(
      "SELECT uuid, group_id, created_at, valid_at, invalid_at, expired_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-mig-e2e", "edge-bob-cfw")
      .first<{
        uuid: string;
        group_id: string;
        created_at: string;
        valid_at: string | null;
        invalid_at: string | null;
        expired_at: string | null;
      }>();

    expect(edgeRow).toEqual({
      uuid: "edge-bob-cfw",
      group_id: "g-prod",
      created_at: "2026-02-01T12:00:09.000Z",
      valid_at: "2026-02-01T12:00:00.000Z",
      invalid_at: null,
      expired_at: null,
    });

    const vecStats = await mockVectorize.describe();
    expect(vecStats.vectorCount).toBe(3); // 2 entities + 1 edge
  });
});
