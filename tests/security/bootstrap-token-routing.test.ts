import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isApiKeyShaped } from "../../src/auth/keys";
import { createTestHarness, restRequest } from "../helpers/app";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const baseEnv = env as unknown as TestAppEnv;
const TENANT_ID = "tenant-routing";

function harnessWithBootstrap(token: string) {
  return createTestHarness({ baseEnv, envOverrides: { BOOTSTRAP_ADMIN_TOKEN: token } });
}

describe("SEC-016: bootstrap vs API key routing by full key shape", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    await seedTenant(baseEnv.DB, { id: TENANT_ID });
  });

  it("classifies only the full fg_<16 hex>_<43 base64url> shape as an API key", () => {
    expect(isApiKeyShaped(`fg_${"0".repeat(16)}_${"A".repeat(43)}`)).toBe(true);
    expect(isApiKeyShaped("fg_bootstrap-operator-token")).toBe(false);
    expect(isApiKeyShaped(`fg_${"0".repeat(16)}_${"A".repeat(42)}`)).toBe(false);
    expect(isApiKeyShaped(`fg_${"G".repeat(16)}_${"A".repeat(43)}`)).toBe(false);
  });

  for (const bootstrapToken of [
    "fg_bootstrap-operator-token-32-bytes-min",
    "plain-bootstrap-operator-token-32-bytes",
  ]) {
    it(`authenticates bootstrap token ${bootstrapToken.slice(0, 6)}... with or without fg_ prefix`, async () => {
      const harness = harnessWithBootstrap(bootstrapToken);
      const created = await restRequest(harness.app, harness.env, "/v1/admin/tenants", {
        method: "POST",
        token: bootstrapToken,
        body: { id: "tenant-made-by-bootstrap", name: "Made" },
      });
      expect(created.res.status).toBe(201);

      const wrong = await restRequest(harness.app, harness.env, "/v1/admin/tenants", {
        method: "POST",
        token: `${bootstrapToken}x`,
        body: { id: "tenant-other", name: "Other" },
      });
      expect(wrong.res.status).toBe(401);
    });
  }

  it("never treats a key-shaped token as bootstrap and still verifies real API keys", async () => {
    const harness = harnessWithBootstrap("plain-bootstrap-operator-token-32-bytes");
    const key = await mintTestKey(baseEnv, { tenantId: TENANT_ID, scopes: ["read"] });

    const ok = await restRequest(harness.app, harness.env, "/v1/status", { token: key.rawKey });
    expect(ok.res.status).toBe(200);
    expect(ok.data.tenant_id).toBe(TENANT_ID);

    const unknownKey = await restRequest(harness.app, harness.env, "/v1/status", {
      token: `fg_${key.keyId}_${"Z".repeat(43)}`,
    });
    expect(unknownKey.res.status).toBe(401);
    expect(unknownKey.data.error).toBe("unauthorized");
  });

  it("fails closed when BOOTSTRAP_ADMIN_TOKEN is ambiguous with the API key shape", async () => {
    const key = await mintTestKey(baseEnv, { tenantId: TENANT_ID, scopes: ["read"] });
    // Collides with a live tenant key: must neither grant bootstrap nor silently act as the tenant key.
    const harness = harnessWithBootstrap(key.rawKey);

    for (const token of [key.rawKey, "any-other-token"]) {
      const { res, data } = await restRequest(harness.app, harness.env, "/v1/status", { token });
      expect(res.status).toBe(503);
      expect(data).toEqual({
        error: "server_misconfigured",
        message: "BOOTSTRAP_ADMIN_TOKEN must not match the fg_ API key format",
      });
    }
  });
});
