import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type AuthContext, AuthError } from "../src/auth/keys";
import { sanitizeFtsQuery, searchEdgesFts, searchEntitiesFts } from "../src/search/fts";
import { traverseGraphFromCenter } from "../src/search/traversal";
import type { AppEnv } from "../src/types/env";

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

describe("M3 S3.3 FTS5 sanitizer, BM25 search, and cycle-safe graph traversal", () => {
  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS ?? []);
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
    const authA = makeApiKeyAuth(tenantA);
    const authAGroup1 = makeApiKeyAuth(tenantA, ["group-1"]);
    const authADenyAll = makeApiKeyAuth(tenantA, []);

    beforeAll(async () => {
      await seedTenant(testEnv.DB, tenantA);
      await seedTenant(testEnv.DB, tenantB);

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
  });

  describe("Cycle-safe recursive CTE graph traversal", () => {
    const tenantCycle = "trav-tenant-a";
    const tenantOther = "trav-tenant-b";
    const authCycle = makeApiKeyAuth(tenantCycle);
    const authOther = makeApiKeyAuth(tenantOther);
    const authGroup1 = makeApiKeyAuth(tenantCycle, ["group-1"]);

    beforeAll(async () => {
      await seedTenant(testEnv.DB, tenantCycle);
      await seedTenant(testEnv.DB, tenantOther);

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
  });
});
