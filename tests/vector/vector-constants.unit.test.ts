import { describe, expect, it } from "vitest";
import { EXPECTED_EMBEDDING_DIMENSIONS } from "../../src/ai/embeddings";
import {
  assertValidVectorValues,
  MAX_VECTOR_ID_BYTES,
  MAX_VECTORIZE_BATCH_SIZE,
  VECTOR_DIMENSIONS,
} from "../../src/vector/constants";
import { MockVectorize } from "../helpers/mock-vectorize";

describe("src/vector/constants", () => {
  it("owns canonical vector constants shared by embeddings, client, and mock", () => {
    expect(VECTOR_DIMENSIONS).toBe(768);
    expect(EXPECTED_EMBEDDING_DIMENSIONS).toBe(VECTOR_DIMENSIONS);
    expect(new MockVectorize().dimensions).toBe(VECTOR_DIMENSIONS);
    expect(MAX_VECTOR_ID_BYTES).toBe(64);
    expect(MAX_VECTORIZE_BATCH_SIZE).toBe(1000);
  });

  it("validates vector dimensions and finite values", () => {
    const valid = new Float32Array(VECTOR_DIMENSIONS).fill(0.5);
    const normalized = assertValidVectorValues(valid);
    expect(normalized).toHaveLength(VECTOR_DIMENSIONS);
    expect(normalized[0]).toBe(0.5);

    expect(() => assertValidVectorValues([1, 2, 3])).toThrow(/length 768/);
    expect(() => assertValidVectorValues([1, Number.NaN], 2)).toThrow(/finite number/);
  });
});
