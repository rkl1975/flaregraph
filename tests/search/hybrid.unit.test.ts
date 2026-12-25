import { describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/types";
import { computeRrfScore } from "../../src/search/hybrid";

describe("src/search/hybrid: computeRrfScore", () => {
  it("computes 1 / (k + rank) sums accurately with default k=60", () => {
    expect(computeRrfScore([])).toBe(0);
    expect(computeRrfScore([1])).toBeCloseTo(1 / 61, 12);
    expect(computeRrfScore([1, 2])).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(computeRrfScore([1, 2], 10)).toBeCloseTo(1 / 11 + 1 / 12, 12);
    expect(computeRrfScore([0])).toBeCloseTo(1 / 60, 12);
    expect(() => computeRrfScore([1], -1)).toThrow(AuthError);
  });
});
