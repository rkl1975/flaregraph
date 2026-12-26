import { base64UrlToBytes } from "../lib/crypto";
import { ResponseBodyTooLargeError, readResponseJsonWithLimit } from "../lib/http";
import type { AppEnv } from "../types/env";
import { AuthError } from "./types";

const JWKS_FETCH_TIMEOUT_MS = 10_000;
const MAX_JWKS_RESPONSE_BYTES = 128 * 1024;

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
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 60_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Cache only resolved JWKS payloads, never unresolved fetch() Promises across workerd requests.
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
  const trimmed = rawDomain.trim();
  if (!trimmed) {
    return "";
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new AuthError(
      503,
      "cf_access_misconfigured",
      "CF_ACCESS_TEAM_DOMAIN must use https:// or a bare hostname",
    );
  }
  const stripped = trimmed.replace(/^https:\/\//i, "").replace(/\/+$/, "");
  if (!stripped || /[\s/?#@\\]/.test(stripped)) {
    throw new AuthError(
      503,
      "cf_access_misconfigured",
      "CF_ACCESS_TEAM_DOMAIN must be a valid bare hostname",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${stripped}`);
  } catch {
    throw new AuthError(
      503,
      "cf_access_misconfigured",
      "CF_ACCESS_TEAM_DOMAIN must be a valid bare hostname",
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host !== stripped.toLowerCase() ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    host === "localhost" ||
    host.endsWith(".") ||
    !host.includes(".") ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("[") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  ) {
    throw new AuthError(
      503,
      "cf_access_misconfigured",
      "CF_ACCESS_TEAM_DOMAIN must be a valid external hostname",
    );
  }
  return host;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const bytes = base64UrlToBytes(segment);
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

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
      redirect: "manual",
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      "Failed to fetch Cloudflare Access JWKS",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      `Cloudflare Access JWKS unexpectedly redirected with HTTP ${response.status}`,
    );
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      `Cloudflare Access JWKS returned HTTP ${response.status}`,
    );
  }

  let body: unknown;
  try {
    body = await readResponseJsonWithLimit(response, MAX_JWKS_RESPONSE_BYTES);
  } catch (err) {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      err instanceof ResponseBodyTooLargeError
        ? "Cloudflare Access JWKS response exceeded size limit"
        : "Cloudflare Access JWKS returned invalid JSON",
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

  const keys = (body as { keys: unknown[] }).keys.filter(
    (entry): entry is AccessJwk =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
  if (keys.length === 0) {
    throw new AuthError(
      503,
      "cf_access_jwks_unavailable",
      "Cloudflare Access JWKS payload contains no valid keys",
    );
  }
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
  let signatureBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    signatureBytes = base64UrlToBytes(signaturePart);
  } catch {
    signatureBytes = null;
  }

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
