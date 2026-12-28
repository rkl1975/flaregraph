import { createMiddleware } from "hono/factory";
import {
  createJwksCache,
  type JwksCache,
  verifyCloudflareAccessJwt,
} from "../auth/cloudflare-access";
import { isApiKeyShaped, verifyApiKey } from "../auth/keys";
import { type AuthContext, AuthError } from "../auth/types";
import { sha256Bytes, timingSafeEqualBytes } from "../lib/crypto";
import type { AppEnv } from "../types/env";

export interface HonoVariables {
  auth: AuthContext;
  requestId?: string;
}

export type HonoAppEnv = {
  Bindings: AppEnv;
  Variables: HonoVariables;
};

async function verifyBootstrapAdminToken(env: AppEnv, token: string): Promise<boolean> {
  const expected = env.BOOTSTRAP_ADMIN_TOKEN;
  if (!expected) {
    throw new AuthError(503, "server_misconfigured", "BOOTSTRAP_ADMIN_TOKEN is not configured");
  }
  if (!token) {
    return false;
  }
  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Bytes(token),
    sha256Bytes(expected),
  ]);
  return timingSafeEqualBytes(providedDigest, expectedDigest);
}

/**
 * Credentials are routed by full API key shape, so a bootstrap token with that shape
 * could never authenticate as bootstrap and might collide with a tenant key id.
 */
function assertBootstrapTokenUnambiguous(configured: string | undefined): void {
  if (configured && isApiKeyShaped(configured)) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "BOOTSTRAP_ADMIN_TOKEN must not match the fg_ API key format",
    );
  }
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

function readCloudflareAccessEnabled(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new AuthError(
    503,
    "cf_access_misconfigured",
    'CF_ACCESS_ENABLED must be configured as "true" or "false"; refusing to fail open',
  );
}

export function authMiddleware(options?: {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  jwksCache?: JwksCache;
}) {
  const jwksCache = options?.jwksCache ?? createJwksCache();
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    try {
      const nowMs = options?.nowMs?.() ?? Date.now();

      if (readCloudflareAccessEnabled(c.env.CF_ACCESS_ENABLED)) {
        const accessJwt = c.req.header("Cf-Access-Jwt-Assertion") ?? "";
        await verifyCloudflareAccessJwt(accessJwt, c.env, {
          fetchImpl: options?.fetchImpl,
          nowSec: Math.floor(nowMs / 1000),
          jwksCache,
        });
      }

      const token = extractBearerToken(c.req.header("Authorization"));
      if (!token) {
        throw new AuthError(401, "unauthorized", "Missing or malformed Authorization Bearer token");
      }

      assertBootstrapTokenUnambiguous(c.env.BOOTSTRAP_ADMIN_TOKEN);

      if (!isApiKeyShaped(token)) {
        const validBootstrap = await verifyBootstrapAdminToken(c.env, token);
        if (!validBootstrap) {
          throw new AuthError(401, "unauthorized", "Invalid credentials");
        }
        c.set("auth", {
          kind: "bootstrap",
          tenantId: "__platform__",
          keyId: "bootstrap",
          scopes: ["read", "write", "admin"],
          allowedGroupIds: null,
          expiresAt: null,
        });
      } else {
        const authContext = await verifyApiKey(c.env.DB, c.env.API_KEY_PEPPER, token, nowMs);
        if (!authContext) {
          throw new AuthError(401, "unauthorized", "Invalid or expired API key");
        }
        c.set("auth", authContext);
      }
    } catch (err) {
      if (err instanceof AuthError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      throw err;
    }

    await next();
  });
}
