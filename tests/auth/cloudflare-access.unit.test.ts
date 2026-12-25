import { describe, expect, it, vi } from "vitest";
import { createJwksCache, verifyCloudflareAccessJwt } from "../../src/auth/cloudflare-access";
import type { AppEnv } from "../../src/types/env";

describe("src/auth/cloudflare-access: JWKS cooldown throttling", () => {
  it("throttles Cloudflare Access JWKS forceRefresh within 60s cooldown on unknown kid", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ keys: [{ kid: "other-kid", kty: "RSA" }] }), { status: 200 }),
    );
    const fakeHeader = btoa(JSON.stringify({ alg: "RS256", kid: "unknown-kid-1" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakePayload = btoa(
      JSON.stringify({ iss: "https://team.cloudflareaccess.com", aud: "aud1", exp: 9999999999 }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakeJwt = `${fakeHeader}.${fakePayload}.AAAA`;

    const accessEnv = {
      CF_ACCESS_ENABLED: "true",
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud1",
    } as unknown as AppEnv;

    const jwksCache = createJwksCache();
    await expect(
      verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
        fetchImpl: fetchMock,
        nowSec: 1_700_000_000,
        jwksCache,
      }),
    ).rejects.toMatchObject({ code: "cf_access_unauthorized" });
    await expect(
      verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
        fetchImpl: fetchMock,
        nowSec: 1_700_000_010,
        jwksCache,
      }),
    ).rejects.toMatchObject({ code: "cf_access_unauthorized" });

    // Only 1 JWKS fetch should have occurred within the 60s cooldown
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores non-object, null, and array entries in JWKS keys without throwing TypeError", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            keys: [null, "bad-string", 123, ["not-a-jwk"], { kid: "other-kid", kty: "RSA" }],
          }),
          { status: 200 },
        ),
    );
    const fakeHeader = btoa(JSON.stringify({ alg: "RS256", kid: "missing-kid" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakePayload = btoa(
      JSON.stringify({ iss: "https://team.cloudflareaccess.com", aud: "aud1", exp: 9999999999 }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakeJwt = `${fakeHeader}.${fakePayload}.AAAA`;

    const accessEnv = {
      CF_ACCESS_ENABLED: "true",
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud1",
    } as unknown as AppEnv;

    const jwksCache = createJwksCache();
    await expect(
      verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
        fetchImpl: fetchMock,
        nowSec: 1_700_000_000,
        jwksCache,
      }),
    ).rejects.toMatchObject({ status: 401, code: "cf_access_unauthorized" });

    expect(jwksCache.get("team.cloudflareaccess.com")?.keys).toEqual([
      { kid: "other-kid", kty: "RSA" },
    ]);
  });

  it("throws 503 cf_access_jwks_unavailable without overwriting cached keys when JWKS has no valid entries", async () => {
    const fakeHeader = btoa(JSON.stringify({ alg: "RS256", kid: "missing-kid" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakePayload = btoa(
      JSON.stringify({ iss: "https://team.cloudflareaccess.com", aud: "aud1", exp: 9999999999 }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const fakeJwt = `${fakeHeader}.${fakePayload}.AAAA`;

    const accessEnv = {
      CF_ACCESS_ENABLED: "true",
      CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud1",
    } as unknown as AppEnv;

    const existingKeys = [{ kid: "good-kid", kty: "RSA" }];
    for (const payload of [{ keys: [] }, { keys: [null, "bad"] }]) {
      const jwksCache = createJwksCache();
      jwksCache.set("team.cloudflareaccess.com", {
        keys: existingKeys,
        fetchedAtMs: 1_700_000_000_000,
      });
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));

      await expect(
        verifyCloudflareAccessJwt(fakeJwt, accessEnv, {
          fetchImpl: fetchMock,
          nowSec: 1_700_000_120,
          jwksCache,
        }),
      ).rejects.toMatchObject({ status: 503, code: "cf_access_jwks_unavailable" });

      expect(jwksCache.get("team.cloudflareaccess.com")?.keys).toEqual(existingKeys);
    }
  });
});
