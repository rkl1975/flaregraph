import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect } from "vitest";
import type { DecisionProvider } from "../../src/ai/decisions";
import { type EmbeddingProvider, EXPECTED_EMBEDDING_DIMENSIONS } from "../../src/ai/embeddings";
import { AIProviderError } from "../../src/ai/errors";
import type { ExtractionProvider, ExtractStructuredParams } from "../../src/ai/extraction";
import type { AIProviderBundle } from "../../src/ai/provider";
import { createMockAIProviders } from "../helpers/ai";
import {
  callMcpTool as callMcpToolHelper,
  createTestHarness,
  type McpToolResponsePayload,
  restRequest as restRequestHelper,
  type TestHarness,
} from "../helpers/app";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { normalizeUnitVector } from "../helpers/vectors";

export const baseEnv = env as unknown as TestAppEnv;

export interface E2eSuiteContext {
  harness: TestHarness;
}

/**
 * Registers `beforeAll` (D1 migrations) and `beforeEach` (reset tables and create
 * a fresh E2E `TestHarness` wired with `createE2EMockAIProviders()`).
 */
export function setupE2eSuite(onEach?: (harness: TestHarness) => void): E2eSuiteContext {
  const ctx: E2eSuiteContext = {
    harness: null as unknown as TestHarness,
  };

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    ctx.harness = createTestHarness({
      baseEnv,
      nowMs: DEFAULT_TEST_NOW_MS,
      ai: createE2EMockAIProviders(),
    });
    onEach?.(ctx.harness);
  });

  return ctx;
}

/**
 * Deterministic 768-dim topic-aligned embedding helper:
 * - Produces strong cosine similarity for shared domain terms (e.g. `works at` >= 0.85 so
 *   contradicting employment edges surface as Vectorize candidates in edge invalidation)
 * - Adds deterministic character-n-gram hashing so every distinct text produces a unique unit vector.
 */
