import type { AuthContext, Scope } from "../../src/auth/keys";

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
