import { describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { resolveServiceDeps } from "../../src/services/runtime";
import type { AppEnv } from "../../src/types/env";

describe("src/services/runtime: resolveServiceDeps fail-closed checks", () => {
  it("fails closed with AuthError(503, server_misconfigured) when DB or VECTORIZE is missing even with TEST_MIGRATIONS", () => {
    const baseFakeEnv = {
      TEST_MIGRATIONS: [],
      DB: {} as D1Database,
      VECTORIZE: {} as VectorizeIndex,
    } as unknown as AppEnv & { TEST_MIGRATIONS: unknown[] };

    const missingVectorizeEnv = {
      ...baseFakeEnv,
      VECTORIZE: undefined as unknown as VectorizeIndex,
    };
    expect(missingVectorizeEnv.TEST_MIGRATIONS).toBeDefined();
    expect(() => resolveServiceDeps(missingVectorizeEnv)).toThrow(AuthError);
    try {
      resolveServiceDeps(missingVectorizeEnv);
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({
        status: 503,
        code: "server_misconfigured",
        message: "VECTORIZE binding is not configured",
      });
    }

    const missingDbEnv = {
      ...baseFakeEnv,
      DB: undefined as unknown as D1Database,
    };
    expect(missingDbEnv.TEST_MIGRATIONS).toBeDefined();
    expect(() => resolveServiceDeps(missingDbEnv)).toThrow(AuthError);
    try {
      resolveServiceDeps(missingDbEnv);
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({
        status: 503,
        code: "server_misconfigured",
        message: "DB binding is not configured",
      });
    }
  });
});
