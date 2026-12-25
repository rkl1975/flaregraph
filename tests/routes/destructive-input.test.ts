import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import type { HonoAppEnv } from "../../src/middleware/auth";
import { extractDestructiveInput } from "../../src/routes/_shared";
import { createTestHarness, restRequest, type TestHarness } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const baseEnv = env as unknown as TestAppEnv;

describe("src/routes/_shared: extractDestructiveInput and destructive DELETE routes", () => {
  let harness: TestHarness;
  let adminKey = "";

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({ baseEnv });
    await seedTenant(baseEnv.DB, { id: "t-del", name: "Delete Tenant" });
    adminKey = (
      await mintTestKey(baseEnv, {
        tenantId: "t-del",
        scopes: ["read", "write", "admin"],
        allowedGroupIds: null,
      })
    ).rawKey;
  });

  it("preserves body fields, rejects malformed dry_run/confirm_token, and lets query/header override body", async () => {
    const captureApp = new Hono<HonoAppEnv>();
    captureApp.delete("/override/:uuid", async (c) => {
      const input = await extractDestructiveInput(
        c,
        { uuid: c.req.param("uuid") },
        { queryOverridesBody: true },
      );
      return c.json(input);
    });
    captureApp.delete("/default/:uuid", async (c) => {
      const input = await extractDestructiveInput(c, { uuid: c.req.param("uuid") });
      return c.json(input);
    });

    // Preserves malformed dry_run, empty confirm_token, and camelCase aliases; extra overrides body uuid
    const malformed = await captureApp.request("https://test.local/override/url-uuid", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        uuid: "body-uuid",
        dry_run: "true",
        confirm_token: "",
        dryRun: true,
        tenantId: "t-camel",
        confirmToken: "fgct_camel",
      }),
    });
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toEqual({
      uuid: "url-uuid",
      dry_run: "true",
      confirm_token: "",
      dryRun: true,
      tenantId: "t-camel",
      confirmToken: "fgct_camel",
    });

    // queryOverridesBody=true: query tenant_id, dry_run, and X-Confirm-Token override body fields
    const overridden = await captureApp.request(
      "https://test.local/override/url-uuid?tenant_id=t-query&dry_run=true",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Confirm-Token": "fgct_header",
        },
        body: JSON.stringify({
          tenant_id: "t-body",
          dry_run: false,
          confirm_token: "fgct_body",
          extraAlias: "kept",
        }),
      },
    );
    expect(overridden.status).toBe(200);
    expect(await overridden.json()).toEqual({
      uuid: "url-uuid",
      tenant_id: "t-query",
      dry_run: true,
      confirm_token: "fgct_header",
      extraAlias: "kept",
    });

    // queryOverridesBody omitted: body tenant_id wins over query tenant_id; query dry_run & header override
    const defaultMode = await captureApp.request(
      "https://test.local/default/url-uuid?tenant_id=t-query&dry_run=false",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Confirm-Token": "fgct_header",
        },
        body: JSON.stringify({
          tenant_id: "t-body",
          dry_run: true,
          confirm_token: "fgct_body",
        }),
      },
    );
    expect(defaultMode.status).toBe(200);
    expect(await defaultMode.json()).toEqual({
      uuid: "url-uuid",
      tenant_id: "t-body",
      dry_run: false,
      confirm_token: "fgct_header",
    });

    // Inlined parseBooleanQuery rejects invalid dry_run query parameter
    const errApp = new Hono<HonoAppEnv>();
    errApp.onError((err, c) => {
      if (err instanceof AuthError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      throw err;
    });
    errApp.delete("/override/:uuid", async (c) => {
      return c.json(
        await extractDestructiveInput(
          c,
          { uuid: c.req.param("uuid") },
          { queryOverridesBody: true },
        ),
      );
    });
    const invalidQuery = await errApp.request(
      "https://test.local/override/url-uuid?dry_run=maybe",
      {
        method: "DELETE",
      },
    );
    expect(invalidQuery.status).toBe(400);
    expect(await invalidQuery.json()).toEqual({
      error: "invalid_input",
      message: "dry_run query parameter must be a boolean",
    });
  });

  it("returns 400 validation_error instead of executing deletes on malformed body dry_run or empty confirm_token", async () => {
    await baseEnv.DB.batch([
      baseEnv.DB.prepare(
        `INSERT INTO episodes (
          tenant_id, uuid, group_id, name, source, content, content_sha256, reference_time, created_at
        ) VALUES ('t-del', 'ep-guard-1', 'main', 'Guard Ep', 'text', 'Body', 'sha-guard', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO entities (
          tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at
        ) VALUES ('t-del', 'e-1', 'main', 'A', 'a', '[]', '', 'h1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                 ('t-del', 'e-2', 'main', 'B', 'b', '[]', '', 'h2', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
      baseEnv.DB.prepare(
        `INSERT INTO edges (
          tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at
        ) VALUES ('t-del', 'edge-guard-1', 'main', 'e-1', 'e-2', 'LINKS', 'A links B', 'eh1', '["ep-guard-1"]', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    const dryEp = await restRequest<{ confirm_token: string }>(
      harness.app,
      harness.env,
      "/v1/episodes/ep-guard-1?dry_run=true",
      { method: "DELETE", token: adminKey },
    );
    expect(dryEp.res.status).toBe(200);

    // Malformed dry_run: "true" with a valid X-Confirm-Token MUST fail 400 validation_error and NOT delete
    const badEpDry = await restRequest<{ error: string }>(
      harness.app,
      harness.env,
      "/v1/episodes/ep-guard-1",
      {
        method: "DELETE",
        token: adminKey,
        headers: { "X-Confirm-Token": dryEp.data.confirm_token },
        body: { dry_run: "true" },
      },
    );
    expect(badEpDry.res.status).toBe(400);
    expect(badEpDry.data.error).toBe("validation_error");

    const epStillThere = await baseEnv.DB.prepare(
      "SELECT uuid FROM episodes WHERE tenant_id = 't-del' AND uuid = 'ep-guard-1'",
    ).first<{ uuid: string }>();
    expect(epStillThere?.uuid).toBe("ep-guard-1");

    // Empty confirm_token: "" without header MUST fail 400 validation_error
    const emptyEpToken = await restRequest<{ error: string }>(
      harness.app,
      harness.env,
      "/v1/episodes/ep-guard-1",
      {
        method: "DELETE",
        token: adminKey,
        body: { confirm_token: "" },
      },
    );
    expect(emptyEpToken.res.status).toBe(400);
    expect(emptyEpToken.data.error).toBe("validation_error");

    // Same protections on DELETE /v1/edges/:uuid + camelCase dryRun alias works
    const dryEdgeCamel = await restRequest<{ dry_run: true; confirm_token: string }>(
      harness.app,
      harness.env,
      "/v1/edges/edge-guard-1",
      {
        method: "DELETE",
        token: adminKey,
        body: { dryRun: true },
      },
    );
    expect(dryEdgeCamel.res.status).toBe(200);
    expect(dryEdgeCamel.data.dry_run).toBe(true);

    const badEdgeDry = await restRequest<{ error: string }>(
      harness.app,
      harness.env,
      "/v1/edges/edge-guard-1",
      {
        method: "DELETE",
        token: adminKey,
        headers: { "X-Confirm-Token": dryEdgeCamel.data.confirm_token },
        body: { dry_run: "true" },
      },
    );
    expect(badEdgeDry.res.status).toBe(400);
    expect(badEdgeDry.data.error).toBe("validation_error");

    const edgeStillThere = await baseEnv.DB.prepare(
      "SELECT uuid FROM edges WHERE tenant_id = 't-del' AND uuid = 'edge-guard-1'",
    ).first<{ uuid: string }>();
    expect(edgeStillThere?.uuid).toBe("edge-guard-1");

    // Confirm unused auth type check is not tripped; test empty confirm_token on edge too
    const emptyEdgeToken = await restRequest<{ error: string }>(
      harness.app,
      harness.env,
      "/v1/edges/edge-guard-1",
      {
        method: "DELETE",
        token: adminKey,
        body: { confirm_token: "" },
      },
    );
    expect(emptyEdgeToken.res.status).toBe(400);
    expect(emptyEdgeToken.data.error).toBe("validation_error");
  });

  it("supports query group_id/group_ids on clear, build_communities, and reembed, rejects unknown query keys, and normalizes camelCase tenant precedence", async () => {
    await baseEnv.DB.batch([
      baseEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
         VALUES ('t-del', 'e-foo', 'foo', 'Foo', 'foo', '[]', '', 'hf', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-del', 'e-bar', 'bar', 'Bar', 'bar', '[]', '', 'hb', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
                ('t-del', 'e-baz', 'baz', 'Baz', 'baz', '[]', '', 'hz', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
      ),
    ]);

    // 1. POST /v1/graph/clear?group_id=foo&dry_run=true scopes ONLY to ["foo"]
    const dryClearFoo = await restRequest<{
      confirm_token: string;
      impact: { group_ids: string[] | "all"; entities: number };
    }>(harness.app, harness.env, "/v1/graph/clear?group_id=foo&dry_run=true", {
      method: "POST",
      token: adminKey,
    });
    expect(dryClearFoo.res.status).toBe(200);
    expect(dryClearFoo.data.impact.group_ids).toEqual(["foo"]);
    expect(dryClearFoo.data.impact.entities).toBe(1);

    const execClearFoo = await restRequest<{ group_ids: string[] | "all" }>(
      harness.app,
      harness.env,
      "/v1/graph/clear?group_id=foo",
      {
        method: "POST",
        token: adminKey,
        headers: { "X-Confirm-Token": dryClearFoo.data.confirm_token },
      },
    );
    expect(execClearFoo.res.status).toBe(200);
    expect(execClearFoo.data.group_ids).toEqual(["foo"]);

    const remainingAfterFoo = await baseEnv.DB.prepare(
      "SELECT group_id FROM entities WHERE tenant_id = 't-del' ORDER BY group_id ASC",
    ).all<{ group_id: string }>();
    expect(remainingAfterFoo.results.map((r) => r.group_id)).toEqual(["bar", "baz"]);

    // 2. Comma-separated and repeated group_ids query params
    const dryComma = await restRequest<{ impact: { group_ids: string[]; entities: number } }>(
      harness.app,
      harness.env,
      "/v1/graph/clear?group_ids=bar,baz&dry_run=true",
      { method: "POST", token: adminKey },
    );
    expect(dryComma.res.status).toBe(200);
    expect(dryComma.data.impact.group_ids).toEqual(["bar", "baz"]);
    expect(dryComma.data.impact.entities).toBe(2);

    const dryRepeated = await restRequest<{ impact: { group_ids: string[]; entities: number } }>(
      harness.app,
      harness.env,
      "/v1/graph/clear?group_ids=bar&group_ids=baz&dry_run=true",
      { method: "POST", token: adminKey },
    );
    expect(dryRepeated.res.status).toBe(200);
    expect(dryRepeated.data.impact.group_ids).toEqual(["bar", "baz"]);

    // 3. Unknown query param and blank group_ids return 400 invalid_input
    for (const badPath of [
      "/v1/graph/clear?group=bar&dry_run=true",
      "/v1/graph/clear?group_ids=&dry_run=true",
      "/v1/graph/clear?group_ids=bar,&dry_run=true",
    ]) {
      const badRes = await restRequest<{ error: string }>(harness.app, harness.env, badPath, {
        method: "POST",
        token: adminKey,
      });
      expect(badRes.res.status, badPath).toBe(400);
      expect(badRes.data.error, badPath).toBe("invalid_input");
    }

    // 4. build_communities and reembed respect ?group_id=foo
    const dryComm = await restRequest<{ impact: { entities: number } }>(
      harness.app,
      harness.env,
      "/v1/communities/build?group_id=bar&dry_run=true",
      { method: "POST", token: adminKey },
    );
    expect(dryComm.res.status).toBe(200);
    expect(dryComm.data.impact.entities).toBe(1);

    const dryReembed = await restRequest<{ impact: { entities: number } }>(
      harness.app,
      { ...harness.env, FEATURE_BULK_REEMBED: "true" },
      "/v1/admin/reembed?group_id=bar&dry_run=true",
      { method: "POST", token: adminKey },
    );
    expect(dryReembed.res.status).toBe(200);
    expect(dryReembed.data.impact.entities).toBe(1);

    // 5. camelCase tenantId precedence in extractDestructiveInput
    const captureApp = new Hono<HonoAppEnv>();
    captureApp.post("/default", async (c) => c.json(await extractDestructiveInput(c)));
    captureApp.post("/override", async (c) =>
      c.json(await extractDestructiveInput(c, undefined, { queryOverridesBody: true })),
    );

    const defaultCamel = await captureApp.request("https://test.local/default?tenant_id=t-query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "t-body" }),
    });
    expect(await defaultCamel.json()).toEqual({ tenantId: "t-body" });

    const overrideCamel = await captureApp.request(
      "https://test.local/override?tenant_id=t-query",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "t-body" }),
      },
    );
    expect(await overrideCamel.json()).toEqual({ tenant_id: "t-query" });
  });
});
