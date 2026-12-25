import { assertUtf8MaxBytes } from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import type { TenantRecord } from "./types";

export interface CreateTenantInput {
  id: string;
  name: string;
  llmProvider?: string | null;
  embeddingProvider?: string | null;
  decisionProvider?: string | null;
  createdAt?: string;
}

export async function createTenant(
  db: D1Database,
  input: CreateTenantInput,
): Promise<TenantRecord> {
  assertUtf8MaxBytes(input.id, "tenant_id", MAX_IDENTIFIER_BYTES);
  if (input.id === "__platform__") {
    throw new AuthError(400, "invalid_input", 'tenant_id "__platform__" is reserved');
  }
  if (typeof input.name !== "string" || input.name.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "tenant name must be a non-empty string");
  }

  const createdAt = input.createdAt ?? new Date().toISOString();
  const llmProvider = input.llmProvider ?? null;
  const embeddingProvider = input.embeddingProvider ?? null;
  const decisionProvider = input.decisionProvider ?? null;

  await db
    .prepare(
      "INSERT INTO tenants (id, name, llm_provider, embedding_provider, decision_provider, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(input.id, input.name, llmProvider, embeddingProvider, decisionProvider, createdAt)
    .run();

  return {
    id: input.id,
    name: input.name,
    llm_provider: llmProvider,
    embedding_provider: embeddingProvider,
    decision_provider: decisionProvider,
    created_at: createdAt,
  };
}

export async function getTenantById(
  db: D1Database,
  tenantId: string,
): Promise<TenantRecord | null> {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  const row = await db
    .prepare(
      "SELECT id, name, llm_provider, embedding_provider, decision_provider, created_at FROM tenants WHERE id = ? LIMIT 1",
    )
    .bind(tenantId)
    .first<TenantRecord>();

  return row ?? null;
}

export async function resolveTargetTenantId(
  db: D1Database,
  auth: AuthContext,
  requestedTenantId?: string,
): Promise<string> {
  if (auth.kind === "api_key") {
    if (requestedTenantId !== undefined) {
      assertUtf8MaxBytes(requestedTenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
      if (requestedTenantId !== auth.tenantId) {
        throw new AuthError(403, "tenant_forbidden", "API key cannot operate on another tenant");
      }
    }
    return auth.tenantId;
  }

  const effectiveTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  if (effectiveTenantId === undefined || effectiveTenantId.length === 0) {
    throw new AuthError(
      400,
      "tenant_id_required",
      "tenant_id is required for platform admin operations",
    );
  }
  assertUtf8MaxBytes(effectiveTenantId, "tenant_id", MAX_IDENTIFIER_BYTES);

  const tenant = await getTenantById(db, effectiveTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }
  return tenant.id;
}
