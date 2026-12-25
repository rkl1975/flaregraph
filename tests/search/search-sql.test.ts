import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { resolveAndInvalidateEdgeBatch } from "../../src/graph/edge-invalidation";
import { sanitizeFtsQuery, searchEdgesFts, searchEntitiesFts } from "../../src/search/fts";
import { traverseGraphFromCenter } from "../../src/search/traversal";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createMockDecisionProvider, createMockEmbeddingProvider } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";
import { makeWeightedVector } from "../helpers/vectors";
import { insertEdge, insertEntity, SEARCH_TEST_NOW_ISO as NOW_ISO } from "./fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/search/fts + src/search/traversal: FTS5 sanitizer, BM25 search, and cycle-safe graph traversal", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  describe("sanitizeFtsQuery", () => {
    it("strips FTS5 operators (OR, NOT, NEAR, AND) and dangerous syntax characters", () => {
      expect(sanitizeFtsQuery("OR NOT NEAR AND")).toBe("");
      expect(sanitizeFtsQuery('*** ::: ^^^ () "" - + {} [] \\ /')).toBe("");
      expect(sanitizeFtsQuery("   ")).toBe("");

      expect(sanitizeFtsQuery("alice OR bob NOT mallory NEAR/3 eve AND dave")).toBe(
        '"alice" OR "bob" OR "mallory" OR "3" OR "eve" OR "dave"',
      );
      expect(sanitizeFtsQuery("name:secret")).toBe('"name" OR "secret"');
      expect(sanitizeFtsQuery('foo* ^bar (baz) -qux +quux "unclosed')).toBe(
        '"foo" OR "bar" OR "baz" OR "qux" OR "quux" OR "unclosed"',
      );
      expect(sanitizeFtsQuery("___ ___alpha_1___")).toBe('"___alpha_1___"');
      expect(sanitizeFtsQuery("Café naïve_42")).toBe('"Café" OR "naïve_42"');
    });

    it("deduplicates tokens and truncates to at most 16 tokens", () => {
      const twentyTokens = Array.from({ length: 24 }, (_, idx) => `tok${idx + 1}`).join(" ");
      const sanitized = sanitizeFtsQuery(twentyTokens);
      const parts = sanitized.split(" OR ");
      expect(parts).toHaveLength(16);
      expect(parts[0]).toBe('"tok1"');
      expect(parts[15]).toBe('"tok16"');
      expect(sanitized).not.toContain('"tok17"');

      expect(sanitizeFtsQuery("alpha beta alpha gamma", 2)).toBe('"alpha" OR "beta"');
      expect(sanitizeFtsQuery(twentyTokens, 50).split(" OR ")).toHaveLength(16);
    });
  });

  describe("D1 FTS5 BM25 search & cross-tenant LIMIT starvation protection", () => {
    const tenantA = "fts-tenant-a";
    const tenantB = "fts-tenant-b";
    const authA = makeApiKeyAuth({ tenantId: tenantA });
    const authAGroup1 = makeApiKeyAuth({ tenantId: tenantA, allowedGroupIds: ["group-1"] });
    const authADenyAll = makeApiKeyAuth({ tenantId: tenantA, allowedGroupIds: [] });

    beforeAll(async () => {
      await seedTenant(testEnv.DB, { id: tenantA, createdAt: NOW_ISO });
      await seedTenant(testEnv.DB, { id: tenantB, createdAt: NOW_ISO });

      // Tenant B: 10 highly relevant matching entities + edges with repeated "quantum"
      for (let i = 1; i <= 10; i++) {
        await insertEntity(testEnv.DB, {
          tenantId: tenantB,
          uuid: `b-ent-${i}`,
          groupId: "group-1",
          name: `Quantum Engine ${i}`,
          summary: "Quantum quantum quantum compute cluster",
        });
      }

      for (let i = 1; i <= 10; i++) {
        await insertEdge(testEnv.DB, {
          tenantId: tenantB,
          uuid: `b-edge-${i}`,
          groupId: "group-1",
          sourceNodeUuid: "b-ent-1",
          targetNodeUuid: `b-ent-${i}`,
          name: "USES_QUANTUM",
          fact: `Quantum quantum quantum link ${i}`,
        });
      }

      // Tenant A: 1 matching entity in group-1, 1 matching entity in group-2
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "a-ent-1",
        groupId: "group-1",
        name: "Alice Quantum Lab",
        summary: "Researches quantum cryptography",
      });
      await insertEntity(testEnv.DB, {
        tenantId: tenantA,
        uuid: "a-ent-2",
        groupId: "group-2",
        name: "Secret Project",
        summary: "Quantum internal roadmap",
      });

      // Tenant A edges: active, invalidated, and typed
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "a-edge-active",
        groupId: "group-1",
        sourceNodeUuid: "a-ent-1",
        targetNodeUuid: "a-ent-2",
        name: "FUNDS",
        fact: "Alice Quantum Lab funds research",
        validAt: "2026-06-01T00:00:00.000Z",
        invalidAt: null,
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "a-edge-inactive",
        groupId: "group-1",
        sourceNodeUuid: "a-ent-1",
        targetNodeUuid: "a-ent-2",
        name: "LEGACY_FUNDS",
        fact: "Alice Quantum Lab previously funded legacy work",
        validAt: "2025-01-01T00:00:00.000Z",
        invalidAt: "2026-01-15T00:00:00.000Z",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantA,
        uuid: "a-edge-offset-valid",
        groupId: "group-1",
        sourceNodeUuid: "a-ent-1",
        targetNodeUuid: "a-ent-2",
        name: "OFFSET_FUNDS",
        fact: "offsetchronology funding stored with a timezone offset",
        validAt: "2026-06-01T10:00:00+02:00",
        invalidAt: null,
      });
    });

    it("prevents cross-tenant LIMIT 1 starvation on entities_fts and edges_fts", async () => {
      const entityHits = await searchEntitiesFts(testEnv.DB, authA, {
        query: "quantum",
        limit: 1,
      });
      expect(entityHits).toHaveLength(1);
      expect(entityHits[0]?.tenant_id).toBe(tenantA);
      expect(["a-ent-1", "a-ent-2"]).toContain(entityHits[0]?.uuid);

      const edgeHits = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        limit: 1,
      });
      expect(edgeHits).toHaveLength(1);
      expect(edgeHits[0]?.tenant_id).toBe(tenantA);
      expect(["a-edge-active", "a-edge-inactive"]).toContain(edgeHits[0]?.uuid);
    });

    it("executes hostile FTS5 operator injection inputs safely without SQL errors", async () => {
      const hostileHits = await searchEntitiesFts(testEnv.DB, authA, {
        query: 'quantum OR NOT NEAR/5 name:secret * ^ (alice) "unclosed',
        limit: 10,
      });
      expect(hostileHits.length).toBeGreaterThanOrEqual(1);
      expect(hostileHits.every((row) => row.tenant_id === tenantA)).toBe(true);

      const emptyHits = await searchEdgesFts(testEnv.DB, authA, {
        query: "OR NOT NEAR * ^ :::",
      });
      expect(emptyHits).toEqual([]);
    });

    it("enforces allowedGroupIds and edgeTypes / bi-temporal filters", async () => {
      const group1Entities = await searchEntitiesFts(testEnv.DB, authAGroup1, {
        query: "quantum",
      });
      expect(group1Entities.map((r) => r.uuid)).toEqual(["a-ent-1"]);

      await expect(
        searchEntitiesFts(testEnv.DB, authAGroup1, {
          query: "quantum",
          groupIds: ["group-2"],
        }),
      ).rejects.toThrow(AuthError);

      await expect(
        searchEdgesFts(testEnv.DB, authADenyAll, {
          query: "quantum",
        }),
      ).rejects.toThrow(AuthError);

      const activeOnly = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        onlyActive: true,
      });
      expect(activeOnly.map((r) => r.uuid)).toEqual(["a-edge-active"]);

      const legacyType = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        edgeTypes: ["LEGACY_FUNDS"],
      });
      expect(legacyType.map((r) => r.uuid)).toEqual(["a-edge-inactive"]);

      const sinceJune = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        validAt: "2026-05-01T00:00:00.000Z",
      });
      expect(sinceJune.map((r) => r.uuid)).toEqual(["a-edge-active"]);

      const invalidatedByFeb = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        invalidAt: "2026-02-01T00:00:00.000Z",
      });
      expect(invalidatedByFeb.map((r) => r.uuid)).toEqual(["a-edge-inactive"]);
    });

    it("compares bi-temporal filters as instants when inputs use timezone offsets", async () => {
      const sinceInstant = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        validAt: "2026-06-01T02:00:00+03:00",
      });
      expect(sinceInstant.map((r) => r.uuid)).toEqual(["a-edge-active"]);

      const basicOffsetAtSameInstant = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        validAt: "2026-06-01T03:00:00+0300",
      });
      expect(basicOffsetAtSameInstant.map((r) => r.uuid)).toEqual(["a-edge-active"]);

      const invalidatedByInstant = await searchEdgesFts(testEnv.DB, authA, {
        query: "quantum",
        invalidAt: "2026-01-14T23:30:00-02:00",
      });
      expect(invalidatedByInstant.map((r) => r.uuid)).toEqual(["a-edge-inactive"]);

      const offsetStoredBeforeFilter = await searchEdgesFts(testEnv.DB, authA, {
        query: "offsetchronology",
        validAt: "2026-06-01T09:00:00.000Z",
      });
      expect(offsetStoredBeforeFilter).toEqual([]);
    });
  });

  describe("Cycle-safe iterative BFS graph traversal", () => {
    const tenantCycle = "trav-tenant-a";
    const tenantOther = "trav-tenant-b";
    const authCycle = makeApiKeyAuth({ tenantId: tenantCycle });
    const authOther = makeApiKeyAuth({ tenantId: tenantOther });
    const authGroup1 = makeApiKeyAuth({ tenantId: tenantCycle, allowedGroupIds: ["group-1"] });

    beforeAll(async () => {
      await seedTenant(testEnv.DB, { id: tenantCycle, createdAt: NOW_ISO });
      await seedTenant(testEnv.DB, { id: tenantOther, createdAt: NOW_ISO });

      // Cycle: A -> B -> C -> A (all in group-1)
      for (const id of ["cyc-a", "cyc-b", "cyc-c"]) {
        await insertEntity(testEnv.DB, {
          tenantId: tenantCycle,
          uuid: id,
          groupId: "group-1",
          name: id,
          summary: id,
        });
      }
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-ab",
        groupId: "group-1",
        sourceNodeUuid: "cyc-a",
        targetNodeUuid: "cyc-b",
        name: "LINKS",
        fact: "A to B",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-bc",
        groupId: "group-1",
        sourceNodeUuid: "cyc-b",
        targetNodeUuid: "cyc-c",
        name: "LINKS",
        fact: "B to C",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-ca",
        groupId: "group-1",
        sourceNodeUuid: "cyc-c",
        targetNodeUuid: "cyc-a",
        name: "LINKS",
        fact: "C to A",
      });

      // Chain for hop-cap testing: n0 -> n1 -> n2 -> n3 -> n4 (in group-1)
      // Plus an invalidated branch n0 -> n-old and a disallowed group branch n0 -> n-secret
      for (const id of ["n0", "n1", "n2", "n3", "n4", "n-old"]) {
        await insertEntity(testEnv.DB, {
          tenantId: tenantCycle,
          uuid: id,
          groupId: "group-1",
          name: id,
          summary: id,
        });
      }
      await insertEntity(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "n-secret",
        groupId: "group-secret",
        name: "n-secret",
        summary: "secret",
      });

      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-01",
        groupId: "group-1",
        sourceNodeUuid: "n0",
        targetNodeUuid: "n1",
        name: "STEP",
        fact: "0 to 1",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-12",
        groupId: "group-1",
        sourceNodeUuid: "n1",
        targetNodeUuid: "n2",
        name: "STEP",
        fact: "1 to 2",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-23",
        groupId: "group-1",
        sourceNodeUuid: "n2",
        targetNodeUuid: "n3",
        name: "STEP",
        fact: "2 to 3",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-34",
        groupId: "group-1",
        sourceNodeUuid: "n3",
        targetNodeUuid: "n4",
        name: "STEP",
        fact: "3 to 4",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-old",
        groupId: "group-1",
        sourceNodeUuid: "n0",
        targetNodeUuid: "n-old",
        name: "OLD_STEP",
        fact: "0 to old",
        invalidAt: "2026-02-01T00:00:00.000Z",
      });
      await insertEdge(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "e-secret",
        groupId: "group-secret",
        sourceNodeUuid: "n0",
        targetNodeUuid: "n-secret",
        name: "SECRET_STEP",
        fact: "0 to secret",
      });

      // High-fanout star graph for maxVisited: 200 test (210 leaf nodes)
      await insertEntity(testEnv.DB, {
        tenantId: tenantCycle,
        uuid: "hub",
        groupId: "group-fanout",
        name: "Hub",
        summary: "Center hub",
      });
      const fanoutStatements: D1PreparedStatement[] = [];
      for (let i = 1; i <= 210; i++) {
        const leafId = `leaf-${String(i).padStart(3, "0")}`;
        fanoutStatements.push(
          testEnv.DB.prepare(
            `INSERT INTO entities (
              tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            tenantCycle,
            leafId,
            "group-fanout",
            leafId,
            leafId,
            '["Entity"]',
            leafId,
            `sha-${leafId}`,
            NOW_ISO,
            NOW_ISO,
          ),
        );
      }
      for (let i = 0; i < fanoutStatements.length; i += 50) {
        await testEnv.DB.batch(fanoutStatements.slice(i, i + 50));
      }

      const edgeStatements: D1PreparedStatement[] = [];
      for (let i = 1; i <= 210; i++) {
        const leafId = `leaf-${String(i).padStart(3, "0")}`;
        const edgeId = `e-hub-${String(i).padStart(3, "0")}`;
        edgeStatements.push(
          testEnv.DB.prepare(
            `INSERT INTO edges (
              tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
              name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          ).bind(
            tenantCycle,
            edgeId,
            "group-fanout",
            "hub",
            leafId,
            "FANOUT",
            `hub to ${leafId}`,
            `sha-${edgeId}`,
            '["ep-1"]',
            NOW_ISO,
            NOW_ISO,
          ),
        );
      }
      for (let i = 0; i < edgeStatements.length; i += 50) {
        await testEnv.DB.batch(edgeStatements.slice(i, i + 50));
      }

      // Tenant B node
      await insertEntity(testEnv.DB, {
        tenantId: tenantOther,
        uuid: "other-node",
        groupId: "group-1",
        name: "Other",
        summary: "Tenant B",
      });
    });

    it("terminates cleanly on cyclic A -> B -> C -> A with exact undirected hop distances", async () => {
      const res = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "cyc-a",
        maxHops: 3,
      });

      expect(Array.from(res.nodeDistances.entries())).toEqual([
        ["cyc-a", 0],
        ["cyc-b", 1],
        ["cyc-c", 1],
      ]);
      expect(res.edgeDistances.get("e-ab")).toBe(1);
      expect(res.edgeDistances.get("e-ca")).toBe(1);
      expect(res.edgeDistances.get("e-bc")).toBe(2);
    });

    it("enforces default 2-hop traversal and hard cap of 3 hops even when maxHops: 10", async () => {
      const defaultRes = await traverseGraphFromCenter(testEnv.DB, authGroup1, {
        centerNodeUuid: "n0",
        onlyActive: true,
      });
      expect(defaultRes.nodeDistances.get("n0")).toBe(0);
      expect(defaultRes.nodeDistances.get("n1")).toBe(1);
      expect(defaultRes.nodeDistances.get("n2")).toBe(2);
      expect(defaultRes.nodeDistances.has("n3")).toBe(false);
      expect(defaultRes.nodeDistances.has("n4")).toBe(false);

      const cappedRes = await traverseGraphFromCenter(testEnv.DB, authGroup1, {
        centerNodeUuid: "n0",
        maxHops: 10,
        onlyActive: true,
      });
      expect(cappedRes.nodeDistances.get("n0")).toBe(0);
      expect(cappedRes.nodeDistances.get("n1")).toBe(1);
      expect(cappedRes.nodeDistances.get("n2")).toBe(2);
      expect(cappedRes.nodeDistances.get("n3")).toBe(3);
      expect(cappedRes.nodeDistances.has("n4")).toBe(false);
    });

    it("respects onlyActive, edgeTypes, and maxVisited cap of 200", async () => {
      const activeRes = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "n0",
        onlyActive: true,
      });
      expect(activeRes.nodeDistances.has("n-old")).toBe(false);
      expect(activeRes.edgeDistances.has("e-old")).toBe(false);

      const allRes = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "n0",
        onlyActive: false,
      });
      expect(allRes.nodeDistances.get("n-old")).toBe(1);
      expect(allRes.edgeDistances.get("e-old")).toBe(1);

      const typedRes = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "n0",
        edgeTypes: ["OLD_STEP"],
      });
      expect(Array.from(typedRes.nodeDistances.keys()).sort()).toEqual(["n-old", "n0"]);

      const fanoutRes = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "hub",
        maxVisited: 500,
      });
      expect(fanoutRes.edgeDistances.size).toBe(200);
      expect(fanoutRes.nodeDistances.size).toBe(201);
    });

    it("enforces tenant and group isolation on centerNodeUuid and edges", async () => {
      // Cross-tenant center node returns empty maps (never leaks Tenant A's graph to Tenant B)
      const crossTenant = await traverseGraphFromCenter(testEnv.DB, authOther, {
        centerNodeUuid: "cyc-a",
      });
      expect(crossTenant.nodeDistances.size).toBe(0);
      expect(crossTenant.edgeDistances.size).toBe(0);

      // Disallowed center node group throws 403
      await expect(
        traverseGraphFromCenter(testEnv.DB, authGroup1, {
          centerNodeUuid: "n-secret",
        }),
      ).rejects.toThrow(AuthError);

      // Disallowed edge group is never traversed from an allowed center node
      const groupScoped = await traverseGraphFromCenter(testEnv.DB, authGroup1, {
        centerNodeUuid: "n0",
        maxHops: 2,
      });
      expect(groupScoped.nodeDistances.has("n-secret")).toBe(false);
      expect(groupScoped.edgeDistances.has("e-secret")).toBe(false);
    });

    it("handles 50 group_ids + 50 edge_types simultaneously without D1 100-param overflow", async () => {
      const fiftyGroups = Array.from({ length: 50 }, (_, idx) =>
        idx === 0 ? "group-1" : `extra-group-${idx}`,
      );
      const fiftyEdgeTypes = Array.from({ length: 50 }, (_, idx) =>
        idx === 0 ? "LINKS" : idx === 1 ? "FUNDS" : `EXTRA_EDGE_TYPE_${idx}`,
      );

      // FTS entity search with 50 groupIds
      const entityHits = await searchEntitiesFts(testEnv.DB, authCycle, {
        query: "cyc",
        groupIds: fiftyGroups,
      });
      expect(entityHits.some((row) => row.uuid === "cyc-a")).toBe(true);

      // FTS edge search with 50 groupIds + 50 edgeTypes simultaneously (>100 raw placeholders)
      const edgeHits = await searchEdgesFts(testEnv.DB, authCycle, {
        query: "LINKS",
        groupIds: fiftyGroups,
        edgeTypes: fiftyEdgeTypes,
      });
      expect(edgeHits.map((row) => row.uuid).sort()).toEqual(["e-ab", "e-bc", "e-ca"]);

      // Traversal with 50 groupIds + 50 edgeTypes simultaneously
      const travRes = await traverseGraphFromCenter(testEnv.DB, authCycle, {
        centerNodeUuid: "cyc-a",
        groupIds: fiftyGroups,
        edgeTypes: fiftyEdgeTypes,
        maxHops: 2,
      });
      expect(Array.from(travRes.nodeDistances.entries())).toEqual([
        ["cyc-a", 0],
        ["cyc-b", 1],
        ["cyc-c", 1],
      ]);
      expect(travRes.edgeDistances.get("e-bc")).toBe(2);

      // Edge invalidation active-edge lookup with >= 50 unique entity UUIDs (previously 102 bound params)
      const tenantBulk = "bulk-invalidation-tenant";
      await seedTenant(testEnv.DB, { id: tenantBulk, createdAt: NOW_ISO });
      const entityStmts: D1PreparedStatement[] = [];
      const nameToUuid: Record<string, string> = {};
      for (let i = 0; i < 54; i++) {
        const name = `bulk-ent-${String(i).padStart(2, "0")}`;
        const uuid = `bulk-uuid-${String(i).padStart(2, "0")}`;
        nameToUuid[name] = uuid;
        entityStmts.push(
          testEnv.DB.prepare(
            `INSERT INTO entities (
              tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            tenantBulk,
            uuid,
            "group-1",
            name,
            name,
            '["Entity"]',
            name,
            `sha-${uuid}`,
            NOW_ISO,
            NOW_ISO,
          ),
        );
      }
      await testEnv.DB.batch(entityStmts);
      await testEnv.DB.prepare(
        `INSERT INTO episodes (
          tenant_id, uuid, group_id, name, source, source_description, content, content_sha256,
          reference_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          tenantBulk,
          "ep-bulk-54",
          "group-1",
          "bulk-54",
          "text",
          "test",
          "bulk test",
          "sha-ep-bulk-54",
          NOW_ISO,
          NOW_ISO,
        )
        .run();

      const facts = Array.from({ length: 27 }, (_, idx) => ({
        name: "CONNECTS",
        fact: `Connects bulk entity ${idx * 2} to ${idx * 2 + 1}`,
        source_entity_name: `bulk-ent-${String(idx * 2).padStart(2, "0")}`,
        target_entity_name: `bulk-ent-${String(idx * 2 + 1).padStart(2, "0")}`,
      }));

      const invResult = await resolveAndInvalidateEdgeBatch(
        {
          db: testEnv.DB,
          vectorize: new TenantVectorizeClient(new MockVectorize()),
          embedding: createMockEmbeddingProvider({
            fallbackVector: makeWeightedVector({ 7: 1 }),
          }),
          decision: createMockDecisionProvider({
            defaultYesNo: { answer: false, confidence: 1, yesProbability: 0 },
          }),
        },
        {
          tenantId: tenantBulk,
          groupId: "group-1",
          episodeUuid: "ep-bulk-54",
          referenceTime: NOW_ISO,
          facts,
          nameToUuid,
          nowIso: NOW_ISO,
        },
      );
      expect(invResult.edgeUuids).toHaveLength(27);
    });

    it("discovers hop-2 targets in a dense K_12 clique without path-explosion and truncates deterministically", async () => {
      const tenantDense = "trav-tenant-dense";
      const authDense = makeApiKeyAuth({ tenantId: tenantDense });
      await seedTenant(testEnv.DB, { id: tenantDense, createdAt: NOW_ISO });

      const entityStmts: D1PreparedStatement[] = [];
      for (let i = 0; i < 12; i++) {
        const id = `k-${String(i).padStart(2, "0")}`;
        entityStmts.push(
          testEnv.DB.prepare(
            `INSERT INTO entities (
              tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            tenantDense,
            id,
            "group-1",
            id,
            id,
            '["Entity"]',
            id,
            `sha-${id}`,
            NOW_ISO,
            NOW_ISO,
          ),
        );
      }
      entityStmts.push(
        testEnv.DB.prepare(
          `INSERT INTO entities (
            tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          tenantDense,
          "target-hop2",
          "group-1",
          "target-hop2",
          "target-hop2",
          '["Entity"]',
          "hop 2 target",
          "sha-target-hop2",
          NOW_ISO,
          NOW_ISO,
        ),
      );
      await testEnv.DB.batch(entityStmts);

      // Complete K_12 clique (66 undirected edges) + 1 edge from k-01 to target-hop2
      const edgeStmts: D1PreparedStatement[] = [];
      for (let i = 0; i < 12; i++) {
        for (let j = i + 1; j < 12; j++) {
          const src = `k-${String(i).padStart(2, "0")}`;
          const dst = `k-${String(j).padStart(2, "0")}`;
          const edgeId = `e-${src}-${dst}`;
          edgeStmts.push(
            testEnv.DB.prepare(
              `INSERT INTO edges (
                tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
                name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
            ).bind(
              tenantDense,
              edgeId,
              "group-1",
              src,
              dst,
              "CLIQUE",
              `${src} to ${dst}`,
              `sha-${edgeId}`,
              '["ep-1"]',
              NOW_ISO,
              NOW_ISO,
            ),
          );
        }
      }
      edgeStmts.push(
        testEnv.DB.prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
            name, fact, text_sha256, episodes, created_at, valid_at, invalid_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).bind(
          tenantDense,
          "e-target-hop2",
          "group-1",
          "k-01",
          "target-hop2",
          "CLIQUE",
          "k-01 to target-hop2",
          "sha-e-target-hop2",
          '["ep-1"]',
          NOW_ISO,
          NOW_ISO,
        ),
      );
      for (let i = 0; i < edgeStmts.length; i += 40) {
        await testEnv.DB.batch(edgeStmts.slice(i, i + 40));
      }

      const fullRes = await traverseGraphFromCenter(testEnv.DB, authDense, {
        centerNodeUuid: "k-00",
        maxHops: 2,
      });
      expect(fullRes.nodeDistances.get("k-00")).toBe(0);
      expect(fullRes.nodeDistances.get("k-01")).toBe(1);
      expect(fullRes.nodeDistances.get("target-hop2")).toBe(2);
      expect(fullRes.edgeDistances.get("e-target-hop2")).toBe(2);
      expect(fullRes.edgeDistances.size).toBe(67);
      expect(Array.from(fullRes.nodeDistances.keys())).toEqual([
        "k-00",
        "k-01",
        "k-02",
        "k-03",
        "k-04",
        "k-05",
        "k-06",
        "k-07",
        "k-08",
        "k-09",
        "k-10",
        "k-11",
        "target-hop2",
      ]);

      // Deterministic truncation at maxVisited across hops and when capped on hop 1
      const truncated15A = await traverseGraphFromCenter(testEnv.DB, authDense, {
        centerNodeUuid: "k-00",
        maxHops: 3,
        maxVisited: 15,
      });
      const truncated15B = await traverseGraphFromCenter(testEnv.DB, authDense, {
        centerNodeUuid: "k-00",
        maxHops: 3,
        maxVisited: 15,
      });
      expect(truncated15A.edgeDistances.size).toBe(15);
      expect(Array.from(truncated15A.edgeDistances.entries())).toEqual(
        Array.from(truncated15B.edgeDistances.entries()),
      );
      expect(Array.from(truncated15A.nodeDistances.entries())).toEqual(
        Array.from(truncated15B.nodeDistances.entries()),
      );

      const truncatedHop1 = await traverseGraphFromCenter(testEnv.DB, authDense, {
        centerNodeUuid: "k-00",
        maxHops: 3,
        maxVisited: 5,
      });
      expect(truncatedHop1.edgeDistances.size).toBe(5);
      expect(truncatedHop1.nodeDistances.size).toBe(6);
    });
  });
});
