import {
  type AIProviderBundle,
  resolveAIProviders,
  type TenantAIProviderConfig,
} from "../ai/provider";
import { type AuthContext, AuthError } from "../auth/scopes";
import { resolveTargetTenantId } from "../db/tenants";
import type { TenantRecord } from "../db/types";
import { createLogger, type StructuredLogger } from "../observability/logger";
import {
  consumeConfirmToken,
  type IssueConfirmTokenResult,
  issueConfirmToken,
} from "../security/confirm-token";
import type { AppEnv } from "../types/env";
import { TenantVectorizeClient, type VectorDeleteRecord } from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";

export { resolveTargetTenantId };

export interface ServiceRuntimeDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  ai: AIProviderBundle;
  env: AppEnv;
  logger: StructuredLogger;
  nowMs?: () => number;
}

export interface ResolveServiceDepsOverrides extends Partial<Omit<ServiceRuntimeDeps, "ai">> {
  ai?: Partial<AIProviderBundle>;
  vectorizeBinding?: VectorizeIndex;
  useMockVectorize?: boolean;
  tenant?: TenantAIProviderConfig | null;
  fetchImpl?: typeof fetch;
}

interface AiBundleMetadata {
  customProviders?: Partial<AIProviderBundle>;
  fetchImpl?: typeof fetch;
}

const aiBundleMetadata = new WeakMap<AIProviderBundle, AiBundleMetadata>();

export function resolveServiceVectorize(
  env: AppEnv,
  overrides?: Pick<
    ResolveServiceDepsOverrides,
    "vectorize" | "vectorizeBinding" | "useMockVectorize"
  >,
): TenantVectorizeClient {
  if (overrides?.vectorize) {
    return overrides.vectorize;
  }
  const binding = overrides?.vectorizeBinding ?? env.VECTORIZE;
  const allowMock = overrides?.useMockVectorize === true || Boolean(env.TEST_MIGRATIONS);
  if (!binding && !allowMock) {
    throw new AuthError(503, "server_misconfigured", "VECTORIZE binding is not configured");
  }
  return new TenantVectorizeClient(
    resolveVectorizeBinding({
      binding,
      fallbackMock: getSharedMockVectorize(),
      useMock: overrides?.useMockVectorize ?? !binding,
    }),
  );
}

export function resolveServiceDeps(
  env: AppEnv,
  overrides?: ResolveServiceDepsOverrides,
): ServiceRuntimeDeps {
  const effectiveEnv = overrides?.env ?? env;
  const db = overrides?.db ?? effectiveEnv.DB;
  if (!db) {
    throw new AuthError(503, "server_misconfigured", "DB binding is not configured");
  }

  const vectorize = resolveServiceVectorize(effectiveEnv, overrides);

  const customAi = overrides?.ai;
  const hasFullCustomAi = Boolean(
    customAi?.embedding && customAi?.extraction && customAi?.decision,
  );
  const ai = hasFullCustomAi
    ? (customAi as AIProviderBundle)
    : resolveAIProviders(effectiveEnv, {
        tenant: overrides?.tenant,
        customProviders: customAi,
        fetchImpl: overrides?.fetchImpl,
      });

  if (!hasFullCustomAi) {
    aiBundleMetadata.set(ai, {
      customProviders: customAi,
      fetchImpl: overrides?.fetchImpl,
    });
  }

  const logger = overrides?.logger ?? createLogger({ component: "graphiti-service" });

  return {
    db,
    vectorize,
    ai,
    env: effectiveEnv,
    logger,
    ...(overrides?.nowMs ? { nowMs: overrides.nowMs } : {}),
  };
}

export function resolveAiForTenant(
  deps: ServiceRuntimeDeps,
  tenant: TenantRecord | null,
): AIProviderBundle {
  const meta = aiBundleMetadata.get(deps.ai);
  if (!meta) {
    return deps.ai;
  }
  if (!tenant?.llm_provider && !tenant?.embedding_provider && !tenant?.decision_provider) {
    return deps.ai;
  }
  return resolveAIProviders(deps.env, {
    tenant,
    customProviders: meta.customProviders,
    fetchImpl: meta.fetchImpl,
  });
}

export async function resolveServiceTenantId(
  db: D1Database,
  auth: AuthContext,
  requestedTenantId?: string,
): Promise<string> {
  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  return resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
}

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export interface ConfirmTokenGateOptions {
  deps: ServiceRuntimeDeps;
  auth: AuthContext;
  tenantId: string;
  action: string;
  params: Record<string, unknown>;
  dryRun?: boolean;
  confirmToken?: string;
  secret?: string;
  nowMs?: number;
  getImpact: () => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export async function runConfirmTokenGate(
  options: ConfirmTokenGateOptions,
): Promise<IssueConfirmTokenResult | null> {
  const secret = options.secret ?? options.deps.env.CONFIRM_TOKEN_SECRET;
  if (options.dryRun === true) {
    const impact = await options.getImpact();
    return issueConfirmToken({
      db: options.deps.db,
      secret,
      tenantId: options.tenantId,
      keyId: options.auth.keyId,
      action: options.action,
      params: options.params,
      impact,
      nowMs: options.nowMs,
    });
  }

  await consumeConfirmToken({
    db: options.deps.db,
    secret,
    tenantId: options.tenantId,
    keyId: options.auth.keyId,
    action: options.action,
    params: options.params,
    confirmToken: options.confirmToken,
    nowMs: options.nowMs,
  });
  return null;
}

export async function deleteVectorsIfPresent(
  deps: ServiceRuntimeDeps,
  tenantId: string,
  records: readonly VectorDeleteRecord[],
): Promise<void> {
  if (records.length > 0) {
    await deps.vectorize.deleteByRecords(tenantId, [...records]);
  }
}

export function normalizeCamelAliases(
  input: unknown,
  aliases: Readonly<Record<string, string>>,
): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }
  const raw = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...raw };
  for (const [camelKey, snakeKey] of Object.entries(aliases)) {
    if (normalized[snakeKey] === undefined && raw[camelKey] !== undefined) {
      normalized[snakeKey] = raw[camelKey];
    }
  }
  return normalized;
}

export function requireWorkflowBinding<T>(
  binding: Workflow<T> | undefined,
  bindingName: string,
  message = `${bindingName} binding is not configured`,
): Workflow<T> {
  if (!binding) {
    throw new AuthError(503, "server_misconfigured", message);
  }
  return binding;
}
