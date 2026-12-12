export const VECTOR_DIMENSIONS = 768;
export const MAX_VECTOR_ID_BYTES = 64;
export const MAX_VECTORIZE_BATCH_SIZE = 1000;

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
