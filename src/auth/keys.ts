import { MAX_IDENTIFIER_UTF8_BYTES as MAX_IDENTIFIER_BYTES } from "../schemas/primitives";

export type Scope = "read" | "write" | "admin";

export const VALID_SCOPES: readonly Scope[] = ["read", "write", "admin"] as const;

export interface AuthContext {
  kind: "bootstrap" | "api_key";
  tenantId: string; // "__platform__" for bootstrap unless scoped
  keyId: string; // "bootstrap" for BOOTSTRAP_ADMIN_TOKEN
  scopes: Scope[];
  allowedGroupIds: string[] | null; // null = all; [] = deny all
}

export type AuthErrorStatus = 400 | 401 | 403 | 404 | 503;

export class AuthError extends Error {
  readonly status: AuthErrorStatus;
  readonly code: string;

  constructor(status: AuthErrorStatus, code: string, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export interface GeneratedApiKey {
  keyId: string;
  secret: string;
  rawKey: string;
  keyHash: string;
}

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  key_hash: string;
  scopes: string;
  allowed_group_ids: string | null;
  expires_at: number | null;
  revoked_at: number | null;
}

export { MAX_IDENTIFIER_BYTES };
export const API_KEY_PATTERN = /^fg_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

const textEncoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function hmacSha256Bytes(secret: string, message: string): Promise<Uint8Array> {
  if (!secret) {
    throw new AuthError(503, "server_misconfigured", "HMAC secret is not configured");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return new Uint8Array(signature);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  return bytesToHex(await hmacSha256Bytes(secret, message));
}

type CloudflareSubtleCrypto = SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  const subtle = crypto.subtle as CloudflareSubtleCrypto;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function assertUtf8MaxBytes(
  value: string,
  field: string,
  maxBytes = MAX_IDENTIFIER_BYTES,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string`);
  }
  if (textEncoder.encode(value).byteLength > maxBytes) {
    throw new AuthError(400, "invalid_input", `${field} must not exceed ${maxBytes} UTF-8 bytes`);
  }
  return value;
}

export function assertGroupAllowed(auth: AuthContext, groupId: string): void {
  assertUtf8MaxBytes(groupId, "group_id", MAX_IDENTIFIER_BYTES);
  if (auth.kind === "bootstrap") {
    return;
  }
  if (auth.allowedGroupIds === null) {
    return;
  }
  if (!auth.allowedGroupIds.includes(groupId)) {
    throw new AuthError(403, "group_forbidden", "API key does not permit access to this group");
  }
}

export function resolveReadableGroupIds(
  auth: AuthContext,
  requestedGroupIds?: string[],
): string[] | null {
  if (
    auth.kind !== "bootstrap" &&
    auth.allowedGroupIds !== null &&
    auth.allowedGroupIds.length === 0
  ) {
    throw new AuthError(403, "group_forbidden", "API key denies all groups");
  }

  if (requestedGroupIds && requestedGroupIds.length > 0) {
    for (const groupId of requestedGroupIds) {
      assertGroupAllowed(auth, groupId);
    }
    return Array.from(new Set(requestedGroupIds));
  }

  if (auth.kind === "bootstrap") {
    return null;
  }

  return auth.allowedGroupIds === null ? null : Array.from(new Set(auth.allowedGroupIds));
}

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (VALID_SCOPES as readonly string[]).includes(value);
}

export function parseScopesJson(raw: string): Scope[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return null;
    }
    const scopes: Scope[] = [];
    for (const item of parsed) {
      if (!isScope(item)) {
        return null;
      }
      if (!scopes.includes(item)) {
        scopes.push(item);
      }
    }
    return scopes;
  } catch {
    return null;
  }
}

export function parseAllowedGroupIdsJson(raw: string | null): string[] | null | undefined {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const groupIds: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || item.length === 0) {
        return undefined;
      }
      if (textEncoder.encode(item).byteLength > MAX_IDENTIFIER_BYTES) {
        return undefined;
      }
      if (!groupIds.includes(item)) {
        groupIds.push(item);
      }
    }
    return groupIds;
  } catch {
    return undefined;
  }
}

export async function generateApiKey(pepper: string | undefined): Promise<GeneratedApiKey> {
  if (!pepper) {
    throw new AuthError(503, "server_misconfigured", "API_KEY_PEPPER is not configured");
  }
  const keyIdBytes = new Uint8Array(8);
  crypto.getRandomValues(keyIdBytes);
  const keyId = bytesToHex(keyIdBytes);

  const secretBytes = new Uint8Array(32);
  crypto.getRandomValues(secretBytes);
  const secret = bytesToBase64Url(secretBytes);

  const rawKey = `fg_${keyId}_${secret}`;
  const keyHash = await hmacSha256Hex(pepper, rawKey);
  return { keyId, secret, rawKey, keyHash };
}

export async function verifyApiKey(
  db: D1Database,
  pepper: string | undefined,
  rawKey: string,
  nowMs = Date.now(),
): Promise<AuthContext | null> {
  if (!pepper) {
    throw new AuthError(503, "server_misconfigured", "API_KEY_PEPPER is not configured");
  }
  const match = API_KEY_PATTERN.exec(rawKey);
  if (!match?.[1]) {
    return null;
  }
  const keyId = match[1];

  const row = await db
    .prepare(
      "SELECT id, tenant_id, key_hash, scopes, allowed_group_ids, expires_at, revoked_at FROM api_keys WHERE id = ? LIMIT 1",
    )
    .bind(keyId)
    .first<ApiKeyRow>();

  if (!row) {
    return null;
  }

  if (!/^[0-9a-fA-F]{64}$/.test(row.key_hash)) {
    return null;
  }

  const computedHashBytes = await hmacSha256Bytes(pepper, rawKey);
  const storedHashBytes = hexToBytes(row.key_hash);
  if (!timingSafeEqualBytes(computedHashBytes, storedHashBytes)) {
    return null;
  }

  if (row.revoked_at !== null) {
    return null;
  }
  if (row.expires_at !== null && row.expires_at <= nowMs) {
    return null;
  }

  const scopes = parseScopesJson(row.scopes);
  if (!scopes) {
    return null;
  }

  const allowedGroupIds = parseAllowedGroupIdsJson(row.allowed_group_ids);
  if (allowedGroupIds === undefined) {
    return null;
  }

  return {
    kind: "api_key",
    tenantId: row.tenant_id,
    keyId: row.id,
    scopes,
    allowedGroupIds,
  };
}

/**
 * Revalidates that the authorizing API key for an asynchronous ingestion job
 * (queue delivery, workflow execution, or DLQ replay) is still active,
 * unexpired, holds `write` or `admin` scope, and permits access to `groupId`.
 *
 * `"bootstrap"` is the sole key-less principal (platform bootstrap admin token
 * has no `api_keys` row) and returns immediately. Missing or blank `keyId`
 * fails closed with `403 key_authorization_missing`.
 */
export async function assertIngestKeyAuthorized(
  db: D1Database,
  params: { tenantId: string; groupId: string; keyId: string | undefined; nowMs?: number },
): Promise<void> {
  if (!params.keyId || params.keyId.trim().length === 0) {
    throw new AuthError(
      403,
      "key_authorization_missing",
      "Ingestion job is missing authorizing key_id",
    );
  }
  if (params.keyId === "bootstrap") {
    return;
  }

  const nowMs = params.nowMs ?? Date.now();
  const row = await db
    .prepare(
      "SELECT id, tenant_id, scopes, allowed_group_ids, expires_at, revoked_at FROM api_keys WHERE id = ? AND tenant_id = ? LIMIT 1",
    )
    .bind(params.keyId, params.tenantId)
    .first<Omit<ApiKeyRow, "key_hash">>();

  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= nowMs)) {
    throw new AuthError(401, "unauthorized", "Authorizing API key is missing, revoked, or expired");
  }

  const scopes = parseScopesJson(row.scopes);
  const allowedGroupIds = parseAllowedGroupIdsJson(row.allowed_group_ids);
  if (!scopes || allowedGroupIds === undefined) {
    throw new AuthError(401, "unauthorized", "Authorizing API key metadata is invalid");
  }

  if (!scopes.includes("write") && !scopes.includes("admin")) {
    throw new AuthError(
      403,
      "insufficient_scope",
      "Authorizing API key lacks required 'write' or 'admin' scope",
    );
  }

  if (allowedGroupIds !== null && !allowedGroupIds.includes(params.groupId)) {
    throw new AuthError(
      403,
      "group_forbidden",
      "Authorizing API key does not permit access to this group",
    );
  }
}
