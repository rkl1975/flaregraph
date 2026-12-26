import { type AuthContext, AuthError, isScope, MAX_IDENTIFIER_BYTES, type Scope } from "./types";

const textEncoder = new TextEncoder();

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

export function requireBootstrapAdmin(auth: AuthContext): void {
  if (auth.kind !== "bootstrap") {
    throw new AuthError(403, "bootstrap_required", "Platform bootstrap admin token is required");
  }
}

export function requireScope(auth: AuthContext, required: Scope): void {
  if (auth.kind === "bootstrap") {
    return;
  }
  if (auth.scopes.includes("admin") || auth.scopes.includes(required)) {
    return;
  }
  throw new AuthError(403, "insufficient_scope", `Required scope '${required}' is missing`);
}

export function requireScopes(auth: AuthContext, ...allowedAny: Scope[]): void {
  if (auth.kind === "bootstrap") {
    return;
  }
  if (auth.scopes.includes("admin") || allowedAny.some((scope) => auth.scopes.includes(scope))) {
    return;
  }
  throw new AuthError(
    403,
    "insufficient_scope",
    `One of scopes [${allowedAny.join(", ")}] is required`,
  );
}

export function assertCanMintKey(
  auth: AuthContext,
  targetTenantId: string,
  requestedScopes: readonly Scope[],
  requestedAllowedGroupIds: string[] | null = null,
  requestedExpiresAt: number | null = null,
): void {
  if (!Array.isArray(requestedScopes) || requestedScopes.length === 0) {
    throw new AuthError(400, "invalid_input", "scopes must be a non-empty array");
  }
  for (const scope of requestedScopes) {
    if (!isScope(scope)) {
      throw new AuthError(400, "invalid_input", `Invalid scope: ${String(scope)}`);
    }
  }

  if (auth.kind === "bootstrap") {
    return;
  }

  if (!auth.scopes.includes("admin")) {
    throw new AuthError(403, "insufficient_scope", "API key requires 'admin' scope to mint keys");
  }

  if (targetTenantId !== auth.tenantId) {
    throw new AuthError(
      403,
      "tenant_forbidden",
      "Tenant admin key cannot mint keys for another tenant",
    );
  }

  if (auth.expiresAt !== null && auth.expiresAt !== undefined) {
    if (requestedExpiresAt === null || requestedExpiresAt > auth.expiresAt) {
      throw new AuthError(
        403,
        "expiry_exceeded",
        "Expiring admin key cannot mint a non-expiring or longer-lived API key",
      );
    }
  }

  if (auth.allowedGroupIds !== null) {
    if (auth.allowedGroupIds.length === 0) {
      throw new AuthError(
        403,
        "group_forbidden",
        "Group-restricted API key with empty allowed_group_ids cannot mint API keys",
      );
    }
    if (requestedAllowedGroupIds === null) {
      throw new AuthError(
        403,
        "group_forbidden",
        "Group-restricted admin key cannot mint unrestricted API keys",
      );
    }
    for (const groupId of requestedAllowedGroupIds) {
      if (!auth.allowedGroupIds.includes(groupId)) {
        throw new AuthError(
          403,
          "group_forbidden",
          `Cannot mint key for unauthorized group: ${groupId}`,
        );
      }
    }
  }
}
