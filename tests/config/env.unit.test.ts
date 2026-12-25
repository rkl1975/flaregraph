import { describe, expect, it } from "vitest";
import {
  DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS,
  DEFAULT_VECTOR_CAPACITY_LIMIT,
  DEFAULT_VECTOR_CAPACITY_WARNING_THRESHOLD,
  isFeatureFlagEnabled,
  MAX_SCHEDULED_COMMUNITIES_GROUPS,
  parseEnvBoolean,
  parseEnvInt,
  readScheduledCommunitiesConfig,
  readVectorCapacityConfig,
} from "../../src/config/env";

describe("src/config/env: parsing helpers", () => {
  it("parses boolean Wrangler vars with fallback defaults", () => {
    expect(parseEnvBoolean("true")).toBe(true);
    expect(parseEnvBoolean(" TRUE ")).toBe(true);
    expect(parseEnvBoolean("false")).toBe(false);
    expect(parseEnvBoolean(" FALSE ")).toBe(false);
    expect(parseEnvBoolean(undefined)).toBe(false);
    expect(parseEnvBoolean("")).toBe(false);
    expect(parseEnvBoolean("1")).toBe(false);
    expect(parseEnvBoolean(undefined, true)).toBe(true);
    expect(parseEnvBoolean("invalid", true)).toBe(true);
    expect(parseEnvBoolean("false", true)).toBe(false);
  });

  it("evaluates feature flags strictly as true/false", () => {
    expect(isFeatureFlagEnabled("true")).toBe(true);
    expect(isFeatureFlagEnabled(" TRUE ")).toBe(true);
    expect(isFeatureFlagEnabled("false")).toBe(false);
    expect(isFeatureFlagEnabled(undefined)).toBe(false);
    expect(isFeatureFlagEnabled("1")).toBe(false);
  });

  it("parses and clamps integer Wrangler vars", () => {
    expect(parseEnvInt("12", { defaultValue: 5, min: 1, max: 25 })).toBe(12);
    expect(parseEnvInt(" 7 ", { defaultValue: 5, min: 1, max: 25 })).toBe(7);
    expect(parseEnvInt("0", { defaultValue: 5, min: 1, max: 25 })).toBe(1);
    expect(parseEnvInt("-3", { defaultValue: 5, min: 1, max: 25 })).toBe(1);
    expect(parseEnvInt("999", { defaultValue: 5, min: 1, max: 25 })).toBe(25);
    expect(parseEnvInt("abc", { defaultValue: 5, min: 1, max: 25 })).toBe(5);
    expect(parseEnvInt("5.5", { defaultValue: 5, min: 1, max: 25 })).toBe(5);
    expect(parseEnvInt("5abc", { defaultValue: 5, min: 1, max: 25 })).toBe(5);
    expect(parseEnvInt("", { defaultValue: 5, min: 1, max: 25 })).toBe(5);
    expect(parseEnvInt(undefined, { defaultValue: 5, min: 1, max: 25 })).toBe(5);
    expect(parseEnvInt("999999999999999999999999999", { defaultValue: 5, min: 1, max: 25 })).toBe(
      5,
    );
  });

  it("reads typed scheduled communities config", () => {
    expect(
      readScheduledCommunitiesConfig({
        FEATURE_SCHEDULED_COMMUNITIES: "false",
        SCHEDULED_COMMUNITIES_MAX_GROUPS: "10",
      }),
    ).toEqual({
      enabled: false,
      maxGroups: 10,
    });

    expect(
      readScheduledCommunitiesConfig({
        FEATURE_SCHEDULED_COMMUNITIES: "true",
        SCHEDULED_COMMUNITIES_MAX_GROUPS: "100",
      }),
    ).toEqual({
      enabled: true,
      maxGroups: MAX_SCHEDULED_COMMUNITIES_GROUPS,
    });

    expect(
      readScheduledCommunitiesConfig({
        FEATURE_SCHEDULED_COMMUNITIES: "true",
        SCHEDULED_COMMUNITIES_MAX_GROUPS: "not-a-number",
      }),
    ).toEqual({
      enabled: true,
      maxGroups: DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS,
    });
  });

  it("reads vector capacity config with Paid defaults and lower custom overrides", () => {
    const defaultExpected = {
      limit: DEFAULT_VECTOR_CAPACITY_LIMIT,
      warningThreshold: DEFAULT_VECTOR_CAPACITY_WARNING_THRESHOLD,
    };
    expect(DEFAULT_VECTOR_CAPACITY_LIMIT).toBe(20_000_000);
    expect(DEFAULT_VECTOR_CAPACITY_WARNING_THRESHOLD).toBe(16_000_000);

    expect(readVectorCapacityConfig({})).toEqual(defaultExpected);
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: undefined })).toEqual(defaultExpected);
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "" })).toEqual(defaultExpected);
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "not-a-number" })).toEqual(
      defaultExpected,
    );
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "20000000" })).toEqual({
      limit: 20_000_000,
      warningThreshold: 16_000_000,
    });
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "6510" })).toEqual({
      limit: 6510,
      warningThreshold: 5208,
    });
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "0" })).toEqual({
      limit: 1,
      warningThreshold: 1,
    });
    expect(readVectorCapacityConfig({ VECTOR_CAPACITY_LIMIT: "-5" })).toEqual({
      limit: 1,
      warningThreshold: 1,
    });
  });
});
