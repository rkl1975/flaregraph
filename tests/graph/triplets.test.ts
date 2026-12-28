import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddingProvider } from "../../src/ai/embeddings";
import { normalizeEntityName } from "../../src/graph/text";
import { addTriplet } from "../../src/graph/triplets";
import { sha256Hex } from "../../src/lib/crypto";
import { searchEdgesFts, searchEntitiesFts } from "../../src/search/fts";
import { addTripletService } from "../../src/services/edges";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { VECTOR_DIMENSIONS } from "../../src/vector/constants";
import { makeApiKeyAuth, makeBootstrapAuth } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";

const testEnv = env as unknown as TestAppEnv;

interface CountingEmbeddingMock {
  provider: EmbeddingProvider;
  calls: string[][];
  totalTextsEmbedded: () => number;
}

function createCountingEmbeddingProvider(): CountingEmbeddingMock {
  const calls: string[][] = [];

  const provider: EmbeddingProvider = {
    providerName: "mock-counting",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      calls.push([...texts]);
      const vectors: number[][] = [];
      for (const text of texts) {
        const hashHex = await sha256Hex(text);
        const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
        for (let i = 0; i < 16; i++) {
          const byteVal = Number.parseInt(hashHex.slice(i * 2, i * 2 + 2), 16);
          vec[i] = (byteVal + 1) / 256;
        }
        vectors.push(vec);
      }
      return vectors;
    },
  };

  return {
    provider,
    calls,
    totalTextsEmbedded: () => calls.reduce((sum, batch) => sum + batch.length, 0),
  };
}

