import { type AuthContext, generateApiKey, type Scope } from "../../src/auth/keys";
import { insertApiKey } from "../../src/db/tenants";
import type { AppEnv } from "../../src/types/env";
import { DEFAULT_TEST_NOW_MS } from "./constants";

export type { AuthContext, Scope };

export interface MakeApiKeyAuthOptions {
  tenantId?: string;
  keyId?: string;
  scopes?: Scope[];
  allowedGroupIds?: string[] | null;
}

/**
 * Constructs a synthetic `AuthContext` representing an authenticated API key.
 */
export function makeApiKeyAuth(opts: MakeApiKeyAuthOptions = {}): AuthContext {
  const tenantId = opts.tenantId ?? "tenant-test";
  return {
    kind: "api_key",
    tenantId,
    keyId: opts.keyId ?? `key-${tenantId}`,
    scopes: opts.scopes ?? ["read", "write"],
    allowedGroupIds: opts.allowedGroupIds === undefined ? null : opts.allowedGroupIds,
  };
}

export interface MakeBootstrapAuthOptions {
  tenantId?: string;
  keyId?: string;
}

/**
 * Constructs a synthetic `AuthContext` representing the platform bootstrap admin token.
 */
export function makeBootstrapAuth(opts: MakeBootstrapAuthOptions = {}): AuthContext {
  return {
    kind: "bootstrap",
    tenantId: opts.tenantId ?? "__platform__",
    keyId: opts.keyId ?? "bootstrap",
    scopes: ["read", "write", "admin"],
    allowedGroupIds: null,
  };
}

export interface MintTestKeyOptions {
  tenantId: string;
  scopes?: Scope[];
  allowedGroupIds?: string[] | null;
  label?: string | null;
  createdAt?: number;
  expiresAt?: number | null;
}

export interface MintedTestKey {
  rawKey: string;
  keyId: string;
  keyHash: string;
  tenantId: string;
  scopes: Scope[];
  allowedGroupIds: string[] | null;
}

/**
 * Generates an `fg_` API key using `env.API_KEY_PEPPER` and persists it to `env.DB`.
 */
export async function mintTestKey(
  env: Pick<AppEnv, "DB" | "API_KEY_PEPPER">,
  opts: MintTestKeyOptions,
): Promise<MintedTestKey> {
  const scopes = opts.scopes ?? ["read", "write"];
  const allowedGroupIds = opts.allowedGroupIds === undefined ? null : opts.allowedGroupIds;
  const generated = await generateApiKey(env.API_KEY_PEPPER);

  await insertApiKey(env.DB, {
    id: generated.keyId,
    tenantId: opts.tenantId,
    keyHash: generated.keyHash,
    label: opts.label ?? null,
    scopes,
    allowedGroupIds,
    createdAt: opts.createdAt ?? DEFAULT_TEST_NOW_MS,
    expiresAt: opts.expiresAt ?? null,
  });

  return {
    rawKey: generated.rawKey,
    keyId: generated.keyId,
    keyHash: generated.keyHash,
    tenantId: opts.tenantId,
    scopes,
    allowedGroupIds,
  };
}
