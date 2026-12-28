import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  deleteEdgeService,
  deleteEpisodeService,
  resolveServiceDeps,
} from "../../src/services/graphiti";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createTestAIProviders } from "../helpers/ai";
import { makeApiKeyAuth } from "../helpers/auth";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";

const testEnv = env as unknown as TestAppEnv;
const tenantId = "t-confirm-binding";

function insertEpisode(uuid: string, groupId: string, contentSha: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO episodes (
      tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
    ) VALUES (?, ?, ?, 'Episode', 'text', 'content', ?, ?, ?)`,
  ).bind(tenantId, uuid, groupId, contentSha, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO);
}

function insertEntity(uuid: string, groupId: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO entities (
      tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '[]', '', 'h', ?, ?)`,
  ).bind(tenantId, uuid, groupId, uuid, uuid, DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_ISO);
}

function insertEdge(uuid: string, groupId: string, textSha: string): D1PreparedStatement {
  return testEnv.DB.prepare(
    `INSERT INTO edges (
      tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
      name, fact, text_sha256, episodes, created_at
    ) VALUES (?, ?, ?, ?, ?, 'LINKS', 'fact', ?, '[]', ?)`,
  ).bind(
    tenantId,
    uuid,
    groupId,
    `src-${groupId}`,
    `dst-${groupId}`,
    textSha,
    DEFAULT_TEST_NOW_ISO,
  );
}

function makeDeps() {
  return resolveServiceDeps(testEnv, {
    db: testEnv.DB,
    vectorize: new TenantVectorizeClient(new MockVectorize()),
    ai: createTestAIProviders(),
    nowMs: () => DEFAULT_TEST_NOW_MS,
  });
}

const auth = makeApiKeyAuth({
  tenantId,
  keyId: "key-confirm-binding",
  scopes: ["read", "write"],
  allowedGroupIds: ["group-a", "group-b"],
});

async function rowExists(table: "episodes" | "edges", uuid: string): Promise<boolean> {
  const sql =
    table === "episodes"
      ? "SELECT COUNT(*) AS count FROM episodes WHERE tenant_id = ? AND uuid = ?"
      : "SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND uuid = ?";
  const row = await testEnv.DB.prepare(sql).bind(tenantId, uuid).first<{ count: number }>();
  return Number(row?.count ?? 0) === 1;
}

describe("src/services: delete confirm tokens bind group and record version (SEC-008)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
    await seedTenant(testEnv.DB, { id: tenantId, name: "Confirm Binding Tenant" });
    await testEnv.DB.batch(
      ["group-a", "group-b"].flatMap((groupId) => [
        insertEntity(`src-${groupId}`, groupId),
        insertEntity(`dst-${groupId}`, groupId),
      ]),
    );
  });

  it("rejects a delete_episode token after the episode is replaced in another group or with new content", async () => {
    const deps = makeDeps();
    await insertEpisode("ep-1", "group-a", "sha-v1").run();

    const dryRun = await deleteEpisodeService(deps, auth, { uuid: "ep-1", dry_run: true });
    if (!("confirm_token" in dryRun)) {
      throw new Error("Expected dry_run confirm_token response");
    }

    // Same UUID recreated in another allowed group.
    await testEnv.DB.prepare("DELETE FROM episodes WHERE tenant_id = ? AND uuid = 'ep-1'")
      .bind(tenantId)
      .run();
    await insertEpisode("ep-1", "group-b", "sha-v1").run();
    await expect(
      deleteEpisodeService(deps, auth, { uuid: "ep-1", confirm_token: dryRun.confirm_token }),
    ).rejects.toMatchObject({ status: 403, code: "confirm_token_invalid" });
    expect(await rowExists("episodes", "ep-1")).toBe(true);

    // Same UUID and group but a different content version.
    const groupBDry = await deleteEpisodeService(deps, auth, { uuid: "ep-1", dry_run: true });
    if (!("confirm_token" in groupBDry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    await testEnv.DB.prepare(
      "UPDATE episodes SET content_sha256 = 'sha-v2' WHERE tenant_id = ? AND uuid = 'ep-1'",
    )
      .bind(tenantId)
      .run();
    await expect(
      deleteEpisodeService(deps, auth, { uuid: "ep-1", confirm_token: groupBDry.confirm_token }),
    ).rejects.toMatchObject({ status: 403, code: "confirm_token_invalid" });
    expect(await rowExists("episodes", "ep-1")).toBe(true);

    // A token previewed against the current record still succeeds.
    const freshDry = await deleteEpisodeService(deps, auth, { uuid: "ep-1", dry_run: true });
    if (!("confirm_token" in freshDry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    await expect(
      deleteEpisodeService(deps, auth, { uuid: "ep-1", confirm_token: freshDry.confirm_token }),
    ).resolves.toMatchObject({ deleted: true, uuid: "ep-1" });
    expect(await rowExists("episodes", "ep-1")).toBe(false);
  });

  it("rejects a delete_edge token after the edge is replaced in another group or with new text", async () => {
    const deps = makeDeps();
    await insertEdge("edge-1", "group-a", "sha-v1").run();

    const dryRun = await deleteEdgeService(deps, auth, { uuid: "edge-1", dry_run: true });
    if (!("confirm_token" in dryRun)) {
      throw new Error("Expected dry_run confirm_token response");
    }

    await testEnv.DB.prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = 'edge-1'")
      .bind(tenantId)
      .run();
    await insertEdge("edge-1", "group-b", "sha-v1").run();
    await expect(
      deleteEdgeService(deps, auth, { uuid: "edge-1", confirm_token: dryRun.confirm_token }),
    ).rejects.toMatchObject({ status: 403, code: "confirm_token_invalid" });
    expect(await rowExists("edges", "edge-1")).toBe(true);

    const groupBDry = await deleteEdgeService(deps, auth, { uuid: "edge-1", dry_run: true });
    if (!("confirm_token" in groupBDry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    await testEnv.DB.prepare(
      "UPDATE edges SET text_sha256 = 'sha-v2' WHERE tenant_id = ? AND uuid = 'edge-1'",
    )
      .bind(tenantId)
      .run();
    await expect(
      deleteEdgeService(deps, auth, { uuid: "edge-1", confirm_token: groupBDry.confirm_token }),
    ).rejects.toMatchObject({ status: 403, code: "confirm_token_invalid" });
    expect(await rowExists("edges", "edge-1")).toBe(true);

    const freshDry = await deleteEdgeService(deps, auth, { uuid: "edge-1", dry_run: true });
    if (!("confirm_token" in freshDry)) {
      throw new Error("Expected dry_run confirm_token response");
    }
    await expect(
      deleteEdgeService(deps, auth, { uuid: "edge-1", confirm_token: freshDry.confirm_token }),
    ).resolves.toMatchObject({ deleted: true, uuid: "edge-1" });
    expect(await rowExists("edges", "edge-1")).toBe(false);
  });
});
