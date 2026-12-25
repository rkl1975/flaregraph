import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { searchEdgesFts, searchEntitiesFts } from "../../src/search/fts";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { insertEdge, insertEntity, SEARCH_TEST_NOW_ISO as NOW_ISO } from "./fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/search/fts: D1 FTS5 BM25 search & cross-tenant LIMIT starvation protection", () => {
  const tenantA = "fts-tenant-a";
  const tenantB = "fts-tenant-b";
  const authA = makeApiKeyAuth({ tenantId: tenantA });
  const authAGroup1 = makeApiKeyAuth({ tenantId: tenantA, allowedGroupIds: ["group-1"] });
  const authADenyAll = makeApiKeyAuth({ tenantId: tenantA, allowedGroupIds: [] });

  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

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

  it("handles 50 group_ids + 50 edge_types simultaneously without D1 100-param overflow", async () => {
    const fiftyGroups = Array.from({ length: 50 }, (_, idx) =>
      idx === 0 ? "group-1" : `extra-group-${idx}`,
    );
    const fiftyEdgeTypes = Array.from({ length: 50 }, (_, idx) =>
      idx === 0 ? "FUNDS" : idx === 1 ? "LEGACY_FUNDS" : `EXTRA_EDGE_TYPE_${idx}`,
    );

    // FTS entity search with 50 groupIds
    const entityHits = await searchEntitiesFts(testEnv.DB, authA, {
      query: "quantum",
      groupIds: fiftyGroups,
    });
    expect(entityHits.some((row) => row.uuid === "a-ent-1")).toBe(true);

    // FTS edge search with 50 groupIds + 50 edgeTypes simultaneously (>100 raw placeholders)
    const edgeHits = await searchEdgesFts(testEnv.DB, authA, {
      query: "quantum",
      groupIds: fiftyGroups,
      edgeTypes: fiftyEdgeTypes,
    });
    expect(edgeHits.map((row) => row.uuid).sort()).toEqual(["a-edge-active", "a-edge-inactive"]);
  });
});
