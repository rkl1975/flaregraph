import { describe, expect, it } from "vitest";
import { ExtractedEntitySchema } from "../../src/graph/extraction-schema";
import {
  computeEdgeTextSha256,
  computeEntityTextSha256,
  MAX_ATTRIBUTE_STRING_CHARS,
  MAX_ATTRIBUTES_KEYS,
  MAX_ENTITY_LABEL_CHARS,
  MAX_ENTITY_LABELS,
  mergeAttributes,
  mergeLabelArrays,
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

  it("caps merged labels and attributes and validates ExtractedEntitySchema bounds (SEC-018)", () => {
    const manyLabels = Array.from({ length: 1000 }, (_, i) => `Label_${i}_${"x".repeat(80)}`);
    const mergedLabels = mergeLabelArrays([], manyLabels);
    expect(mergedLabels).toHaveLength(MAX_ENTITY_LABELS);
    for (const label of mergedLabels) {
      expect(label.length).toBeLessThanOrEqual(MAX_ENTITY_LABEL_CHARS);
    }

    const manyAttrs: Record<string, string> = {};
    for (let i = 0; i < 500; i++) {
      manyAttrs[`key_${i}`] = "v".repeat(2000);
    }
    const mergedAttrs = mergeAttributes(null, manyAttrs);
    expect(mergedAttrs).not.toBeNull();
    expect(Object.keys(mergedAttrs ?? {})).toHaveLength(MAX_ATTRIBUTES_KEYS);
    for (const val of Object.values(mergedAttrs ?? {})) {
      expect(typeof val === "string" && val.length <= MAX_ATTRIBUTE_STRING_CHARS).toBe(true);
    }

    const tooManyAttrs = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, "v"]));
    expect(ExtractedEntitySchema.safeParse({ name: "A", attributes: tooManyAttrs }).success).toBe(
      false,
    );
    expect(
      ExtractedEntitySchema.safeParse({
        name: "A",
        attributes: { k: "x".repeat(MAX_ATTRIBUTE_STRING_CHARS + 1) },
      }).success,
    ).toBe(false);
  });
});
