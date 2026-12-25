import { createMiddleware } from "hono/factory";
import { verifyApiKey } from "../auth/keys";
import { type AuthContext, AuthError } from "../auth/scopes";
import { sha256Bytes, timingSafeEqualBytes } from "../lib/crypto";
import type { AppEnv } from "../types/env";

export {
  assertCanMintKey,
  requireBootstrapAdmin,
  requireScope,
  requireScopes,
} from "../auth/scopes";

export interface HonoVariables {
  auth: AuthContext;
  requestId?: string;
}

export type HonoAppEnv = {
  Bindings: AppEnv;
  Variables: HonoVariables;
};

export interface VerifiedAccessClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  sub?: string;
  email?: string;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface CachedJwks {
  keys: AccessJwk[];
  fetchedAtMs: number;
}

export interface JwksCache {
  get(domain: string): CachedJwks | undefined;
  set(domain: string, entry: CachedJwks): void;
}

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function createJwksCache(): JwksCache {
  const entries = new Map<string, CachedJwks>();
  return {
    get(domain) {
      return entries.get(domain);
    },
    set(domain, entry) {
      entries.set(domain, entry);
    },
  };
}

function normalizeTeamDomain(rawDomain: string | undefined): string {
  if (!rawDomain) {
    return "";
  }
  return rawDomain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function decodeBase64UrlToBytes(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  const paddedLength = Math.ceil(segment.length / 4) * 4;
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/").padEnd(paddedLength, "=");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlToBytes(segment);
  if (!bytes) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const JWKS_FORCE_REFRESH_COOLDOWN_MS = 60_000;

async function fetchJwksForDomain(
  domain: string,
  fetchImpl: typeof fetch,
  nowMs: number,
  forceRefresh: boolean,
  jwksCache: JwksCache,
): Promise<AccessJwk[]> {
  const cached = jwksCache.get(domain);
  if (cached) {
    const ageMs = nowMs - cached.fetchedAtMs;
    if (!forceRefresh && ageMs < JWKS_CACHE_TTL_MS) {
      return cached.keys;
    }
    if (forceRefresh && ageMs < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
      return cached.keys;
    }
  }

  const jwksUrl = `https://${domain}/cdn-cgi/access/certs`;
  let response: Response;
  try {
    response = await fetchImpl(jwksUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  } catch {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      "Failed to fetch Cloudflare Access JWKS",
    );
  }

  if (!response.ok) {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      `Cloudflare Access JWKS returned HTTP ${response.status}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      "Cloudflare Access JWKS returned invalid JSON",
    );
  }

  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { keys?: unknown }).keys)
  ) {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      "Cloudflare Access JWKS payload is missing keys",
    );
  }

  const keys = (body as { keys: AccessJwk[] }).keys;
  jwksCache.set(domain, { keys, fetchedAtMs: nowMs });
  return keys;
}

function audienceMatches(claimAud: unknown, expectedAud: string): boolean {
  if (typeof claimAud === "string") {
    return claimAud === expectedAud;
  }
  if (Array.isArray(claimAud)) {
    return claimAud.some((item) => typeof item === "string" && item === expectedAud);
  }
  return false;
}

export async function verifyCloudflareAccessJwt(
  jwt: string,
  env: AppEnv,
  options?: { fetchImpl?: typeof fetch; nowSec?: number; jwksCache?: JwksCache },
): Promise<VerifiedAccessClaims> {
  const domain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const expectedAud = env.CF_ACCESS_AUD?.trim() ?? "";
  if (!domain || !expectedAud) {
    throw new AuthError(
      503,
      "cf_access_misconfigured",
      "CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be configured when CF_ACCESS_ENABLED=true",
    );
  }

  if (!jwt || typeof jwt !== "string") {
    throw new AuthError(401, "cf_access_unauthorized", "Missing Cloudflare Access JWT");
  }

  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new AuthError(401, "cf_access_unauthorized", "Malformed Cloudflare Access JWT");
  }

  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeBase64UrlJson(headerPart);
  const payload = decodeBase64UrlJson(payloadPart);
  const signatureBytes = decodeBase64UrlToBytes(signaturePart);

  if (!header || !payload || !signatureBytes) {
    throw new AuthError(401, "cf_access_unauthorized", "Invalid Cloudflare Access JWT encoding");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    throw new AuthError(401, "cf_access_unauthorized", "Unsupported Cloudflare Access JWT header");
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const jwksCache = options?.jwksCache ?? createJwksCache();

  let keys = await fetchJwksForDomain(domain, fetchImpl, nowMs, false, jwksCache);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await fetchJwksForDomain(domain, fetchImpl, nowMs, true, jwksCache);
    jwk = keys.find((k) => k.kid === header.kid);
  }

  if (!jwk) {
    throw new AuthError(401, "cf_access_unauthorized", "Unknown Cloudflare Access JWT key ID");
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new AuthError(401, "cf_access_unauthorized", "Invalid Cloudflare Access JWK");
  }

  const signingInput = textEncoder.encode(`${headerPart}.${payloadPart}`);
  const validSignature = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signatureBytes,
    signingInput,
  );
  if (!validSignature) {
    throw new AuthError(401, "cf_access_unauthorized", "Invalid Cloudflare Access JWT signature");
  }

  const expectedIssuer = `https://${domain}`;
  if (payload.iss !== expectedIssuer) {
    throw new AuthError(401, "cf_access_unauthorized", "Invalid Cloudflare Access JWT issuer");
  }

  if (!audienceMatches(payload.aud, expectedAud)) {
    throw new AuthError(401, "cf_access_unauthorized", "Invalid Cloudflare Access JWT audience");
  }

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    throw new AuthError(401, "cf_access_unauthorized", "Cloudflare Access JWT has expired");
  }

  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > nowSec)
  ) {
    throw new AuthError(401, "cf_access_unauthorized", "Cloudflare Access JWT is not yet valid");
  }

  return {
    iss: payload.iss,
    aud: payload.aud as string | string[],
    exp: payload.exp,
    ...(typeof payload.nbf === "number" ? { nbf: payload.nbf } : {}),
    ...(typeof payload.sub === "string" ? { sub: payload.sub } : {}),
    ...(typeof payload.email === "string" ? { email: payload.email } : {}),
  };
}

export async function verifyBootstrapAdminToken(env: AppEnv, token: string): Promise<boolean> {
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

function applySecurityHeaders(response: Response): Response {
  const headerEntries: Array<[string, string]> = [
    ["Cache-Control", "no-store"],
    ["X-Content-Type-Options", "nosniff"],
    ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
    ["X-Frame-Options", "DENY"],
    ["Referrer-Policy", "no-referrer"],
  ];
  try {
    for (const [key, value] of headerEntries) {
      response.headers.set(key, value);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [key, value] of headerEntries) {
      headers.set(key, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function securityHeadersMiddleware() {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    try {
      await next();
    } finally {
      if (c.res) {
        c.res = applySecurityHeaders(c.res);
      }
    }
  });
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

      if (!token.startsWith("fg_")) {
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
