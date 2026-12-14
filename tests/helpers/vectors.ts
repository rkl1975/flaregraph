import { VECTOR_DIMENSIONS } from "../../src/vector/constants";

export { VECTOR_DIMENSIONS };

/**
 * Normalizes a numeric vector to unit L2 length.
 * Returns a fresh array; an all-zero vector is returned unchanged.
 */
export function normalizeUnitVector(values: readonly number[]): number[] {
  let normSq = 0;
  for (const v of values) {
    normSq += v * v;
  }
  if (normSq === 0) {
    return [...values];
  }
  const norm = Math.sqrt(normSq);
  return values.map((v) => v / norm);
}

/**
 * Returns a deterministic 768-dim unit basis vector with weight 1 at `index`
 * (wrapped modulo `VECTOR_DIMENSIONS`) and an optional secondary component.
 */
export function makeBasisVector(
  index: number,
  secondaryIndex?: number,
  secondaryWeight = 0,
): number[] {
  const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  const primarySlot =
    ((Math.trunc(index) % VECTOR_DIMENSIONS) + VECTOR_DIMENSIONS) % VECTOR_DIMENSIONS;
  vec[primarySlot] = 1;

  if (secondaryIndex !== undefined && secondaryWeight !== 0) {
    const secondarySlot =
      ((Math.trunc(secondaryIndex) % VECTOR_DIMENSIONS) + VECTOR_DIMENSIONS) % VECTOR_DIMENSIONS;
    vec[secondarySlot] = (vec[secondarySlot] ?? 0) + secondaryWeight;
  }

  return normalizeUnitVector(vec);
}

/**
 * Returns a deterministic 768-dim unit vector constructed from sparse `{ [index]: weight }` entries.
 */
export function makeWeightedVector(weights: Record<number, number>): number[] {
  const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  for (const [idxStr, weight] of Object.entries(weights)) {
    const idx = Number(idxStr);
    if (!Number.isFinite(idx) || !Number.isFinite(weight)) {
      continue;
    }
    const slot = ((Math.trunc(idx) % VECTOR_DIMENSIONS) + VECTOR_DIMENSIONS) % VECTOR_DIMENSIONS;
    vec[slot] = (vec[slot] ?? 0) + weight;
  }
  return normalizeUnitVector(vec);
}

/**
 * Returns a deterministic 768-dim unit vector from a numeric or string seed.
 * - Numeric seeds produce a unit basis vector at `|trunc(seed)| % 768`.
 * - String seeds use FNV-1a hashing across character codes and normalize to unit L2 length.
 */
export function makeDeterministicVector(seed: string | number): number[] {
  if (typeof seed === "number") {
    return makeBasisVector(Math.abs(Math.trunc(seed)));
  }

  const vec = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    const slot = Math.abs(hash) % VECTOR_DIMENSIONS;
    vec[slot] = (vec[slot] ?? 0) + 1;
  }

  if (seed.length === 0) {
    vec[0] = 1;
  }

  return normalizeUnitVector(vec);
}