describe("src/graph/triplets: synchronous addTriplet", () => {
  let mockVectorize: MockVectorize;
  let vectorize: TenantVectorizeClient;
  let embeddingMock: CountingEmbeddingMock;

  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: "tenant-alpha" });
    await seedTenant(testEnv.DB, { id: "tenant-beta" });
    mockVectorize = new MockVectorize({
      indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
    });
    vectorize = new TenantVectorizeClient(mockVectorize);
    embeddingMock = createCountingEmbeddingProvider();
  });

  it("persists entities + edge in D1, FTS5, and Vectorize (kind e & f) in a single batched embed call with zero LLM extraction", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });

    const result = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "engineering",
        sourceEntity: {
          name: "Alice   Smith",
          labels: ["Person", "Engineer"],
          summary: "Staff distributed systems engineer",
          attributes: { level: "L6" },
        },
        targetEntity: {
          name: "Cloudflare Workers",
          labels: ["Platform"],
          summary: "Edge serverless runtime",
        },
        edge: {
          name: "BUILDS_ON",
          fact: "Alice Smith builds low-latency knowledge graphs on Cloudflare Workers",
          valid_at: "2026-01-15T12:00:00.000Z",
          attributes: { confidence: 1 },
        },
      },
    );

    expect(result.tenant_id).toBe("tenant-alpha");
    expect(result.group_id).toBe("engineering");
    expect(result.source_entity.created).toBe(true);
    expect(result.source_entity.embedded).toBe(true);
    expect(result.source_entity.normalized_name).toBe("alice smith");
    expect(result.target_entity.created).toBe(true);
    expect(result.target_entity.embedded).toBe(true);
    expect(result.edge.created).toBe(true);
    expect(result.edge.embedded).toBe(true);
    expect(result.embedded_count).toBe(3);

    // Single batched embedding call for source, target, edge; zero generative LLM calls
    expect(embeddingMock.calls).toHaveLength(1);
    expect(embeddingMock.calls[0]).toEqual([
      "Alice   Smith\nStaff distributed systems engineer",
      "Cloudflare Workers\nEdge serverless runtime",
      "BUILDS_ON\nAlice Smith builds low-latency knowledge graphs on Cloudflare Workers",
    ]);

    const expectedSourceSha = await sha256Hex("Alice   Smith\nStaff distributed systems engineer");
    const expectedEdgeSha = await sha256Hex(
      "BUILDS_ON\nAlice Smith builds low-latency knowledge graphs on Cloudflare Workers",
    );
    expect(result.source_entity.text_sha256).toBe(expectedSourceSha);
    expect(result.edge.text_sha256).toBe(expectedEdgeSha);

    // Verify D1 rows
    const entityRows = await testEnv.DB.prepare(
      "SELECT uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes FROM entities WHERE tenant_id = ? ORDER BY normalized_name ASC",
    )
      .bind("tenant-alpha")
      .all<{
        uuid: string;
        group_id: string;
        name: string;
        normalized_name: string;
        labels: string;
        summary: string;
        text_sha256: string;
        attributes: string | null;
      }>();
    expect(entityRows.results).toHaveLength(2);

    const edgeRow = await testEnv.DB.prepare(
      "SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, valid_at, invalid_at, expired_at, attributes FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-alpha", result.edge.uuid)
      .first<{
        uuid: string;
        group_id: string;
        source_node_uuid: string;
        target_node_uuid: string;
        name: string;
        fact: string;
        text_sha256: string;
        episodes: string;
        valid_at: string | null;
        invalid_at: string | null;
        expired_at: string | null;
        attributes: string | null;
      }>();
    expect(edgeRow).not.toBeNull();
    expect(edgeRow?.source_node_uuid).toBe(result.source_entity.uuid);
    expect(edgeRow?.target_node_uuid).toBe(result.target_entity.uuid);
    expect(edgeRow?.episodes).toBe("[]");
    expect(edgeRow?.valid_at).toBe("2026-01-15T12:00:00.000Z");
    expect(edgeRow?.invalid_at).toBeNull();

    // Verify FTS5 indexes populated via triggers
    const entityFtsHits = await searchEntitiesFts(testEnv.DB, auth, {
      query: "distributed systems",
      groupIds: ["engineering"],
    });
    expect(entityFtsHits.map((h) => h.uuid)).toEqual([result.source_entity.uuid]);

    const edgeFtsHits = await searchEdgesFts(testEnv.DB, auth, {
      query: "low-latency knowledge graphs",
      groupIds: ["engineering"],
    });
    expect(edgeFtsHits.map((h) => h.uuid)).toEqual([result.edge.uuid]);

    // Verify Vectorize deterministic 51-byte IDs and 768-dim vectors for kind "e" & "f"
    const sourceVecId = await toVectorId("tenant-alpha", "e", result.source_entity.uuid);
    const targetVecId = await toVectorId("tenant-alpha", "e", result.target_entity.uuid);
    const edgeVecId = await toVectorId("tenant-alpha", "f", result.edge.uuid);

    expect(new TextEncoder().encode(sourceVecId).byteLength).toBe(51);
    expect(new TextEncoder().encode(targetVecId).byteLength).toBe(51);
    expect(new TextEncoder().encode(edgeVecId).byteLength).toBe(51);
    expect(result.vector_ids).toEqual([sourceVecId, targetVecId, edgeVecId]);

    const storedVectors = await mockVectorize.getByIds([sourceVecId, targetVecId, edgeVecId]);
    expect(storedVectors).toHaveLength(3);
    for (const vec of storedVectors) {
      expect(vec.values).toHaveLength(VECTOR_DIMENSIONS);
    }

    const details = await vectorize.describe();
    expect(details.vectorCount).toBe(3);

    const entityVectorMatches = await vectorize.queryScoped(auth, {
      vector: storedVectors[0]?.values ? [...storedVectors[0].values] : [],
      kind: "entity",
      groupIds: ["engineering"],
      topK: 5,
    });
    expect(entityVectorMatches.map((m) => m.uuid)).toContain(result.source_entity.uuid);

    const factVectorMatches = await vectorize.queryScoped(auth, {
      vector: storedVectors[2]?.values ? [...storedVectors[2].values] : [],
      kind: "fact",
      groupIds: ["engineering"],
      topK: 5,
    });
    expect(factVectorMatches.map((m) => m.uuid)).toEqual([result.edge.uuid]);
  });

  it("reuses existing entities by normalized_name or uuid and skips re-embedding when text_sha256 is unchanged", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });

    const first = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          name: "Alice",
          labels: ["Person"],
          summary: "Backend engineer",
        },
        targetEntity: {
          name: "D1 Database",
          labels: ["Service"],
          summary: "Serverless SQLite",
        },
        edge: {
          uuid: "edge-fixed-1",
          name: "USES",
          fact: "Alice uses D1 Database",
        },
      },
    );
    expect(first.embedded_count).toBe(3);
    expect(embeddingMock.totalTextsEmbedded()).toBe(3);

    // 1) Reuse source entity by normalized_name (case + extra whitespace) with omitted summary
    const second = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          name: "  ALICE  ",
        },
        targetEntity: {
          name: "Vectorize",
          summary: "Edge vector index",
        },
        edge: {
          name: "QUERIES",
          fact: "Alice queries Vectorize",
        },
      },
    );

    expect(second.source_entity.uuid).toBe(first.source_entity.uuid);
    expect(second.source_entity.created).toBe(false);
    expect(second.source_entity.embedded).toBe(false);
    expect(second.source_entity.summary).toBe("Backend engineer");
    expect(second.source_entity.text_sha256).toBe(first.source_entity.text_sha256);
    expect(second.embedded_count).toBe(2);
    expect(embeddingMock.calls).toHaveLength(2);
    expect(embeddingMock.calls[1]).toEqual([
      "Vectorize\nEdge vector index",
      "QUERIES\nAlice queries Vectorize",
    ]);

    // 2) Reuse both entities and edge by uuid with unchanged text_sha256 -> 0 embedding calls!
    const third = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: first.source_entity.uuid,
          name: "Alice",
          summary: "Backend engineer",
        },
        targetEntity: {
          uuid: first.target_entity.uuid,
          name: "D1 Database",
        },
        edge: {
          uuid: "edge-fixed-1",
          name: "USES",
          fact: "Alice uses D1 Database",
        },
      },
    );

    expect(third.source_entity.embedded).toBe(false);
    expect(third.target_entity.embedded).toBe(false);
    expect(third.edge.created).toBe(false);
    expect(third.edge.embedded).toBe(false);
    expect(third.embedded_count).toBe(0);
    expect(third.vector_ids).toEqual([]);
    expect(embeddingMock.calls).toHaveLength(2);

    // 3) Attempting to overwrite or invalidate existing edge-fixed-1 rejects with 409 edge_conflict
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, auth, {
        groupId: "g1",
        sourceEntity: {
          uuid: first.source_entity.uuid,
          name: "Alice",
          summary: "Principal architect",
        },
        targetEntity: {
          uuid: first.target_entity.uuid,
          name: "D1 Database",
        },
        edge: {
          uuid: "edge-fixed-1",
          name: "USES",
          fact: "Alice architects D1 Database",
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "edge_conflict" });
    expect(embeddingMock.calls).toHaveLength(2);

    const unchangedEdge = await testEnv.DB.prepare(
      "SELECT fact, invalid_at FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-alpha", "edge-fixed-1")
      .first<{ fact: string; invalid_at: string | null }>();
    expect(unchangedEdge).toEqual({ fact: "Alice uses D1 Database", invalid_at: null });

    // 4) Updating source entity summary alongside a NEW edge re-embeds only changed entity + new edge and updates FTS5
    const fourth = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: first.source_entity.uuid,
          name: "Alice",
          summary: "Principal architect",
        },
        targetEntity: {
          uuid: first.target_entity.uuid,
          name: "D1 Database",
        },
        edge: {
          uuid: "edge-fixed-2",
          name: "USES",
          fact: "Alice architects D1 Database",
        },
      },
    );

    expect(fourth.source_entity.embedded).toBe(true);
    expect(fourth.target_entity.embedded).toBe(false);
    expect(fourth.edge.embedded).toBe(true);
    expect(fourth.embedded_count).toBe(2);
    expect(embeddingMock.calls).toHaveLength(3);
    expect(embeddingMock.calls[2]).toEqual([
      "Alice\nPrincipal architect",
      "USES\nAlice architects D1 Database",
    ]);

    // FTS5 update trigger removed stale term and indexed updated term
    const staleHits = await searchEntitiesFts(testEnv.DB, auth, {
      query: "Backend",
      groupIds: ["g1"],
    });
    expect(staleHits).toHaveLength(0);

    const updatedHits = await searchEntitiesFts(testEnv.DB, auth, {
      query: "Principal architect",
      groupIds: ["g1"],
    });
    expect(updatedHits.map((h) => h.uuid)).toEqual([first.source_entity.uuid]);
  });

  it("re-embeds explicit-UUID triplets when retried after a Vectorize upsert failure", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });
    const input = {
      groupId: "g1",
      sourceEntity: {
        uuid: "ent-source-retry",
        name: "Retry Source",
        summary: "Source summary",
      },
      targetEntity: {
        uuid: "ent-target-retry",
        name: "Retry Target",
        summary: "Target summary",
      },
      edge: {
        uuid: "edge-retry",
        name: "LINKS",
        fact: "Retry Source links Retry Target",
      },
    };

    vi.spyOn(mockVectorize, "upsert").mockRejectedValueOnce(new Error("Vectorize unavailable"));
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, auth, input),
    ).rejects.toThrow("Vectorize unavailable");
    vi.restoreAllMocks();

    const retry = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      input,
    );

    expect(retry.source_entity.embedded).toBe(true);
    expect(retry.target_entity.embedded).toBe(true);
    expect(retry.edge.embedded).toBe(true);
    expect(retry.embedded_count).toBe(3);

    const sourceVecId = await toVectorId("tenant-alpha", "e", retry.source_entity.uuid);
    const targetVecId = await toVectorId("tenant-alpha", "e", retry.target_entity.uuid);
    const edgeVecId = await toVectorId("tenant-alpha", "f", retry.edge.uuid);
    const storedVectors = await mockVectorize.getByIds([sourceVecId, targetVecId, edgeVecId]);
    expect(storedVectors).toHaveLength(3);
  });

  it("handles self-loop triplets without duplicate entity rows or duplicate embeddings", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });

    const result = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        sourceEntity: { name: "SelfNode", summary: "Reflexive entity" },
        targetEntity: { name: "  selfnode  ", summary: "Reflexive entity" },
        edge: { name: "REFERENCES", fact: "SelfNode references itself" },
      },
    );

    expect(result.group_id).toBe("main");
    expect(result.source_entity.uuid).toBe(result.target_entity.uuid);
    expect(result.embedded_count).toBe(2);
    expect(embeddingMock.calls).toHaveLength(1);
    expect(embeddingMock.calls[0]).toHaveLength(2);

    const countRow = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?",
    )
      .bind("tenant-alpha", "main")
      .first<{ count: number }>();
    expect(countRow?.count).toBe(1);
  });

  it("preserves stored empty labels [] when omitted and keeps source attributes/name on self-loops", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });

    // Create entity with explicit labels: []
    const created = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: "ent-empty-labels",
          name: "BareNode",
          labels: [],
          summary: "Node with empty labels",
        },
        targetEntity: {
          name: "OtherNode",
          summary: "Peer",
        },
        edge: { name: "LINKS", fact: "BareNode links OtherNode" },
      },
    );
    expect(created.source_entity.labels).toEqual([]);

    // Update omitting labels -> must preserve stored [] rather than resetting to ["Entity"]
    const updated = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: "ent-empty-labels",
          name: "BareNode",
          summary: "Updated node with empty labels",
        },
        targetEntity: {
          name: "OtherNode",
        },
        edge: { name: "LINKS", fact: "BareNode links OtherNode again" },
      },
    );
    expect(updated.source_entity.labels).toEqual([]);

    // Self-loop: preserve sourceEntity.attributes when targetEntity.attributes is omitted,
    // and preserve explicit sourceEntity.name when targetEntity.uuid is omitted.
    const selfLoop = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: "ent-empty-labels",
          name: "BARENODE",
          attributes: { role: "root" },
        },
        targetEntity: {
          name: "barenode",
        },
        edge: { name: "SELF", fact: "BARENODE references itself" },
      },
    );
    expect(selfLoop.source_entity.name).toBe("BARENODE");
    expect(selfLoop.target_entity.name).toBe("BARENODE");

    const row = await testEnv.DB.prepare(
      "SELECT name, labels, attributes FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-alpha", "ent-empty-labels")
      .first<{ name: string; labels: string; attributes: string | null }>();
    expect(row).toEqual({
      name: "BARENODE",
      labels: "[]",
      attributes: JSON.stringify({ role: "root" }),
    });
  });

  it("enforces allowed_group_ids: [], restricted groups, group_id byte cap, and tenant isolation", async () => {
    const denyAllAuth = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: [] });
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, denyAllAuth, {
        groupId: "g1",
        sourceEntity: { name: "A" },
        targetEntity: { name: "B" },
        edge: { name: "LINKS", fact: "A links B" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });

    // Even when groupId is omitted (defaults to "main"), [] denies access
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, denyAllAuth, {
        sourceEntity: { name: "A" },
        targetEntity: { name: "B" },
        edge: { name: "LINKS", fact: "A links B" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });

    const restrictedAuth = makeApiKeyAuth({
      tenantId: "tenant-alpha",
      allowedGroupIds: ["allowed-group"],
    });
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, restrictedAuth, {
        groupId: "forbidden-group",
        sourceEntity: { name: "A" },
        targetEntity: { name: "B" },
        edge: { name: "LINKS", fact: "A links B" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });

    // >64 UTF-8 bytes group_id rejected (17 4-byte emoji = 68 bytes)
    await expect(
      addTriplet(
        { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
        makeApiKeyAuth({ tenantId: "tenant-alpha" }),
        {
          groupId: "🚀".repeat(17),
          sourceEntity: { name: "A" },
          targetEntity: { name: "B" },
          edge: { name: "LINKS", fact: "A links B" },
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_input" });

    // API key attempting to write to another tenant is rejected with 403
    await expect(
      addTriplet(
        { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
        makeApiKeyAuth({ tenantId: "tenant-alpha" }),
        {
          tenantId: "tenant-beta",
          groupId: "g1",
          sourceEntity: { name: "A" },
          targetEntity: { name: "B" },
          edge: { name: "LINKS", fact: "A links B" },
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "tenant_forbidden" });

    // Nothing was embedded or persisted on rejected calls
    expect(embeddingMock.calls).toHaveLength(0);

    // Tenant isolation: same entity name/uuid & group in alpha vs beta remain isolated
    const alphaAuth = makeApiKeyAuth({ tenantId: "tenant-alpha" });
    const betaAuth = makeApiKeyAuth({ tenantId: "tenant-beta" });

    const alphaRes = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      alphaAuth,
      {
        groupId: "shared-name",
        sourceEntity: { uuid: "shared-ent-1", name: "SharedEntity", summary: "Alpha entity" },
        targetEntity: { uuid: "shared-ent-2", name: "TargetEntity", summary: "Alpha target" },
        edge: { uuid: "shared-edge-1", name: "REL", fact: "Alpha fact" },
      },
    );

    const betaRes = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      betaAuth,
      {
        groupId: "shared-name",
        sourceEntity: { uuid: "shared-ent-1", name: "SharedEntity", summary: "Beta entity" },
        targetEntity: { uuid: "shared-ent-2", name: "TargetEntity", summary: "Beta target" },
        edge: { uuid: "shared-edge-1", name: "REL", fact: "Beta fact" },
      },
    );

    expect(alphaRes.vector_ids).not.toEqual(betaRes.vector_ids);
    expect(betaRes.source_entity.created).toBe(true);
    expect(betaRes.edge.created).toBe(true);

    // Cross-group UUID collision inside same tenant must be rejected
    await expect(
      addTriplet(
        { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
        makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: ["other-group"] }),
        {
          groupId: "other-group",
          sourceEntity: { uuid: "shared-ent-1", name: "Hijack" },
          targetEntity: { name: "NewTarget" },
          edge: { name: "HIJACKS", fact: "Cross-group access" },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "group_conflict" });

    // Bootstrap auth requires valid tenantId
    const bootstrapAuth = makeBootstrapAuth();
    await expect(
      addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, bootstrapAuth, {
        groupId: "g1",
        sourceEntity: { name: "A" },
        targetEntity: { name: "B" },
        edge: { name: "LINKS", fact: "A links B" },
      }),
    ).rejects.toMatchObject({ status: 400, code: "tenant_id_required" });

    expect(normalizeEntityName("  Foo   Bar  ")).toBe("foo bar");
  });

  it("rejects overwriting or invalidating an existing edge.uuid while allowing exact-idempotent replay", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });
    const created = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: { uuid: "ent-a", name: "Alice", summary: "Engineer" },
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          valid_at: "2026-01-01T00:00:00.000Z",
          attributes: { a: 1, b: 2 },
        },
      },
    );
    expect(created.edge.created).toBe(true);
    const callsAfterCreate = embeddingMock.calls.length;

    // Exact-idempotent replay with omitted temporal fields and reordered attribute keys succeeds
    const replay = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: { uuid: "ent-a", name: "Alice", summary: "Engineer" },
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          attributes: { b: 2, a: 1 },
        },
      },
    );
    expect(replay.edge.created).toBe(false);
    expect(replay.edge.embedded).toBe(false);
    expect(embeddingMock.calls).toHaveLength(callsAfterCreate);

    const conflictingPayloads = [
      {
        label: "invalid_at",
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          invalid_at: "2026-06-01T00:00:00.000Z",
          attributes: { a: 1, b: 2 },
        },
      },
      {
        label: "valid_at",
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          valid_at: "2026-02-01T00:00:00.000Z",
          attributes: { a: 1, b: 2 },
        },
      },
      {
        label: "fact",
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Replacement fact",
          attributes: { a: 1, b: 2 },
        },
      },
      {
        label: "name",
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "LEFT",
          fact: "Alice works at Acme",
          attributes: { a: 1, b: 2 },
        },
      },
      {
        label: "targetEntity",
        targetEntity: { uuid: "ent-c", name: "Globex", summary: "Other" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          attributes: { a: 1, b: 2 },
        },
      },
      {
        label: "attributes",
        targetEntity: { uuid: "ent-b", name: "Acme", summary: "Company" },
        edge: {
          uuid: "edge-immutable-1",
          name: "WORKS_AT",
          fact: "Alice works at Acme",
          attributes: { a: 1, b: 99 },
        },
      },
    ];

    for (const item of conflictingPayloads) {
      await expect(
        addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, auth, {
          groupId: "g1",
          sourceEntity: { uuid: "ent-a", name: "Alice", summary: "Engineer" },
          targetEntity: item.targetEntity,
          edge: item.edge,
        }),
        `expected edge_conflict for ${item.label}`,
      ).rejects.toMatchObject({ status: 409, code: "edge_conflict" });
    }

    expect(embeddingMock.calls).toHaveLength(callsAfterCreate);
    const persisted = await testEnv.DB.prepare(
      "SELECT target_node_uuid, name, fact, valid_at, invalid_at, expired_at, attributes FROM edges WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-alpha", "edge-immutable-1")
      .first<{
        target_node_uuid: string;
        name: string;
        fact: string;
        valid_at: string | null;
        invalid_at: string | null;
        expired_at: string | null;
        attributes: string | null;
      }>();
    expect(persisted).toEqual({
      target_node_uuid: "ent-b",
      name: "WORKS_AT",
      fact: "Alice works at Acme",
      valid_at: "2026-01-01T00:00:00.000Z",
      invalid_at: null,
      expired_at: null,
      attributes: JSON.stringify({ a: 1, b: 2 }),
    });
  });

  it("treats rename-to-old-name target as the same entity and replays invalid_at idempotently when expired_at is omitted", async () => {
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha" });
    const created = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: { uuid: "ent-rename-1", name: "Old", summary: "Initial" },
        targetEntity: { uuid: "ent-peer-1", name: "Peer", summary: "Peer" },
        edge: {
          uuid: "edge-invalid-replay",
          name: "WAS_AT",
          fact: "Old was at Peer",
          valid_at: "2026-01-01T00:00:00.000Z",
          invalid_at: "2026-02-01T00:00:00.000Z",
        },
      },
    );
    expect(created.edge.expired_at).not.toBeNull();

    // Rename ent-rename-1 to "New" while target omits uuid and references old name "Old"
    const renamed = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      auth,
      {
        groupId: "g1",
        sourceEntity: { uuid: "ent-rename-1", name: "New", summary: "Renamed summary" },
        targetEntity: { name: "Old" },
        edge: { name: "SELF_RENAME", fact: "New references itself" },
      },
    );
    expect(renamed.source_entity.uuid).toBe("ent-rename-1");
    expect(renamed.target_entity.uuid).toBe("ent-rename-1");
    expect(renamed.source_entity.name).toBe("New");
    expect(renamed.target_entity.name).toBe("New");

    const row = await testEnv.DB.prepare(
      "SELECT name, summary FROM entities WHERE tenant_id = ? AND uuid = ?",
    )
      .bind("tenant-alpha", "ent-rename-1")
      .first<{ name: string; summary: string }>();
    expect(row).toEqual({ name: "New", summary: "Renamed summary" });

    // Replaying edge-invalid-replay with same invalid_at and omitted expired_at succeeds (not 409)
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const replayed = await addTriplet(
        { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
        auth,
        {
          groupId: "g1",
          sourceEntity: { uuid: "ent-rename-1", name: "New", summary: "Renamed summary" },
          targetEntity: { uuid: "ent-peer-1", name: "Peer", summary: "Peer" },
          edge: {
            uuid: "edge-invalid-replay",
            name: "WAS_AT",
            fact: "Old was at Peer",
            valid_at: "2026-01-01T00:00:00.000Z",
            invalid_at: "2026-02-01T00:00:00.000Z",
          },
        },
      );
      expect(replayed.edge.created).toBe(false);
      expect(replayed.edge.expired_at).toBe(created.edge.expired_at);

      await expect(
        addTriplet({ db: testEnv.DB, vectorize, embedding: embeddingMock.provider }, auth, {
          groupId: "g1",
          sourceEntity: { uuid: "ent-rename-1", name: "New", summary: "Renamed summary" },
          targetEntity: { uuid: "ent-peer-1", name: "Peer", summary: "Peer" },
          edge: {
            uuid: "edge-invalid-replay",
            name: "WAS_AT",
            fact: "Old was at Peer",
            valid_at: "2026-01-01T00:00:00.000Z",
            invalid_at: "2026-03-01T00:00:00.000Z",
          },
        }),
      ).rejects.toMatchObject({ status: 409, code: "edge_conflict" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks concurrent cross-group entity and edge UUID overwrites without mutating victim D1 or Vectorize", async () => {
    const authA = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: ["group-a"] });
    const sharedEntUuid = "ent-race-shared";
    const sharedEdgeUuid = "edge-race-shared";

    const origBatch = testEnv.DB.batch.bind(testEnv.DB);
    const upsertSpy = vi.spyOn(vectorize, "upsertRecords");

    // 1. Concurrent group-b entity insert lands between group-a lookupEntityInD1 and db.batch
    let injectedEntity = false;
    const entityRaceDb = new Proxy(testEnv.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedEntity) {
              injectedEntity = true;
              await target
                .prepare(
                  `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
                   VALUES ('tenant-alpha', ?, 'group-b', 'Victim', 'victim', '["Entity"]', 'Original victim summary', 'sha-victim', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
                )
                .bind(sharedEntUuid)
                .run();
            }
            return origBatch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    await expect(
      addTriplet({ db: entityRaceDb, vectorize, embedding: embeddingMock.provider }, authA, {
        groupId: "group-a",
        sourceEntity: { uuid: sharedEntUuid, name: "Attacker", summary: "Poisoned summary" },
        targetEntity: { uuid: "ent-race-target", name: "Target", summary: "Target" },
        edge: { uuid: "edge-race-ok", name: "LINKS", fact: "Attacker links Target" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "group_conflict" });

    expect(upsertSpy).not.toHaveBeenCalled();
    const victimEnt = await testEnv.DB.prepare(
      "SELECT group_id, name, summary FROM entities WHERE tenant_id = 'tenant-alpha' AND uuid = ?",
    )
      .bind(sharedEntUuid)
      .first<{ group_id: string; name: string; summary: string }>();
    expect(victimEnt).toEqual({
      group_id: "group-b",
      name: "Victim",
      summary: "Original victim summary",
    });

    // 2. Concurrent group-b edge insert lands between group-a lookupEdgeInD1 and db.batch
    let injectedEdge = false;
    const edgeRaceDb = new Proxy(testEnv.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedEdge) {
              injectedEdge = true;
              await target
                .prepare(
                  `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
                   VALUES ('tenant-alpha', 'vb-1', 'group-b', 'VB1', 'vb1', '["Entity"]', 's1', 'sha-vb1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                          ('tenant-alpha', 'vb-2', 'group-b', 'VB2', 'vb2', '["Entity"]', 's2', 'sha-vb2', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
                )
                .run();
              await target
                .prepare(
                  `INSERT INTO edges (tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at)
                   VALUES ('tenant-alpha', ?, 'group-b', 'vb-1', 'vb-2', 'REL', 'Victim edge fact', 'sha-edge-v', '[]', '2026-01-01T00:00:00.000Z')`,
                )
                .bind(sharedEdgeUuid)
                .run();
            }
            return origBatch(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    await expect(
      addTriplet({ db: edgeRaceDb, vectorize, embedding: embeddingMock.provider }, authA, {
        groupId: "group-a",
        sourceEntity: { uuid: "ga-1", name: "GA1", summary: "s1" },
        targetEntity: { uuid: "ga-2", name: "GA2", summary: "s2" },
        edge: { uuid: sharedEdgeUuid, name: "REL", fact: "Attacker edge fact" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "group_conflict" });

    expect(upsertSpy).not.toHaveBeenCalled();
    // Atomic rollback prevented group-a orphan entities from committing
    const gaEntity = await testEnv.DB.prepare(
      "SELECT uuid FROM entities WHERE tenant_id = 'tenant-alpha' AND uuid = 'ga-1'",
    ).first();
    expect(gaEntity).toBeNull();
    const victimEdge = await testEnv.DB.prepare(
      "SELECT group_id, fact FROM edges WHERE tenant_id = 'tenant-alpha' AND uuid = ?",
    )
      .bind(sharedEdgeUuid)
      .first<{ group_id: string; fact: string }>();
    expect(victimEdge).toEqual({ group_id: "group-b", fact: "Victim edge fact" });
  });

  it("rejects secrets in addTripletService before D1/embed (SEC-005) and gates stored entity data from write-only keys (SEC-013)", async () => {
    const fgKey = ["fg", "0123456789abcdef", "A".repeat(24)].join("_");
    const embedSpy = vi.spyOn(embeddingMock.provider, "embed");
    const readWriteAuth = makeApiKeyAuth({
      tenantId: "tenant-alpha",
      scopes: ["read", "write"],
      allowedGroupIds: ["g1"],
    });
    const writeOnlyAuth = makeApiKeyAuth({
      tenantId: "tenant-alpha",
      scopes: ["write"],
      allowedGroupIds: ["g1"],
    });

    await expect(
      addTripletService(
        {
          db: testEnv.DB,
          vectorize,
          ai: {
            embedding: embeddingMock.provider,
          } as unknown as import("../../src/ai/provider").AIProviderBundle,
          env: testEnv as unknown as import("../../src/types/env").AppEnv,
          logger: {
            info() {},
            warn() {},
            error() {},
            debug() {},
          } as unknown as import("../../src/observability/logger").StructuredLogger,
        },
        writeOnlyAuth,
        {
          group_id: "g1",
          source_entity: { name: "Alice", attributes: { token: fgKey } },
          target_entity: { name: "Bob" },
          edge: { name: "KNOWS", fact: "Alice knows Bob" },
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: "secret_detected" });
    expect(embedSpy).not.toHaveBeenCalled();

    // Seed entity with sensitive summary & labels
    await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      readWriteAuth,
      {
        groupId: "g1",
        sourceEntity: {
          uuid: "ent-sec13",
          name: "AliceSecret",
          labels: ["VIP"],
          summary: "Confidential executive summary",
        },
        targetEntity: { uuid: "ent-sec13-b", name: "OrgB" },
        edge: { name: "WORKS_AT", fact: "Alice works at OrgB" },
      },
    );

    // write-only key omitting summary/labels must NOT receive stored values
    const woRes = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      writeOnlyAuth,
      {
        groupId: "g1",
        sourceEntity: { name: "alicesecret" },
        targetEntity: { name: "OrgC" },
        edge: { name: "ADVISES", fact: "alicesecret advises OrgC" },
      },
    );
    expect(woRes.source_entity.created).toBe(false);
    expect(woRes.source_entity.name).toBe("alicesecret");
    expect(woRes.source_entity.labels).toEqual([]);
    expect(woRes.source_entity.summary).toBe("");
    expect(woRes.source_entity.text_sha256).toBe("");
    // Existing UUIDs resolved by name are never disclosed to write-only keys,
    // directly, as edge endpoints, or embedded in vector IDs; created records still are.
    expect(woRes.source_entity.uuid).toBe("");
    expect(woRes.edge.source_node_uuid).toBe("");
    expect(woRes.target_entity.created).toBe(true);
    expect(woRes.target_entity.uuid).not.toBe("");
    expect(woRes.edge.target_node_uuid).toBe(woRes.target_entity.uuid);
    expect(woRes.edge.created).toBe(true);
    expect(woRes.edge.uuid).not.toBe("");
    const existingVectorId = await toVectorId("tenant-alpha", "e", "ent-sec13");
    expect(woRes.vector_ids).not.toContain(existingVectorId);
    expect(woRes.vector_ids).toContain(
      await toVectorId("tenant-alpha", "e", woRes.target_entity.uuid),
    );
    expect(JSON.stringify(woRes)).not.toContain("ent-sec13");
    expect(JSON.stringify(woRes)).not.toContain(existingVectorId);

    // Same edge replayed by UUID: endpoints resolved by name stay masked; the caller-supplied
    // edge UUID and caller-supplied entity UUIDs are echoed back.
    const woReplay = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      writeOnlyAuth,
      {
        groupId: "g1",
        sourceEntity: { name: "alicesecret" },
        targetEntity: { uuid: woRes.target_entity.uuid, name: "OrgC" },
        edge: { uuid: woRes.edge.uuid, name: "ADVISES", fact: "alicesecret advises OrgC" },
      },
    );
    expect(woReplay.edge.created).toBe(false);
    expect(woReplay.edge.uuid).toBe(woRes.edge.uuid);
    expect(woReplay.source_entity.uuid).toBe("");
    expect(woReplay.edge.source_node_uuid).toBe("");
    expect(woReplay.target_entity.uuid).toBe(woRes.target_entity.uuid);
    expect(JSON.stringify(woReplay)).not.toContain("ent-sec13");

    // read+write key still receives stored summary/labels/canonical name
    const rwRes = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      readWriteAuth,
      {
        groupId: "g1",
        sourceEntity: { name: "alicesecret" },
        targetEntity: { name: "OrgD" },
        edge: { name: "ADVISES", fact: "alicesecret advises OrgD" },
      },
    );
    expect(rwRes.source_entity.name).toBe("AliceSecret");
    expect(rwRes.source_entity.labels).toEqual(["VIP"]);
    expect(rwRes.source_entity.summary).toBe("Confidential executive summary");
    expect(rwRes.source_entity.text_sha256).not.toBe("");
    expect(rwRes.source_entity.uuid).toBe("ent-sec13");
    expect(rwRes.edge.source_node_uuid).toBe("ent-sec13");

    // Re-embedding an existing entity (new summary) must not leak its vector ID either.
    const woReembed = await addTriplet(
      { db: testEnv.DB, vectorize, embedding: embeddingMock.provider },
      writeOnlyAuth,
      {
        groupId: "g1",
        sourceEntity: { name: "alicesecret", summary: "Writer-supplied summary" },
        targetEntity: { name: "OrgE" },
        edge: { name: "ADVISES", fact: "alicesecret advises OrgE" },
      },
    );
    expect(woReembed.source_entity.embedded).toBe(true);
    expect(woReembed.source_entity.uuid).toBe("");
    expect(woReembed.vector_ids).not.toContain(existingVectorId);
    expect(woReembed.vector_ids).toHaveLength(woReembed.embedded_count - 1);
  });
});
