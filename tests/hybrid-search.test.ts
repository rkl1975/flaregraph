import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "../src/ai/embeddings";
import { type AuthContext, AuthError } from "../src/auth/keys";
import {
  computeRrfScore,
  type HybridSearchFactsParams,
  searchMemoryFacts,
  searchNodes,
} from "../src/search/hybrid";
import type { AppEnv } from "../src/types/env";
import { TenantVectorizeClient, VECTOR_DIMENSIONS } from "../src/vector/client";
import { MockVectorize } from "./helpers/mock-vectorize";

const testEnv = env as unknown as AppEnv;
const NOW_ISO = "2026-12-06T00:00:00.000Z";

function makeApiKeyAuth(tenantId: string, allowedGroupIds: string[] | null = null): AuthContext {
  return {
    kind: "api_key",
    tenantId,
    keyId: `key-${tenantId}`,
    scopes: ["read", "write"],
    allowedGroupIds,
  };
}

function makeBootstrapAuth(): AuthContext {
  return {
    kind: "bootstrap",
    tenantId: "__platform__",
    keyId: "bootstrap",
    scopes: ["read", "write", "admin"],
    allowedGroupIds: null,
  };
}

function makeBasisVector(weights: Record<number, number>): number[] {
  const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  for (const [idxStr, weight] of Object.entries(weights)) {
    const idx = Number(idxStr);
    vec[idx] = weight;
  }
  let normSq = 0;
  for (const v of vec) {
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq) || 1;
  return vec.map((v) => v / norm);
}

function createDeterministicEmbeddingProvider(
  queryVectors: Record<string, number[]>,
): EmbeddingProvider {
  const fallback = makeBasisVector({ 767: 1 });
  return {
    providerName: "mock-deterministic",
    model: "mock-768",
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => {
        const mapped = queryVectors[text];
        if (mapped) {
          return [...mapped];
        }
        return [...fallback];
      });
    },
  };
}

async function seedTenant(db: D1Database, tenantId: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(tenantId, `Tenant ${tenantId}`, NOW_ISO)
    .run();
}

