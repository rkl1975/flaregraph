import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyCloudflareAccessJwt } from "../../src/auth/cloudflare-access";
import { createApp } from "../../src/index";
import { createLogger } from "../../src/observability/logger";
import { redactObject, redactText } from "../../src/observability/redact";
import {
  DEFAULT_TEST_NOW_ISO,
  DEFAULT_TEST_NOW_MS,
  ensureTestMigrations,
  resetAllTables,
  seedTenant,
} from "../helpers/db";
import {
  baseEnv,
  createSecurityHarness,
  generateRsaSigningPair,
  makeTestEnv,
  seedApiKey,
  signJwt,
} from "./_auth-matrix-helpers";

describe("src/middleware/auth + src/observability: security matrix (Cloudflare Access JWKS, redaction, headers)", () => {
  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("4. Cloudflare Access RS256 JWKS verification", () => {
    it("verifies valid RS256 JWTs and fails closed on every invalid or unavailable condition", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-cf",
        name: "CF Access Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const key = await seedApiKey({
        tenantId: "t-cf",
        scopes: ["read"],
        allowedGroupIds: null,
      });

      const { kid, privateKey, publicJwk } = await generateRsaSigningPair("cf-kid-1");
      const nowSec = Math.floor(DEFAULT_TEST_NOW_MS / 1000);
      const teamDomain = "my-team.cloudflareaccess.com";
      const expectedAud = "cf-access-aud-123";

      const fetchStub = vi.fn<typeof fetch>(async (input) => {
        expect(String(input)).toBe(`https://${teamDomain}/cdn-cgi/access/certs`);
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const accessEnv = makeTestEnv({
        CF_ACCESS_ENABLED: "true",
        CF_ACCESS_TEAM_DOMAIN: `https://${teamDomain}/`,
        CF_ACCESS_AUD: expectedAud,
      });

      const validJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid, typ: "JWT" },
        {
          iss: `https://${teamDomain}`,
          aud: [expectedAud],
          exp: nowSec + 300,
          nbf: nowSec - 10,
          sub: "user-123",
          email: "user@example.com",
        },
      );

      // Direct verification succeeds
      const verified = await verifyCloudflareAccessJwt(validJwt, accessEnv, {
        fetchImpl: fetchStub,
        nowSec,
      });
      expect(verified.iss).toBe(`https://${teamDomain}`);
      expect(verified.sub).toBe("user-123");

      // Middleware passes with valid Cf-Access-Jwt-Assertion + Bearer API key
      const accessHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });

      const okRes = await accessHarness.request("/v1/status", {
        headers: {
          "Cf-Access-Jwt-Assertion": validJwt,
          Authorization: `Bearer ${key.rawKey}`,
        },
      });
      expect(okRes.status).toBe(200);

      // Missing JWT -> 401
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: { Authorization: `Bearer ${key.rawKey}` },
          })
        ).status,
      ).toBe(401);

      // Wrong aud -> 401
      const wrongAudJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: "wrong-aud", exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": wrongAudJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Wrong iss -> 401
      const wrongIssJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: "https://evil.cloudflareaccess.com", aud: expectedAud, exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": wrongIssJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Expired exp (<= nowSec) -> 401
      const expiredJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": expiredJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Future nbf (> nowSec) -> 401
      const futureNbfJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec + 300, nbf: nowSec + 60 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": futureNbfJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Tampered signature -> 401
      const jwtParts = validJwt.split(".");
      const tamperedSigJwt = `${jwtParts[0]}.${jwtParts[1]}.${jwtParts[2]?.slice(0, -2)}AA`;
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": tamperedSigJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Unknown kid -> 401
      const unknownKidJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid: "unknown-kid" },
        { iss: `https://${teamDomain}`, aud: expectedAud, exp: nowSec + 300 },
      );
      expect(
        (
          await accessHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": unknownKidJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(401);

      // Missing CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD -> 503
      const misconfiguredDomainHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: "",
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await misconfiguredDomainHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      const misconfiguredAudHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: "",
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await misconfiguredAudHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      // JWKS fetch error (network rejection and HTTP 500) -> 503
      const failingFetchHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new Error("network down");
        }),
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await failingFetchHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);

      const httpErrorFetchHarness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("upstream error", { status: 502 })),
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });
      expect(
        (
          await httpErrorFetchHarness.request("/v1/status", {
            headers: {
              "Cf-Access-Jwt-Assertion": validJwt,
              Authorization: `Bearer ${key.rawKey}`,
            },
          })
        ).status,
      ).toBe(503);
    });

    it("fails closed on malformed or missing CF_ACCESS_ENABLED values and handles case/whitespace", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-cf-flag",
        name: "CF Flag Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const key = await seedApiKey({
        tenantId: "t-cf-flag",
        scopes: ["read"],
        allowedGroupIds: null,
      });

      const { kid, privateKey, publicJwk } = await generateRsaSigningPair("cf-kid-flag");
      const nowSec = Math.floor(DEFAULT_TEST_NOW_MS / 1000);
      const teamDomain = "my-team.cloudflareaccess.com";
      const expectedAud = "cf-access-aud-123";
      const fetchStub = vi.fn<typeof fetch>(async () => {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      const validJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid, typ: "JWT" },
        {
          iss: `https://${teamDomain}`,
          aud: [expectedAud],
          exp: nowSec + 300,
          nbf: nowSec - 10,
          sub: "user-123",
        },
      );

      // Missing (undefined), empty string, and unrecognized values fail closed with 503 cf_access_misconfigured
      for (const rawValue of [undefined, "", "yes"]) {
        const misconfiguredHarness = createSecurityHarness({
          envOverrides: {
            CF_ACCESS_ENABLED: rawValue,
            CF_ACCESS_TEAM_DOMAIN: teamDomain,
            CF_ACCESS_AUD: expectedAud,
          },
          fetchImpl: fetchStub,
          nowMs: () => DEFAULT_TEST_NOW_MS,
        });
        const res = await misconfiguredHarness.request("/v1/status", {
          headers: { Authorization: `Bearer ${key.rawKey}` },
        });
        expect(res.status, `CF_ACCESS_ENABLED=${JSON.stringify(rawValue)}`).toBe(503);
        const body = (await res.json()) as { error?: string };
        expect(body.error, `CF_ACCESS_ENABLED=${JSON.stringify(rawValue)}`).toBe(
          "cf_access_misconfigured",
        );
      }

      // Uppercase "TRUE" and whitespace-padded " true " enforce Access (401 without JWT, 200 with valid JWT)
      for (const enabledValue of ["TRUE", " true "]) {
        const enabledHarness = createSecurityHarness({
          envOverrides: {
            CF_ACCESS_ENABLED: enabledValue,
            CF_ACCESS_TEAM_DOMAIN: teamDomain,
            CF_ACCESS_AUD: expectedAud,
          },
          fetchImpl: fetchStub,
          nowMs: () => DEFAULT_TEST_NOW_MS,
        });
        const missingJwtRes = await enabledHarness.request("/v1/status", {
          headers: { Authorization: `Bearer ${key.rawKey}` },
        });
        expect(missingJwtRes.status, `CF_ACCESS_ENABLED=${JSON.stringify(enabledValue)}`).toBe(401);

        const validJwtRes = await enabledHarness.request("/v1/status", {
          headers: {
            "Cf-Access-Jwt-Assertion": validJwt,
            Authorization: `Bearer ${key.rawKey}`,
          },
        });
        expect(validJwtRes.status, `CF_ACCESS_ENABLED=${JSON.stringify(enabledValue)}`).toBe(200);
      }

      // Explicit "FALSE" and whitespace-padded " false " skip Access without JWT
      for (const disabledValue of ["FALSE", " false "]) {
        const disabledHarness = createSecurityHarness({
          envOverrides: {
            CF_ACCESS_ENABLED: disabledValue,
            CF_ACCESS_TEAM_DOMAIN: teamDomain,
            CF_ACCESS_AUD: expectedAud,
          },
          fetchImpl: fetchStub,
          nowMs: () => DEFAULT_TEST_NOW_MS,
        });
        const res = await disabledHarness.request("/v1/status", {
          headers: { Authorization: `Bearer ${key.rawKey}` },
        });
        expect(res.status, `CF_ACCESS_ENABLED=${JSON.stringify(disabledValue)}`).toBe(200);
      }
    });

    it("shares one JWKS cache across /v1/* and /mcp within createApp() and isolates separate createApp() instances", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-cf-iso",
        name: "CF Isolation Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const key = await seedApiKey({
        tenantId: "t-cf-iso",
        scopes: ["read"],
        allowedGroupIds: null,
      });

      const { kid, privateKey, publicJwk } = await generateRsaSigningPair("cf-kid-iso");
      const nowSec = Math.floor(DEFAULT_TEST_NOW_MS / 1000);
      const teamDomain = "my-team.cloudflareaccess.com";
      const expectedAud = "cf-access-aud-iso";

      const validJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid, typ: "JWT" },
        {
          iss: `https://${teamDomain}`,
          aud: expectedAud,
          exp: nowSec + 300,
          sub: "user-iso",
        },
      );

      const fetchApp1 = vi.fn<typeof fetch>(async () => {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      const fetchApp2 = vi.fn<typeof fetch>(async () => {
        return new Response(JSON.stringify({ keys: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const accessEnv = makeTestEnv({
        CF_ACCESS_ENABLED: "true",
        CF_ACCESS_TEAM_DOMAIN: teamDomain,
        CF_ACCESS_AUD: expectedAud,
      });

      const app1 = createApp({
        authOptions: { fetchImpl: fetchApp1, nowMs: () => DEFAULT_TEST_NOW_MS },
      });
      const app2 = createApp({
        authOptions: { fetchImpl: fetchApp2, nowMs: () => DEFAULT_TEST_NOW_MS },
      });

      const headers = {
        "Cf-Access-Jwt-Assertion": validJwt,
        Authorization: `Bearer ${key.rawKey}`,
      };

      const v1Res = await app1.fetch(
        new Request("https://example.test/v1/episodes", { headers }),
        accessEnv,
        {} as ExecutionContext,
      );
      expect(v1Res.status).toBe(200);

      const mcpRes = await app1.fetch(
        new Request("https://example.test/mcp", {
          method: "POST",
          headers: {
            ...headers,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        accessEnv,
        {} as ExecutionContext,
      );
      expect(mcpRes.status).toBe(200);
      expect(fetchApp1).toHaveBeenCalledTimes(1);

      // A separate createApp() instance does not reuse app1's cached JWKS keys
      const app2Res = await app2.fetch(
        new Request("https://example.test/v1/episodes", { headers }),
        accessEnv,
        {} as ExecutionContext,
      );
      expect(app2Res.status).toBe(401);
      expect(fetchApp2).toHaveBeenCalledTimes(1);
    });

    it("shares one JWKS cache across /v1/*, /mcp, and /mcp/* in createSecurityHarness()", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-cf-harness",
        name: "CF Harness Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const key = await seedApiKey({
        tenantId: "t-cf-harness",
        scopes: ["read"],
        allowedGroupIds: null,
      });

      const { kid, privateKey, publicJwk } = await generateRsaSigningPair("cf-kid-harness");
      const nowSec = Math.floor(DEFAULT_TEST_NOW_MS / 1000);
      const teamDomain = "my-team.cloudflareaccess.com";
      const expectedAud = "cf-access-aud-harness";

      const validJwt = await signJwt(
        privateKey,
        { alg: "RS256", kid, typ: "JWT" },
        {
          iss: `https://${teamDomain}`,
          aud: expectedAud,
          exp: nowSec + 300,
          sub: "user-harness",
        },
      );

      const fetchStub = vi.fn<typeof fetch>(async () => {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

      const harness = createSecurityHarness({
        envOverrides: {
          CF_ACCESS_ENABLED: "true",
          CF_ACCESS_TEAM_DOMAIN: teamDomain,
          CF_ACCESS_AUD: expectedAud,
        },
        fetchImpl: fetchStub,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      });

      const headers = {
        "Cf-Access-Jwt-Assertion": validJwt,
        Authorization: `Bearer ${key.rawKey}`,
      };

      expect((await harness.request("/v1/status", { headers })).status).toBe(200);
      expect((await harness.request("/mcp", { method: "POST", headers })).status).toBe(200);
      expect((await harness.request("/mcp/subpath", { method: "POST", headers })).status).toBe(404);
      expect(fetchStub).toHaveBeenCalledTimes(1);
    });
  });

  describe("6. Secret redaction & response security headers", () => {
    it("sets Cache-Control: no-store and X-Content-Type-Options: nosniff on /v1/* and /mcp for 200 and error responses", async () => {
      await seedTenant(baseEnv.DB, {
        id: "t-hdr",
        name: "Header Tenant",
        createdAt: DEFAULT_TEST_NOW_ISO,
      });
      const readKey = await seedApiKey({
        tenantId: "t-hdr",
        scopes: ["read"],
        allowedGroupIds: ["g1"],
      });
      const deniedGroupKey = await seedApiKey({
        tenantId: "t-hdr",
        scopes: ["read"],
        allowedGroupIds: [],
      });

      const { request } = createSecurityHarness({ nowMs: () => DEFAULT_TEST_NOW_MS });

      const cases: Array<{ path: string; init?: RequestInit; expectedStatus: number }> = [
        {
          path: "/v1/status",
          init: { headers: { Authorization: `Bearer ${readKey.rawKey}` } },
          expectedStatus: 200,
        },
        {
          path: "/v1/status",
          expectedStatus: 401,
        },
        {
          path: "/v1/episodes?group_id=g2",
          init: { headers: { Authorization: `Bearer ${readKey.rawKey}` } },
          expectedStatus: 403,
        },
        {
          path: "/mcp",
          init: {
            method: "POST",
            headers: { Authorization: `Bearer ${readKey.rawKey}` },
          },
          expectedStatus: 200,
        },
        {
          path: "/mcp",
          init: { method: "POST" },
          expectedStatus: 401,
        },
        {
          path: "/mcp",
          init: {
            method: "POST",
            headers: { Authorization: `Bearer ${deniedGroupKey.rawKey}` },
          },
          expectedStatus: 403,
        },
      ];

      for (const testCase of cases) {
        const res = await request(testCase.path, testCase.init);
        expect(res.status).toBe(testCase.expectedStatus);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
    });

    it("strips all secret fields and tokens in redactText, redactObject, and createLogger while preserving keyId", () => {
      const sampleKeyId = "0123456789abcdef";
      const sampleGcfKey = ["fg", sampleKeyId, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm01234"].join(
        "_",
      );
      const sampleConfirmToken = ["gcfct", "eyJlIjoxNzk2NjAwNjAwMDAwfQ"].join("_");
      const sampleJwt = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJ1c2VyIn0", "signature"].join(".");
      const dummyGoogleKey = ["AIza", "SyDummySecretValue"].join("");

      const rawText = [
        `Authorization: Bearer ${sampleGcfKey}`,
        `CF-Access-Client-Secret=cf-secret-value`,
        `Cf-Access-Jwt-Assertion=${sampleJwt}`,
        `Cookie: session=abc123; csrf=xyz`,
        `x-api-key: openai-secret-123`,
        `x-goog-api-key: gemini-secret-456`,
        `confirm_token=${sampleConfirmToken}`,
        `https://generativelanguage.googleapis.com/v1beta/models?key=${dummyGoogleKey}`,
        `inline token ${sampleGcfKey}`,
        `keyId=${sampleKeyId}`,
      ].join(" | ");

      const redactedText = redactText(rawText);
      expect(redactedText).not.toContain(sampleGcfKey);
      expect(redactedText).not.toContain("cf-secret-value");
      expect(redactedText).not.toContain(sampleJwt);
      expect(redactedText).not.toContain("session=abc123");
      expect(redactedText).not.toContain("openai-secret-123");
      expect(redactedText).not.toContain("gemini-secret-456");
      expect(redactedText).not.toContain(sampleConfirmToken);
      expect(redactedText).not.toContain(dummyGoogleKey);
      expect(redactedText).toContain("[REDACTED]");
      expect(redactedText).toContain(`keyId=${sampleKeyId}`);

      const redactedObj = redactObject({
        keyId: sampleKeyId,
        tenantId: "tenant-1",
        headers: {
          Authorization: `Bearer ${sampleGcfKey}`,
          "CF-Access-Client-Secret": "cf-secret-value",
          "Cf-Access-Jwt-Assertion": sampleJwt,
          Cookie: "session=abc123",
          "x-api-key": "openai-secret-123",
          "x-goog-api-key": "gemini-secret-456",
        },
        body: {
          confirm_token: sampleConfirmToken,
          endpoint: "https://api.example.test/embed?key=secretQueryKey",
        },
        nestedError: new Error(`Failed with ${sampleGcfKey}`),
      });

      expect(redactedObj.keyId).toBe(sampleKeyId);
      expect(redactedObj.tenantId).toBe("tenant-1");
      expect(redactedObj.headers.Authorization).toBe("[REDACTED]");
      expect(redactedObj.headers["CF-Access-Client-Secret"]).toBe("[REDACTED]");
      expect(redactedObj.headers["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
      expect(redactedObj.headers.Cookie).toBe("[REDACTED]");
      expect(redactedObj.headers["x-api-key"]).toBe("[REDACTED]");
      expect(redactedObj.headers["x-goog-api-key"]).toBe("[REDACTED]");
      expect(redactedObj.body.confirm_token).toBe("[REDACTED]");
      expect(redactedObj.body.endpoint).toBe("https://api.example.test/embed?key=[REDACTED]");
      expect((redactedObj.nestedError as unknown as { message: string }).message).not.toContain(
        sampleGcfKey,
      );

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const logger = createLogger({ keyId: sampleKeyId, tenantId: "tenant-1" });
      logger.info(`Auth check with ${sampleGcfKey}`, {
        Authorization: `Bearer ${sampleGcfKey}`,
        confirm_token: sampleConfirmToken,
        "x-goog-api-key": "gemini-secret-456",
      });
      logger.error("Failed request", {
        "CF-Access-Client-Secret": "cf-secret-value",
        "Cf-Access-Jwt-Assertion": sampleJwt,
        Cookie: "session=abc123",
        "x-api-key": "openai-secret-123",
        url: "https://example.test/?key=querySecretVal",
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledTimes(1);

      const infoLine = logSpy.mock.calls[0]?.[0] as string;
      const errLine = errSpy.mock.calls[0]?.[0] as string;

      const parsedInfo = JSON.parse(infoLine) as Record<string, unknown>;
      expect(parsedInfo.keyId).toBe(sampleKeyId);
      expect(parsedInfo.Authorization).toBe("[REDACTED]");
      expect(parsedInfo.confirm_token).toBe("[REDACTED]");
      expect(parsedInfo["x-goog-api-key"]).toBe("[REDACTED]");
      expect(infoLine).not.toContain(sampleGcfKey);
      expect(infoLine).not.toContain(sampleConfirmToken);
      expect(infoLine).not.toContain("gemini-secret-456");

      const parsedErr = JSON.parse(errLine) as Record<string, unknown>;
      expect(parsedErr.keyId).toBe(sampleKeyId);
      expect(parsedErr["CF-Access-Client-Secret"]).toBe("[REDACTED]");
      expect(parsedErr["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
      expect(parsedErr.Cookie).toBe("[REDACTED]");
      expect(parsedErr["x-api-key"]).toBe("[REDACTED]");
      expect(parsedErr.url).toBe("https://example.test/?key=[REDACTED]");
      expect(errLine).not.toContain("cf-secret-value");
      expect(errLine).not.toContain(sampleJwt);
      expect(errLine).not.toContain("session=abc123");
      expect(errLine).not.toContain("openai-secret-123");
      expect(errLine).not.toContain("querySecretVal");
    });
  });
});
