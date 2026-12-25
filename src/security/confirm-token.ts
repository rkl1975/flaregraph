import { assertUtf8MaxBytes } from "../auth/scopes";
import { AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { canonicalJson } from "../lib/canonical-json";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  hmacSha256Bytes,
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqualBytes,
} from "../lib/crypto";

export const CONFIRM_TOKEN_TTL_MS = 10 * 60 * 1000;
export const CONFIRM_TOKEN_PREFIX = "fgct_";

const CONFIRM_TOKEN_PATTERN = /^fgct_([A-Za-z0-9_-]+)$/;
const NONCE_HEX_PATTERN = /^[0-9a-f]{32}$/;
const HMAC_HEX_PATTERN = /^[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface IssueConfirmTokenOptions {
  db: D1Database;
  secret: string | undefined;
  tenantId: string;
  keyId: string;
  action: string;
  params: Record<string, unknown>;
  impact: Record<string, unknown>;
  nowMs?: number;
}

export interface IssueConfirmTokenResult {
  dry_run: true;
  confirm_token: string;
  expires_at: number;
  impact: Record<string, unknown>;
}

export interface ConsumeConfirmTokenOptions {
  db: D1Database;
  secret: string | undefined;
  tenantId: string;
  keyId: string;
  action: string;
  params: Record<string, unknown>;
  confirmToken: string | undefined;
  nowMs?: number;
}

export interface ConsumeConfirmTokenResult {
  tokenHash: string;
  paramsHash: string;
  expiresAt: number;
  usedAt: number;
}

interface ConfirmTokenPayload {
  e: number;
  n: string;
  h: string;
}

function assertConfirmSecret(secret: string | undefined): string {
  if (!secret || secret.length === 0) {
    throw new AuthError(503, "server_misconfigured", "CONFIRM_TOKEN_SECRET is not configured");
  }
  return secret;
}

function assertValidConfirmScope(tenantId: string, keyId: string, action: string): void {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  if (tenantId === "__platform__") {
    throw new AuthError(
      400,
      "tenant_id_required",
      "Authoritative target tenant_id is required for confirm_token",
    );
  }
  assertUtf8MaxBytes(keyId, "key_id", MAX_IDENTIFIER_BYTES);
  if (typeof action !== "string" || action.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "action must be a non-empty string");
  }
}

export function stripConfirmControlFields(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const stripped: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(params)) {
    if (key === "dry_run" || key === "confirm_token") {
      continue;
    }
    stripped[key] = value;
  }
  return stripped;
}

export async function computeParamsHash(params: Record<string, unknown>): Promise<string> {
  return sha256Hex(canonicalJson(stripConfirmControlFields(params)));
}

function parseConfirmToken(confirmToken: string): ConfirmTokenPayload {
  const match = CONFIRM_TOKEN_PATTERN.exec(confirmToken);
  const encoded = match?.[1];
  if (!encoded) {
    throw new AuthError(403, "confirm_token_invalid", "confirm_token format is invalid");
  }

  let decoded: unknown;
  try {
    const bytes = base64UrlToBytes(encoded);
    const json = textDecoder.decode(bytes);
    decoded = JSON.parse(json);
  } catch {
    throw new AuthError(403, "confirm_token_invalid", "confirm_token payload is malformed");
  }

  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new AuthError(403, "confirm_token_invalid", "confirm_token payload is invalid");
  }

  const record = decoded as Record<string, unknown>;
  const expiresAt = record.e;
  const nonce = record.n;
  const hmacHex = record.h;

  if (
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    typeof nonce !== "string" ||
    !NONCE_HEX_PATTERN.test(nonce) ||
    typeof hmacHex !== "string" ||
    !HMAC_HEX_PATTERN.test(hmacHex)
  ) {
    throw new AuthError(403, "confirm_token_invalid", "confirm_token payload fields are invalid");
  }

  return {
    e: expiresAt,
    n: nonce,
    h: hmacHex,
  };
}

