import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { traverseGraphFromCenter } from "../../src/search/traversal";
import { makeApiKeyAuth } from "../helpers/auth";
import { ensureTestMigrations, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { insertEdge, insertEntity, SEARCH_TEST_NOW_ISO as NOW_ISO } from "./fixtures";

const testEnv = env as unknown as TestAppEnv;

describe("src/search/traversal: cycle-safe iterative BFS graph traversal", () => {
  const tenantCycle = "trav-tenant-a";
  const tenantOther = "trav-tenant-b";
  const authCycle = makeApiKeyAuth({ tenantId: tenantCycle });
  const authOther = makeApiKeyAuth({ tenantId: tenantOther });
  const authGroup1 = makeApiKeyAuth({ tenantId: tenantCycle, allowedGroupIds: ["group-1"] });

  beforeAll(async () => {
    expect(testEnv.TEST_MIGRATIONS).toBeDefined();
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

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

    // Disallowed center node group is indistinguishable from a missing node (SEC-014)
    const forbiddenCenter = await traverseGraphFromCenter(testEnv.DB, authGroup1, {
      centerNodeUuid: "n-secret",
    });
    const missingCenter = await traverseGraphFromCenter(testEnv.DB, authGroup1, {
      centerNodeUuid: "n-does-not-exist",
    });
    expect(forbiddenCenter.nodeDistances.size).toBe(0);
    expect(forbiddenCenter.edgeDistances.size).toBe(0);
    expect(forbiddenCenter).toEqual(missingCenter);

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
        ).bind(tenantDense, id, "group-1", id, id, '["Entity"]', id, `sha-${id}`, NOW_ISO, NOW_ISO),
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
