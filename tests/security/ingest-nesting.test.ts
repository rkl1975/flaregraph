import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_SECRET_SCAN_DEPTH } from "../../src/security/ingest-hygiene";
import { createTestHarness, restRequest, type TestHarness } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const baseEnv = env as unknown as TestAppEnv;

function nestedArrayJson(depth: number, leaf = '"clean"'): string {
  return `${"[".repeat(depth)}${leaf}${"]".repeat(depth)}`;
}

describe("SEC-020: deeply nested JSON is rejected with a bounded 400, never a 500", () => {
  let harness: TestHarness;
  let adminKey = "";

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({ baseEnv });
    await seedTenant(baseEnv.DB, { id: "t-nest", name: "Nesting Tenant" });
    const minted = await mintTestKey(baseEnv, {
      tenantId: "t-nest",
      label: "nesting-test",
      scopes: ["read", "write", "admin"],
      allowedGroupIds: null,
    });
    adminKey = minted.rawKey;
  });

  it("rejects deeply nested episode bodies for source json and text", async () => {
    const deepBody = nestedArrayJson(10_000);
    const cases = [
      { source: "json", error: "invalid_json_episode" },
      { source: "text", error: "invalid_input" },
    ] as const;
    for (const { source, error } of cases) {
      const { res, data } = await restRequest<{ error: string }>(
        harness.app,
        harness.env,
        "/v1/episodes",
        {
          method: "POST",
          token: adminKey,
          body: { group_id: "personal", name: "Deep", source, episode_body: deepBody },
        },
      );
      expect(res.status, source).toBe(400);
      expect(data.error, source).toBe(error);
    }
  });

  it("accepts nesting at the depth limit", async () => {
    const { res } = await restRequest(harness.app, harness.env, "/v1/episodes", {
      method: "POST",
      token: adminKey,
      body: {
        group_id: "personal",
        name: "At limit",
        source: "json",
        episode_body: nestedArrayJson(MAX_SECRET_SCAN_DEPTH),
      },
    });
    expect(res.status).toBeLessThan(300);
  });

  it("rejects deeply nested import attributes before any D1 write", async () => {
    const deepAttr = JSON.parse(nestedArrayJson(3_000)) as unknown;
    const { res, data } = await restRequest<{ error: string }>(
      harness.app,
      harness.env,
      "/v1/admin/import",
      {
        method: "POST",
        token: adminKey,
        body: {
          entities: [
            {
              uuid: "99999999-9999-4999-8999-999999999991",
              group_id: "personal",
              name: "Deep Entity",
              attributes: { deep: deepAttr },
            },
          ],
        },
      },
    );
    expect(res.status).toBe(400);
    expect(data.error).toBe("invalid_input");

    const count = await baseEnv.DB.prepare(
      "SELECT COUNT(*) AS count FROM entities WHERE tenant_id = 't-nest'",
    ).first<{ count: number }>();
    expect(Number(count?.count ?? 0)).toBe(0);
  });
});
