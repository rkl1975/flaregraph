import type { AppEnv } from "../types/env";

export const DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS = 5;
export const MAX_SCHEDULED_COMMUNITIES_GROUPS = 25;

export interface ParseEnvIntOptions {
  defaultValue: number;
  min?: number;
  max?: number;
}

export interface ScheduledCommunitiesConfig {
  enabled: boolean;
  maxGroups: number;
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
