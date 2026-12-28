import type { AppEnv } from "../types/env";

export const DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS = 5;
export const MAX_SCHEDULED_COMMUNITIES_GROUPS = 25;
export const DEFAULT_VECTOR_CAPACITY_LIMIT = 20_000_000;
export const VECTOR_CAPACITY_WARNING_RATIO = 0.8;
export const DEFAULT_VECTOR_CAPACITY_WARNING_THRESHOLD = Math.ceil(
  DEFAULT_VECTOR_CAPACITY_LIMIT * VECTOR_CAPACITY_WARNING_RATIO,
);

export const DEFAULT_TENANT_DAILY_AI_CALL_LIMIT = 5_000;
export const DEFAULT_TENANT_DAILY_WORKFLOW_LIMIT = 2_000;

export interface ParseEnvIntOptions {
  defaultValue: number;
  min?: number;
  max?: number;
}

export interface ScheduledCommunitiesConfig {
  enabled: boolean;
  maxGroups: number;
}

export interface VectorCapacityConfig {
  limit: number;
  warningThreshold: number;
}

export interface TenantBudgetConfig {
  dailyAiCallLimit: number;
  dailyWorkflowLimit: number;
}

export function isFeatureFlagEnabled(raw: string | undefined): boolean {
  return parseEnvBoolean(raw, false);
}

export function parseEnvBoolean(raw: string | undefined, defaultValue = false): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return defaultValue;
}

export function parseEnvInt(raw: string | undefined, options: ParseEnvIntOptions): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) {
    return options.defaultValue;
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    return options.defaultValue;
  }

  let value = parsed;
  if (options.min !== undefined && value < options.min) {
    value = options.min;
  }
  if (options.max !== undefined && value > options.max) {
    value = options.max;
  }
  return value;
}

export function readScheduledCommunitiesConfig(
  env: Pick<AppEnv, "FEATURE_SCHEDULED_COMMUNITIES" | "SCHEDULED_COMMUNITIES_MAX_GROUPS">,
): ScheduledCommunitiesConfig {
  return {
    enabled: parseEnvBoolean(env.FEATURE_SCHEDULED_COMMUNITIES, false),
    maxGroups: parseEnvInt(env.SCHEDULED_COMMUNITIES_MAX_GROUPS, {
      defaultValue: DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS,
      min: 1,
      max: MAX_SCHEDULED_COMMUNITIES_GROUPS,
    }),
  };
}

export function readVectorCapacityConfig(
  env: Partial<Pick<AppEnv, "VECTOR_CAPACITY_LIMIT">>,
): VectorCapacityConfig {
  const limit = parseEnvInt(env.VECTOR_CAPACITY_LIMIT, {
    defaultValue: DEFAULT_VECTOR_CAPACITY_LIMIT,
    min: 1,
  });
  return {
    limit,
    warningThreshold: Math.ceil(limit * VECTOR_CAPACITY_WARNING_RATIO),
  };
}

export function readTenantBudgetConfig(
  env: Partial<Pick<AppEnv, "TENANT_DAILY_AI_CALL_LIMIT" | "TENANT_DAILY_WORKFLOW_LIMIT">>,
): TenantBudgetConfig {
  return {
    dailyAiCallLimit: parseEnvInt(env.TENANT_DAILY_AI_CALL_LIMIT, {
      defaultValue: DEFAULT_TENANT_DAILY_AI_CALL_LIMIT,
      min: 0,
    }),
    dailyWorkflowLimit: parseEnvInt(env.TENANT_DAILY_WORKFLOW_LIMIT, {
      defaultValue: DEFAULT_TENANT_DAILY_WORKFLOW_LIMIT,
      min: 0,
    }),
  };
}
