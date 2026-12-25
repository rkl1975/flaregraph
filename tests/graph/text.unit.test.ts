import { describe, expect, it } from "vitest";
import {
  computeEdgeTextSha256,
  computeEntityTextSha256,
  normalizeEntityName,
} from "../../src/graph/text";

describe("src/graph/text: normalization and deterministic SHA-256 helpers", () => {
  it("normalizes entity names by trimming, lowercasing, and collapsing whitespace", () => {
    expect(normalizeEntityName("  Alice\t\nSmith  ")).toBe("alice smith");
    expect(normalizeEntityName("  Alice   Marie\t\nSmith  ")).toBe("alice marie smith");
    expect(normalizeEntityName("Graphiti-CF")).toBe("graphiti-cf");
    expect(normalizeEntityName("   ")).toBe("");
  });

  it("computes deterministic entity text SHA-256", async () => {
    const hashA = await computeEntityTextSha256("Alice", "Staff engineer");
    const hashB = await computeEntityTextSha256("Alice", "Staff engineer");
    const hashC = await computeEntityTextSha256("Alice", "Principal engineer");

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });

  it("computes deterministic edge text SHA-256", async () => {
    const hashA = await computeEdgeTextSha256("WORKS_AT", "Alice works at Acme");
    const hashB = await computeEdgeTextSha256("WORKS_AT", "Alice works at Acme");
    const hashC = await computeEdgeTextSha256("FOUNDED", "Alice works at Acme");
    const hashD = await computeEdgeTextSha256("WORKS_AT", "Alice works at Globex");

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
    expect(hashA).not.toBe(hashD);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
  });
});