function makeTopicAlignedVector(text: string): number[] {
  const vec = new Array<number>(EXPECTED_EMBEDDING_DIMENSIONS).fill(0);
  const lower = text.toLowerCase();

  if (lower.includes("alice")) {
    vec[0] = (vec[0] ?? 0) + 4.0;
  }
  if (lower.includes("bob")) {
    vec[1] = (vec[1] ?? 0) + 4.0;
  }
  if (lower.includes("typescript")) {
    vec[2] = (vec[2] ?? 0) + 4.0;
  }
  if (lower.includes("cloudflare")) {
    vec[3] = (vec[3] ?? 0) + 2.0;
  }
  if (lower.includes("acme")) {
    vec[4] = (vec[4] ?? 0) + 2.0;
  }
  if (lower.includes("works_at") || lower.includes("works at")) {
    vec[10] = (vec[10] ?? 0) + 8.0;
  }
  if (lower.includes("uses") || lower.includes("build")) {
    vec[11] = (vec[11] ?? 0) + 4.0;
  }
  if (lower.includes("d1") || lower.includes("database")) {
    vec[12] = (vec[12] ?? 0) + 4.0;
  }
  if (lower.includes("legacy") || lower.includes("neo4j")) {
    vec[13] = (vec[13] ?? 0) + 4.0;
  }

  let hash = 2166136261;
  for (let i = 0; i < lower.length; i++) {
    hash ^= lower.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    const slot = 32 + (Math.abs(hash) % (EXPECTED_EMBEDDING_DIMENSIONS - 32));
    vec[slot] = (vec[slot] ?? 0) + 0.15;
  }

  let hasNonZero = false;
  for (const val of vec) {
    if (val !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (!hasNonZero) {
    vec[32] = 1;
  }
  return normalizeUnitVector(vec);
}

export function createE2EMockAIProviders(): AIProviderBundle {
  const embedding: EmbeddingProvider = {
    providerName: "mock",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((t) => makeTopicAlignedVector(t));
    },
  };

  const extraction: ExtractionProvider = {
    providerName: "mock",
    model: "mock-extraction",
    async extractStructured<T>(params: ExtractStructuredParams<T>): Promise<T> {
      if (params.schemaName === "EpisodeExtraction") {
        const payload = JSON.parse(params.prompt) as {
          episode_name?: string;
          reference_time?: string;
          content?: string;
        };
        const content = payload.content ?? "";
        const refTime = payload.reference_time ?? DEFAULT_TEST_NOW_ISO;

        if (content.includes("fail-extraction")) {
          throw new AIProviderError(
            "provider_request_failed",
            "mock",
            "Simulated extraction failure with Bearer secret-upstream-token-999 and fg_0123456789abcdef_secretsecretsecretsecretsecret",
            502,
          );
        }

        if (content.includes("Cloudflare")) {
          return params.schema.parse({
            entities: [
              { name: "Alice", labels: ["Person"], summary: "Principal software engineer" },
              {
                name: "Cloudflare",
                labels: ["Organization"],
                summary: "Connectivity cloud and Workers platform",
              },
            ],
            facts: [
              {
                source_entity_name: "Alice",
                target_entity_name: "Cloudflare",
                name: "WORKS_AT",
                fact: "Alice works at Cloudflare",
                valid_at: refTime,
              },
            ],
          });
        }

        if (content.includes("Acme Corp")) {
          return params.schema.parse({
            entities: [
              { name: "Alice", labels: ["Person"], summary: "Principal software engineer" },
              { name: "Acme Corp", labels: ["Organization"], summary: "Enterprise SaaS company" },
            ],
            facts: [
              {
                source_entity_name: "Alice",
                target_entity_name: "Acme Corp",
                name: "WORKS_AT",
                fact: "Alice works at Acme Corp",
                valid_at: refTime,
              },
            ],
          });
        }

        if (content.includes("Bob")) {
          return params.schema.parse({
            entities: [
              { name: "Bob", labels: ["Person"], summary: "Platform reliability engineer" },
              {
                name: "D1",
                labels: ["Database"],
                summary: "Cloudflare serverless SQLite database",
              },
            ],
            facts: [
              {
                source_entity_name: "Bob",
                target_entity_name: "D1",
                name: "USES",
                fact: "Bob uses Cloudflare D1 for graph storage",
                valid_at: refTime,
              },
            ],
          });
        }

        return params.schema.parse({
          entities: [
            { name: "Solo Entity", labels: ["Concept"], summary: `Extracted from ${content}` },
          ],
          facts: [],
        });
      }

      if (params.schemaName === "community_summary") {
        const entityLine = params.prompt
          .split("\n")
          .find((line) => line.startsWith("- ") && !line.startsWith("- (none)"));
        const hint = entityLine ? entityLine.slice(2, 60).trim() : "Cluster";
        return params.schema.parse({
          name: `Community (${hint})`,
          summary: `Cluster summary covering ${hint}`,
        });
      }

      throw new AIProviderError(
        "malformed_structured_output",
        "mock",
        `Unexpected schema ${params.schemaName}`,
      );
    },
    async generateText(params: { system: string; prompt: string }): Promise<string> {
      const compact = params.prompt.replace(/\s+/g, " ").trim();
      return `Saga Summary: ${compact.slice(0, 220)}`;
    },
  };

  const decision: DecisionProvider = {
    providerName: "mock",
    model: "mock-decision",
    async decideYesNo(params) {
      if (params.instructions.toLowerCase().includes("contradicts")) {
        const parsed = JSON.parse(params.input) as {
          existing_fact?: { name?: string; fact?: string };
          new_fact?: { name?: string; fact?: string };
        };
        const sameRelation = parsed.existing_fact?.name === parsed.new_fact?.name;
        const diffFact = parsed.existing_fact?.fact !== parsed.new_fact?.fact;
        if (sameRelation && diffFact) {
          return { answer: true, confidence: 0.95, yesProbability: 0.95 };
        }
        return { answer: false, confidence: 0.9, yesProbability: 0.1 };
      }
      // Entity resolution band (0.72 - 0.90): only merge when names match closely
      if (params.instructions.toLowerCase().includes("same real-world entity")) {
        const parsed = JSON.parse(params.input) as {
          extracted?: { name?: string };
          existing?: { name?: string };
        };
        const same =
          parsed.extracted?.name?.trim().toLowerCase() ===
          parsed.existing?.name?.trim().toLowerCase();
        return same
          ? { answer: true, confidence: 0.92, yesProbability: 0.92 }
          : { answer: false, confidence: 0.92, yesProbability: 0.08 };
      }
      return { answer: false, confidence: 0.85, yesProbability: 0.15 };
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

  return createMockAIProviders({ embedding, extraction, decision });
}

export async function restRequest<T = Record<string, unknown>>(
  harness: TestHarness,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ res: Response; data: T }> {
  return restRequestHelper<T>(harness.app, harness.env, path, options);
}

export async function callMcpTool<T = Record<string, unknown>>(
  harness: TestHarness,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
  extraHeaders: Record<string, string> = {},
): Promise<{ res: Response; raw: McpToolResponsePayload; data: T }> {
  const result = await callMcpToolHelper<T>(harness.app, harness.env, name, args, {
    token,
    id,
    headers: extraHeaders,
  });
  expect(result.res.status).toBe(200);
  expect(result.res.headers.get("Cache-Control")).toBe("no-store");
  expect(result.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  return result;
}

export async function bootstrapTenantAndKeys(
  harness: TestHarness,
  tenantId = "tenant-e2e",
): Promise<{
  tenantId: string;
  readKey: string;
  writeKey: string;
  adminKey: string;
}> {
  const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
  expect(bootstrapToken.length).toBeGreaterThan(0);

  const createTenantRes = await restRequest<{ tenant: { id: string; name: string } }>(
    harness,
    "/v1/admin/tenants",
    {
      method: "POST",
      token: bootstrapToken,
      body: {
        id: tenantId,
        name: `E2E Tenant (${tenantId})`,
        llm_provider: "gemini",
        embedding_provider: "workers-ai",
        decision_provider: "workers-ai",
      },
    },
  );
  expect(createTenantRes.res.status).toBe(201);
  expect(createTenantRes.data.tenant.id).toBe(tenantId);

  const mintKey = async (scopes: Array<"read" | "write" | "admin">): Promise<string> => {
    const keyRes = await restRequest<{ api_key: string; key: { tenant_id: string } }>(
      harness,
      "/v1/admin/keys",
      {
        method: "POST",
        token: bootstrapToken,
        body: {
          tenant_id: tenantId,
          scopes,
          allowed_group_ids: null,
        },
      },
    );
    expect(keyRes.res.status).toBe(201);
    expect(keyRes.data.key.tenant_id).toBe(tenantId);
    expect(keyRes.data.api_key).toMatch(/^fg_[0-9a-f]{16}_/);
    return keyRes.data.api_key;
  };

  const [readKey, writeKey, adminKey] = await Promise.all([
    mintKey(["read"]),
    mintKey(["read", "write"]),
    mintKey(["read", "write", "admin"]),
  ]);

  return { tenantId, readKey, writeKey, adminKey };
}
