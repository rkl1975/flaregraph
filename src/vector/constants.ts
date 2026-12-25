export const VECTOR_DIMENSIONS = 768;
export const MAX_VECTOR_ID_BYTES = 64;
export const MAX_VECTORIZE_BATCH_SIZE = 1000;
export const MAX_VECTORIZE_FILTER_BYTES = 2048;

export function assertValidVectorValues(
  values: VectorFloatArray | number[],
  dimensions = VECTOR_DIMENSIONS,
): number[] {
  if (
    !values ||
    typeof values.length !== "number" ||
    values.length !== dimensions ||
    (!Array.isArray(values) && !ArrayBuffer.isView(values))
  ) {
    throw new Error(`Vector values must have length ${dimensions}`);
  }

  const normalized: number[] = new Array(dimensions);
  for (let i = 0; i < dimensions; i++) {
    const val = values[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`Vector value at index ${i} must be a finite number`);
    }
    normalized[i] = val;
  }
  return normalized;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
