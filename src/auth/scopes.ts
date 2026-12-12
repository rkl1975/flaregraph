import {
  type AuthContext,
  AuthError,
  type AuthErrorStatus,
  isScope,
  type Scope,
  VALID_SCOPES,
} from "./keys";

export { type AuthContext, AuthError, type AuthErrorStatus, isScope, type Scope, VALID_SCOPES };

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