export function resolveConfirmTokenFromRequest(
  bodyToken?: string,
  headerToken?: string,
): string | undefined {
  if (typeof headerToken === "string" && headerToken.trim().length > 0) {
    return headerToken.trim();
  }
  if (typeof bodyToken === "string" && bodyToken.trim().length > 0) {
    return bodyToken.trim();
  }
  return undefined;
}

export async function issueConfirmToken(
  options: IssueConfirmTokenOptions,
): Promise<IssueConfirmTokenResult> {
  const secret = assertConfirmSecret(options.secret);
  assertValidConfirmScope(options.tenantId, options.keyId, options.action);

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs)) {
    throw new AuthError(400, "invalid_input", "nowMs must be a safe integer");
  }
  const expiresAt = nowMs + CONFIRM_TOKEN_TTL_MS;

  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = bytesToHex(nonceBytes);

  const paramsHash = await computeParamsHash(options.params);
  const tuple = JSON.stringify([
    options.tenantId,
    options.keyId,
    options.action,
    paramsHash,
    nonce,
    expiresAt,
  ]);
  const hmacHex = await hmacSha256Hex(secret, tuple);

  const payloadJson = JSON.stringify({
    e: expiresAt,
    n: nonce,
    h: hmacHex,
  });
  const confirmToken = `${CONFIRM_TOKEN_PREFIX}${bytesToBase64Url(textEncoder.encode(payloadJson))}`;
  const tokenHash = await sha256Hex(confirmToken);

  await options.db.prepare("DELETE FROM confirm_tokens WHERE expires_at <= ?").bind(nowMs).run();

  await options.db
    .prepare(
      "INSERT INTO confirm_tokens (token_hash, tenant_id, key_id, action, params_hash, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(tokenHash, options.tenantId, options.keyId, options.action, paramsHash, expiresAt)
    .run();

  return {
    dry_run: true,
    confirm_token: confirmToken,
    expires_at: expiresAt,
    impact: options.impact,
  };
}

export async function consumeConfirmToken(
  options: ConsumeConfirmTokenOptions,
): Promise<ConsumeConfirmTokenResult> {
  const secret = assertConfirmSecret(options.secret);
  assertValidConfirmScope(options.tenantId, options.keyId, options.action);

  if (typeof options.confirmToken !== "string" || options.confirmToken.trim().length === 0) {
    throw new AuthError(
      403,
      "confirm_token_required",
      "Destructive operation requires dry_run=true then confirm_token",
    );
  }

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs)) {
    throw new AuthError(400, "invalid_input", "nowMs must be a safe integer");
  }

  const payload = parseConfirmToken(options.confirmToken);
  const paramsHash = await computeParamsHash(options.params);
  const tuple = JSON.stringify([
    options.tenantId,
    options.keyId,
    options.action,
    paramsHash,
    payload.n,
    payload.e,
  ]);

  const expectedHmacBytes = await hmacSha256Bytes(secret, tuple);
  const providedHmacBytes = hexToBytes(payload.h);
  if (!timingSafeEqualBytes(expectedHmacBytes, providedHmacBytes)) {
    throw new AuthError(403, "confirm_token_invalid", "confirm_token signature is invalid");
  }

  if (payload.e <= nowMs) {
    throw new AuthError(403, "confirm_token_expired", "confirm_token has expired");
  }

  const tokenHash = await sha256Hex(options.confirmToken);
  const result = await options.db
    .prepare(
      `UPDATE confirm_tokens
          SET used_at = ?
        WHERE token_hash = ?
          AND tenant_id = ?
          AND key_id = ?
          AND action = ?
          AND params_hash = ?
          AND used_at IS NULL
          AND expires_at > ?`,
    )
    .bind(nowMs, tokenHash, options.tenantId, options.keyId, options.action, paramsHash, nowMs)
    .run();

  if ((result.meta.changes ?? 0) !== 1) {
    throw new AuthError(
      403,
      "confirm_token_rejected",
      "confirm_token invalid, expired, mismatched, or already used",
    );
  }

  return {
    tokenHash,
    paramsHash,
    expiresAt: payload.e,
    usedAt: nowMs,
  };
}
