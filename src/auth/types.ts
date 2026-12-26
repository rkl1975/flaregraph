import { MAX_IDENTIFIER_UTF8_BYTES as MAX_IDENTIFIER_BYTES } from "../schemas/primitives";

export type Scope = "read" | "write" | "admin";

export const VALID_SCOPES: readonly Scope[] = ["read", "write", "admin"] as const;

export interface AuthContext {
  kind: "bootstrap" | "api_key";
  tenantId: string; // "__platform__" for bootstrap unless scoped
  keyId: string; // "bootstrap" for BOOTSTRAP_ADMIN_TOKEN
  scopes: Scope[];
  allowedGroupIds: string[] | null; // null = all; [] = deny all
  expiresAt?: number | null; // Unix epoch ms; null = non-expiring
}

export type AuthErrorStatus = 400 | 401 | 403 | 404 | 409 | 503;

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

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (VALID_SCOPES as readonly string[]).includes(value);
}

export { MAX_IDENTIFIER_BYTES };