async function insertEntity(
  db: D1Database,
  input: {
    tenantId: string;
    uuid: string;
    groupId: string;
    name: string;
    summary: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO entities (
        tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.name,
      input.name.trim().toLowerCase(),
      '["Entity"]',
      input.summary,
      `sha-${input.uuid}`,
      NOW_ISO,
      NOW_ISO,
    )
    .run();
}

async function insertEdge(
  db: D1Database,
  input: {
    tenantId: string;
    uuid: string;
    groupId: string;
    sourceNodeUuid: string;
    targetNodeUuid: string;
    name: string;
    fact: string;
    validAt?: string | null;
    invalidAt?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO edges (
        tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
        name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.uuid,
      input.groupId,
      input.sourceNodeUuid,
      input.targetNodeUuid,
      input.name,
      input.fact,
      `sha-${input.uuid}`,
      '["ep-1"]',
      NOW_ISO,
      input.validAt ?? NOW_ISO,
      input.invalidAt ?? null,
    )
    .run();
}

describe("M3 S3.4 RRF hybrid search (searchMemoryFacts & searchNodes)", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS ?? []);
  });

  describe("computeRrfScore", () => {
    it("computes 1 / (k + rank) sums accurately with default k=60", () => {
      expect(computeRrfScore([])).toBe(0);
      expect(computeRrfScore([1])).toBeCloseTo(1 / 61, 12);
      expect(computeRrfScore([1, 2])).toBeCloseTo(1 / 61 + 1 / 62, 12);
      expect(computeRrfScore([1, 2], 10)).toBeCloseTo(1 / 11 + 1 / 12, 12);
      expect(computeRrfScore([0])).toBeCloseTo(1 / 60, 12);
      expect(() => computeRrfScore([1], -1)).toThrow(AuthError);
    });
  });

  describe("searchMemoryFacts and searchNodes core RRF fusion, filtering, and isolation", () => {
    const tenantA = "hybrid-tenant-a";
    const tenantB = "hybrid-tenant-b";
    const authA = makeApiKeyAuth(tenantA);
    const authAGroup1 = makeApiKeyAuth(tenantA, ["group-1"]);
    const authADenyAll = makeApiKeyAuth(tenantA, []);
    const authB = makeApiKeyAuth(tenantB);

    const mockVectorize = new MockVectorize();
    const vectorize = new TenantVectorizeClient(mockVectorize);

    // Orthogonal vector axes for deterministic semantic vs BM25 control
    const queryVecHybrid = makeBasisVector({ 0: 1 });
    const queryVecProximity = makeBasisVector({ 1: 1 });
    const queryVecFilter = makeBasisVector({ 2: 1 });
    const queryVecTie = makeBasisVector({ 3: 1 });
    const orthogonalVec = makeBasisVector({ 500: 1 });

    const embedding = createDeterministicEmbeddingProvider({
      phoenix: queryVecHybrid,
      proximitycheck: queryVecProximity,
      filterprobe: queryVecFilter,
      tieprobe: queryVecTie,
      capprobe: makeBasisVector({ 4: 1 }),
    });

    beforeAll(async () => {
      mockVectorize.clear();
      await seedTenant(testEnv.DB, tenantA);
      await seedTenant(testEnv.DB, tenantB);

      // Entities for Tenant A (group-1 and group-2)
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-center",
        groupId: "group-1",
        name: "Center Hub",
        summary: "Central anchor node",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-sem-only",
        groupId: "group-1",
        name: "Firebird Engine",
        summary: "Mythical solar revival architecture",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-bm25-only",
        groupId: "group-1",
        name: "Phoenix Ledger",
        summary: "Phoenix ledger stores phoenix events",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-dual",
        groupId: "group-1",
        name: "Phoenix Core",
        summary: "Core phoenix subsystem",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-group2",
        groupId: "group-2",
        name: "Phoenix Secret",
        summary: "Phoenix restricted group-2 entity",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-far",
        groupId: "group-1",
        name: "Distant Node",
        summary: "Far away node",
      });

      // Entities for proximity test (ent-center -> ent-hop1 -> ent-hop2; ent-unreached isolated)
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-hop1",
        groupId: "group-1",
        name: "Proximity One",
        summary: "proximitycheck direct neighbor",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-hop2",
        groupId: "group-1",
        name: "Proximity Two",
        summary: "proximitycheck second hop neighbor",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "ent-unreached",
        groupId: "group-1",
        name: "Proximity Isolated",
        summary: "proximitycheck disconnected node",
      });

      // Entities for tie-break test
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "node-tie-a",
        groupId: "group-1",
        name: "Alpha Tie",
        summary: "No lexical match",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "node-tie-b",
        groupId: "group-1",
        name: "Beta Tie",
        summary: "tieprobe exact lexical match",
      });

      // Tenant B entity with identical text + top vector match (must never leak to Tenant A)
      await insertEntity(testEnv.DB, {
        tenantId: tenantB,
        uuid: "b-ent-1",
        groupId: "group-1",
        name: "Phoenix Tenant B",
        summary: "Phoenix phoenix phoenix",
      });

      // Upsert entity vectors
      await vectorize.upsertRecords(tenantA, "group-1", [
        { kind: "e", uuid: "ent-sem-only", values: queryVecHybrid }, // rank 1 semantic for "phoenix"
        { kind: "e", uuid: "ent-dual", values: makeBasisVector({ 0: 0.8, 10: 0.6 }) }, // rank 2 semantic for "phoenix"
        { kind: "e", uuid: "ent-bm25-only", values: orthogonalVec }, // zero similarity for "phoenix"
        { kind: "e", uuid: "ent-hop1", values: queryVecProximity },
        { kind: "e", uuid: "ent-hop2", values: queryVecProximity },
        { kind: "e", uuid: "ent-unreached", values: queryVecProximity },
        { kind: "e", uuid: "node-tie-a", values: queryVecTie },
        { kind: "e", uuid: "node-tie-b", values: orthogonalVec },
      ]);
      await vectorize.upsertRecords(tenantA, "group-2", [
        { kind: "e", uuid: "ent-group2", values: queryVecHybrid },
      ]);
      await vectorize.upsertRecords(tenantB, "group-1", [
        { kind: "e", uuid: "b-ent-1", values: queryVecHybrid },
      ]);

      // Edges for hybrid search tests
      // 1) Semantic-only edge (no "phoenix" token in name/fact)
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-sem-only",
        groupId: "group-1",
        sourceNodeUuid: "ent-sem-only",
        targetNodeUuid: "ent-far",
        name: "POWERS",
        fact: "Firebird engine powers thermal core",
      });
      // 2) BM25-only edge (contains "phoenix", orthogonal vector)
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-bm25-only",
        groupId: "group-1",
        sourceNodeUuid: "ent-bm25-only",
        targetNodeUuid: "ent-far",
        name: "RECORDS",
        fact: "Phoenix ledger records phoenix phoenix telemetry",
      });
      // 3) Dual-match edge (contains "phoenix" AND high cosine similarity)
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-dual",
        groupId: "group-1",
        sourceNodeUuid: "ent-dual",
        targetNodeUuid: "ent-far",
        name: "HOSTS",
        fact: "Phoenix core hosts runtime",
      });
      // 4) Group-2 edge (restricted)
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-group2",
        groupId: "group-2",
        sourceNodeUuid: "ent-group2",
        targetNodeUuid: "ent-far",
        name: "SECRET_LINK",
        fact: "Phoenix secret group2 link",
      });

      // 5) Proximity edges around ent-center:
      //    ent-center --(edge-prox-hop1)--> ent-hop1 --(edge-prox-hop2)--> ent-hop2
      //    ent-unreached --(edge-prox-unreached)--> ent-far
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-prox-hop1",
        groupId: "group-1",
        sourceNodeUuid: "ent-center",
        targetNodeUuid: "ent-hop1",
        name: "NEAR_LINK",
        fact: "Direct proximitycheck edge at hop 1",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-prox-hop2",
        groupId: "group-1",
        sourceNodeUuid: "ent-hop1",
        targetNodeUuid: "ent-hop2",
        name: "NEAR_LINK",
        fact: "Indirect proximitycheck edge at hop 2",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-prox-unreached",
        groupId: "group-1",
        sourceNodeUuid: "ent-unreached",
        targetNodeUuid: "ent-far",
        name: "FAR_LINK",
        fact: "Unreached proximitycheck edge",
      });

      // 6) Filter hydration edges (Vectorize-only semantic hits with NO lexical overlap with "filterprobe"):
      //    Tests that Vectorize-only hits are filtered out in D1 by onlyActive, edgeTypes, validAt, invalidAt, or missing D1 row!
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-filt-active",
        groupId: "group-1",
        sourceNodeUuid: "ent-sem-only",
        targetNodeUuid: "ent-far",
        name: "ACTIVE_TYPE",
        fact: "Currently valid active relationship",
        validAt: "2026-06-01T00:00:00.000Z",
        invalidAt: null,
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-filt-expired",
        groupId: "group-1",
        sourceNodeUuid: "ent-sem-only",
        targetNodeUuid: "ent-far",
        name: "LEGACY_TYPE",
        fact: "Superseded historical relationship",
        validAt: "2025-01-01T00:00:00.000Z",
        invalidAt: "2026-02-01T00:00:00.000Z",
      });

      // 7) Tie-break edges: edge-tie-a (semantic rank 1 only), edge-tie-b (FTS rank 1 only)
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-tie-a",
        groupId: "group-1",
        sourceNodeUuid: "ent-sem-only",
        targetNodeUuid: "ent-far",
        name: "TIE_SEM",
        fact: "No lexical overlap here",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "edge-tie-b",
        groupId: "group-1",
        sourceNodeUuid: "ent-sem-only",
        targetNodeUuid: "ent-far",
        name: "TIE_FTS",
        fact: "tieprobe exact lexical match",
      });

      // 8) Tenant B edge
      await insertEdge(testEnv.DB, {
        tenantId: tenantB,
        uuid: "b-edge-1",
        groupId: "group-1",
        sourceNodeUuid: "b-ent-1",
        targetNodeUuid: "b-ent-1",
        name: "TENANT_B_EDGE",
        fact: "Phoenix tenant B fact",
      });

      // Upsert fact vectors
      await vectorize.upsertRecords(tenantA, "group-1", [
        { kind: "f", uuid: "edge-sem-only", values: queryVecHybrid }, // semantic rank 1
        { kind: "f", uuid: "edge-dual", values: makeBasisVector({ 0: 0.85, 10: 0.5 }) }, // semantic rank 2
        { kind: "f", uuid: "edge-bm25-only", values: orthogonalVec }, // orthogonal
        // Give edge-prox-unreached slightly higher vector similarity than hop1 & hop2 to prove proximity re-ranks
        { kind: "f", uuid: "edge-prox-unreached", values: queryVecProximity },
        { kind: "f", uuid: "edge-prox-hop2", values: makeBasisVector({ 1: 0.9, 11: 0.43 }) },
        { kind: "f", uuid: "edge-prox-hop1", values: makeBasisVector({ 1: 0.8, 11: 0.6 }) },
        // Filter probe vectors (all match queryVecFilter semantically, zero lexical match)
        { kind: "f", uuid: "edge-filt-active", values: makeBasisVector({ 2: 0.9, 12: 0.4 }) },
        { kind: "f", uuid: "edge-filt-expired", values: queryVecFilter },
        // Stale vector in Vectorize whose D1 row does not exist
        { kind: "f", uuid: "edge-stale-deleted", values: queryVecFilter },
        // Tie-break vectors
        { kind: "f", uuid: "edge-tie-a", values: queryVecTie },
        { kind: "f", uuid: "edge-tie-b", values: orthogonalVec },
      ]);
      await vectorize.upsertRecords(tenantA, "group-2", [
        { kind: "f", uuid: "edge-group2", values: queryVecHybrid },
      ]);
      await vectorize.upsertRecords(tenantB, "group-1", [
        { kind: "f", uuid: "b-edge-1", values: queryVecHybrid },
      ]);
    });

    it("combines semantic-only, BM25-only, and boosts dual-match facts via RRF", async () => {
      const facts = await searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authAGroup1, {
        query: "phoenix",
        maxFacts: 10,
      });

      expect(facts.map((f) => f.uuid)).toEqual(["edge-dual", "edge-bm25-only", "edge-sem-only"]);

      const dual = facts[0];
      const bm25Only = facts[1];
      const semOnly = facts[2];

      // edge-dual is in both lists -> strictly higher than any single-list rank 1
      expect(dual?.semanticRank).toBe(2);
      expect(dual?.ftsRank).toBe(2);
      expect(dual?.score).toBeCloseTo(1 / 62 + 1 / 62, 12);

      // edge-bm25-only is FTS rank 1 only, edge-sem-only is semantic rank 1 only -> tied score, uuid ASC
      expect(bm25Only?.ftsRank).toBe(1);
      expect(bm25Only?.semanticRank).toBeUndefined();
      expect(bm25Only?.score).toBeCloseTo(1 / 61, 12);

      expect(semOnly?.semanticRank).toBe(1);
      expect(semOnly?.ftsRank).toBeUndefined();
      expect(semOnly?.score).toBeCloseTo(1 / 61, 12);
    });

    it("combines semantic-only, BM25-only, and boosts dual-match nodes via RRF", async () => {
      const nodes = await searchNodes({ db: testEnv.DB, vectorize, embedding }, authAGroup1, {
        query: "phoenix",
        maxNodes: 10,
      });

      expect(nodes.map((n) => n.uuid)).toEqual(["ent-dual", "ent-bm25-only", "ent-sem-only"]);
      expect(nodes[0]?.semanticRank).toBe(2);
      expect(nodes[0]?.ftsRank).toBe(2);
      expect(nodes[0]?.score).toBeCloseTo(1 / 62 + 1 / 62, 12);
      expect(nodes[1]?.score).toBeCloseTo(1 / 61, 12);
      expect(nodes[2]?.score).toBeCloseTo(1 / 61, 12);
    });

    it("applies centerNodeUuid hop-distance proximity boost to re-rank facts and nodes", async () => {
      // Without centerNodeUuid: edge-prox-unreached has highest semantic similarity (rank 1)
      const withoutCenterFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "proximitycheck" },
      );
      expect(withoutCenterFacts[0]?.uuid).toBe("edge-prox-unreached");

      // With centerNodeUuid = "ent-center": hop-1 and hop-2 edges receive + 1/(60+hop) boost,
      // outranking the disconnected edge-prox-unreached despite lower semantic rank!
      const withCenterFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "proximitycheck", centerNodeUuid: "ent-center", maxHops: 2 },
      );
      expect(withCenterFacts.map((f) => f.uuid)).toEqual([
        "edge-prox-hop1",
        "edge-prox-hop2",
        "edge-prox-unreached",
      ]);
      expect(withCenterFacts[0]?.hopDistance).toBe(1);
      expect(withCenterFacts[1]?.hopDistance).toBe(2);
      expect(withCenterFacts[2]?.hopDistance).toBeUndefined();

      // Node proximity re-ranking around ent-center
      const withCenterNodes = await searchNodes(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "proximitycheck", centerNodeUuid: "ent-center", maxHops: 2 },
      );
      expect(withCenterNodes.map((n) => n.uuid)).toEqual(["ent-hop1", "ent-hop2", "ent-unreached"]);
      expect(withCenterNodes[0]?.hopDistance).toBe(1);
      expect(withCenterNodes[1]?.hopDistance).toBe(2);
      expect(withCenterNodes[2]?.hopDistance).toBeUndefined();
    });

    it("excludes Vectorize-only hits filtered out by edgeTypes, bi-temporal flags, or missing D1 rows", async () => {
      // onlyActive: true excludes edge-filt-expired (even though it is semantic rank 1!) and edge-stale-deleted
      const activeOnly = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "filterprobe", onlyActive: true },
      );
      expect(activeOnly.map((f) => f.uuid)).toEqual(["edge-filt-active"]);

      // edgeTypes filter keeps only LEGACY_TYPE
      const legacyOnly = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "filterprobe", edgeTypes: ["LEGACY_TYPE"] },
      );
      expect(legacyOnly.map((f) => f.uuid)).toEqual(["edge-filt-expired"]);

      // validAt filter excludes edges before 2026-05-01
      const sinceMay = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "filterprobe", validAt: "2026-05-01T00:00:00.000Z" },
      );
      expect(sinceMay.map((f) => f.uuid)).toEqual(["edge-filt-active"]);

      // invalidAt filter keeps only edges invalidated on/before 2026-03-01
      const invalidatedByMarch = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "filterprobe", invalidAt: "2026-03-01T00:00:00.000Z" },
      );
      expect(invalidatedByMarch.map((f) => f.uuid)).toEqual(["edge-filt-expired"]);
    });

    it("breaks exact RRF score ties deterministically by uuid ASC", async () => {
      const tiedFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "tieprobe" },
      );
      expect(tiedFacts.map((f) => f.uuid)).toEqual(["edge-tie-a", "edge-tie-b"]);
      expect(tiedFacts[0]?.score).toBe(tiedFacts[1]?.score);

      const tiedNodes = await searchNodes({ db: testEnv.DB, vectorize, embedding }, authAGroup1, {
        query: "tieprobe",
      });
      expect(tiedNodes.map((n) => n.uuid)).toEqual(["node-tie-a", "node-tie-b"]);
      expect(tiedNodes[0]?.score).toBe(tiedNodes[1]?.score);
    });

    it("enforces cross-tenant, allowedGroupIds, and bootstrap tenant isolation", async () => {
      // Tenant A unrestricted sees group-1 and group-2, never Tenant B
      const allA = await searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authA, {
        query: "phoenix",
      });
      expect(allA.some((f) => f.uuid === "edge-group2")).toBe(true);
      expect(allA.every((f) => f.tenant_id === tenantA)).toBe(true);

      // Tenant B sees only Tenant B's fact
      const onlyB = await searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authB, {
        query: "phoenix",
      });
      expect(onlyB.map((f) => f.uuid)).toEqual(["b-edge-1"]);

      // Group-restricted key cannot see group-2 or request group-2
      const restrictedA = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authAGroup1,
        { query: "phoenix" },
      );
      expect(restrictedA.some((f) => f.uuid === "edge-group2")).toBe(false);

      await expect(
        searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authAGroup1, {
          query: "phoenix",
          groupIds: ["group-2"],
        }),
      ).rejects.toThrow(AuthError);

      await expect(
        searchNodes({ db: testEnv.DB, vectorize, embedding }, authAGroup1, {
          query: "phoenix",
          groupIds: ["group-2"],
        }),
      ).rejects.toThrow(AuthError);

      // allowedGroupIds: [] denies all searches
      await expect(
        searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authADenyAll, {
          query: "phoenix",
        }),
      ).rejects.toThrow(AuthError);

      await expect(
        searchNodes({ db: testEnv.DB, vectorize, embedding }, authADenyAll, {
          query: "phoenix",
        }),
      ).rejects.toThrow(AuthError);

      // Cross-tenant override via API key fails with 403
      await expect(
        searchMemoryFacts({ db: testEnv.DB, vectorize, embedding }, authA, {
          query: "phoenix",
          tenantId: tenantB,
        }),
      ).rejects.toThrow(AuthError);

      // Bootstrap auth works with explicit target tenantId and rejects missing tenantId
      const bootstrapFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        makeBootstrapAuth(),
        { query: "phoenix", tenantId: tenantB },
      );
      expect(bootstrapFacts.map((f) => f.uuid)).toEqual(["b-edge-1"]);

      await expect(
        searchNodes({ db: testEnv.DB, vectorize, embedding }, makeBootstrapAuth(), {
          query: "phoenix",
        }),
      ).rejects.toThrow(AuthError);
    });

    it("caps results at maxFacts <= 50 and maxNodes <= 50 (default 10)", async () => {
      const tenantCap = "hybrid-tenant-cap";
      const authCap = makeApiKeyAuth(tenantCap);
      const capVec = makeBasisVector({ 4: 1 });
      await seedTenant(testEnv.DB, tenantCap);

      const entityStmts: D1PreparedStatement[] = [];
      const edgeStmts: D1PreparedStatement[] = [];
      const entityVecs: Array<{ kind: "e"; uuid: string; values: number[] }> = [];
      const edgeVecs: Array<{ kind: "f"; uuid: string; values: number[] }> = [];

      for (let i = 1; i <= 60; i++) {
        const suffix = String(i).padStart(2, "0");
        const entUuid = `cap-ent-${suffix}`;
        const edgeUuid = `cap-edge-${suffix}`;
        const isSemanticHalf = i <= 30;
        entityStmts.push(
          testEnv.DB.prepare(
            `INSERT INTO entities (
              tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            tenantCap,
            entUuid,
            "group-1",
            isSemanticHalf ? `VecOnly Node ${suffix}` : `Capprobe Node ${suffix}`,
            isSemanticHalf ? `veconly node ${suffix}` : `capprobe node ${suffix}`,
            '["Entity"]',
            isSemanticHalf ? "semantic only summary" : "capprobe summary",
            `sha-${entUuid}`,
            NOW_ISO,
            NOW_ISO,
          ),
        );
        entityVecs.push({
          kind: "e",
          uuid: entUuid,
          values: isSemanticHalf ? capVec : orthogonalVec,
        });

        edgeStmts.push(
          testEnv.DB.prepare(
            `INSERT INTO edges (
              tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
              name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          ).bind(
            tenantCap,
            edgeUuid,
            "group-1",
            "cap-ent-01",
            entUuid,
            "CAP_REL",
            isSemanticHalf ? `semantic only fact ${suffix}` : `capprobe fact ${suffix}`,
            `sha-${edgeUuid}`,
            '["ep-1"]',
            NOW_ISO,
            NOW_ISO,
          ),
        );
        edgeVecs.push({
          kind: "f",
          uuid: edgeUuid,
          values: isSemanticHalf ? capVec : orthogonalVec,
        });
      }

      for (let i = 0; i < entityStmts.length; i += 30) {
        await testEnv.DB.batch(entityStmts.slice(i, i + 30));
      }
      for (let i = 0; i < edgeStmts.length; i += 30) {
        await testEnv.DB.batch(edgeStmts.slice(i, i + 30));
      }
      await vectorize.upsertRecords(tenantCap, "group-1", entityVecs);
      await vectorize.upsertRecords(tenantCap, "group-1", edgeVecs);

      // Default cap is 10
      const defaultFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authCap,
        { query: "capprobe" },
      );
      expect(defaultFacts).toHaveLength(10);

      // Requested 100 is hard-capped at 50 (with topK=30 + limit=30, unique union <= 60, capped at 50)
      const cappedFactsInput: HybridSearchFactsParams = { query: "capprobe", maxFacts: 100 };
      const cappedFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authCap,
        cappedFactsInput,
      );
      expect(cappedFacts).toHaveLength(50);

      const cappedNodes = await searchNodes({ db: testEnv.DB, vectorize, embedding }, authCap, {
        query: "capprobe",
        maxNodes: 100,
      });
      expect(cappedNodes).toHaveLength(50);

      // Explicit small limit works
      const threeFacts = await searchMemoryFacts(
        { db: testEnv.DB, vectorize, embedding },
        authCap,
        { query: "capprobe", maxFacts: 3 },
      );
      expect(threeFacts).toHaveLength(3);
    });
  });
});
