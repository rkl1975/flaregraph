export const VECTOR_DIMENSIONS = 768;
export const MAX_VECTOR_ID_BYTES = 64;
export const MAX_VECTORIZE_BATCH_SIZE = 1000;

const textEncoder = new TextEncoder();

export interface MockVectorizeOptions {
  dimensions?: number;
  indexId?: string;
  indexName?: string;
  indexedMetadataKeys?: string[];
}

export interface MockVectorizeDetails extends VectorizeIndexDetails {
  vectorCount: number;
  dimensions: number;
}

interface StoredVectorRecord {
  id: string;
  values: number[];
  namespace?: string;
  metadata?: Record<string, VectorizeVectorMetadata>;
}

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function assertValidVectorId(id: string): void {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Vector id must be a non-empty string");
  }
  if (utf8ByteLength(id) > MAX_VECTOR_ID_BYTES) {
    throw new Error(`Vector id exceeds maximum ${MAX_VECTOR_ID_BYTES} UTF-8 bytes`);
  }
}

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

function cloneMetadata(
  metadata: Record<string, VectorizeVectorMetadata> | undefined,
): Record<string, VectorizeVectorMetadata> | undefined {
  if (!metadata) {
    return undefined;
  }
  const copy: Record<string, VectorizeVectorMetadata> = {};
  for (const [key, value] of Object.entries(metadata)) {
    copy[key] = Array.isArray(value) ? [...value] : value;
  }
  return copy;
}

function filterMetadataKeys(
  metadata: Record<string, VectorizeVectorMetadata> | undefined,
  indexedKeys: Set<string> | null,
): Record<string, VectorizeVectorMetadata> | undefined {
  if (!metadata) {
    return undefined;
  }
  if (!indexedKeys) {
    return cloneMetadata(metadata);
  }
  const filtered: Record<string, VectorizeVectorMetadata> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (indexedKeys.has(key)) {
      filtered[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return filtered;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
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

function scalarMatches(
  actual: VectorizeVectorMetadata | undefined,
  expected: Exclude<VectorizeVectorMetadataValue, string[]> | null,
): boolean {
  if (expected === null) {
    return actual === null || actual === undefined;
  }
  if (Array.isArray(actual)) {
    return typeof expected === "string" && actual.includes(expected);
  }
  return actual === expected;
}

function matchesMetadataFilter(
  metadata: Record<string, VectorizeVectorMetadata> | undefined,
  filter: VectorizeVectorMetadataFilter | undefined,
): boolean {
  if (!filter) {
    return true;
  }

  for (const [field, condition] of Object.entries(filter)) {
    const actual = metadata?.[field];
    if (
      condition === null ||
      typeof condition === "string" ||
      typeof condition === "number" ||
      typeof condition === "boolean"
    ) {
      if (!scalarMatches(actual, condition)) {
        return false;
      }
      continue;
    }

    if (typeof condition === "object") {
      if ("$eq" in condition && condition.$eq !== undefined) {
        if (!scalarMatches(actual, condition.$eq)) {
          return false;
        }
      }
      if ("$ne" in condition && condition.$ne !== undefined) {
        if (scalarMatches(actual, condition.$ne)) {
          return false;
        }
      }
      if ("$in" in condition && condition.$in !== undefined) {
        if (!Array.isArray(condition.$in)) {
          return false;
        }
        const matched = condition.$in.some((item) => scalarMatches(actual, item));
        if (!matched) {
          return false;
        }
      }
      if ("$nin" in condition && condition.$nin !== undefined) {
        if (!Array.isArray(condition.$nin)) {
          return false;
        }
        const matched = condition.$nin.some((item) => scalarMatches(actual, item));
        if (matched) {
          return false;
        }
      }
      if ("$lt" in condition && condition.$lt !== undefined) {
        if (
          typeof actual !== "number" ||
          typeof condition.$lt !== "number" ||
          !(actual < condition.$lt)
        ) {
          return false;
        }
      }
      if ("$lte" in condition && condition.$lte !== undefined) {
        if (
          typeof actual !== "number" ||
          typeof condition.$lte !== "number" ||
          !(actual <= condition.$lte)
        ) {
          return false;
        }
      }
      if ("$gt" in condition && condition.$gt !== undefined) {
        if (
          typeof actual !== "number" ||
          typeof condition.$gt !== "number" ||
          !(actual > condition.$gt)
        ) {
          return false;
        }
      }
      if ("$gte" in condition && condition.$gte !== undefined) {
        if (
          typeof actual !== "number" ||
          typeof condition.$gte !== "number" ||
          !(actual >= condition.$gte)
        ) {
          return false;
        }
      }
    }
  }

  return true;
}

export class MockVectorize implements VectorizeIndex {
  readonly dimensions: number;
  private readonly indexId: string;
  private readonly indexName: string;
  private readonly indexedMetadataKeys: Set<string> | null;
  private readonly vectors = new Map<string, StoredVectorRecord>();

  constructor(options: MockVectorizeOptions = {}) {
    this.dimensions = options.dimensions ?? VECTOR_DIMENSIONS;
    this.indexId = options.indexId ?? "mock-vectorize-id";
    this.indexName = options.indexName ?? "mock-vectorize";
    this.indexedMetadataKeys = options.indexedMetadataKeys
      ? new Set(options.indexedMetadataKeys)
      : null;
  }

  clear(): void {
    this.vectors.clear();
  }

  async describe(): Promise<MockVectorizeDetails> {
    const count = this.vectors.size;
    return {
      id: this.indexId,
      name: this.indexName,
      config: {
        dimensions: this.dimensions,
        metric: "cosine",
      },
      vectorsCount: count,
      vectorCount: count,
      dimensions: this.dimensions,
    };
  }

  async insert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation> {
    if (vectors.length > MAX_VECTORIZE_BATCH_SIZE) {
      throw new Error(`Vectorize insert batch exceeds ${MAX_VECTORIZE_BATCH_SIZE} vectors`);
    }
    const prepared: StoredVectorRecord[] = [];
    for (const vec of vectors) {
      assertValidVectorId(vec.id);
      if (this.vectors.has(vec.id)) {
        throw new Error(`Vector with id '${vec.id}' already exists`);
      }
      const values = assertValidVectorValues(vec.values, this.dimensions);
      prepared.push({
        id: vec.id,
        values,
        ...(vec.namespace !== undefined ? { namespace: vec.namespace } : {}),
        ...(vec.metadata !== undefined ? { metadata: cloneMetadata(vec.metadata) } : {}),
      });
    }
    const ids: string[] = [];
    for (const record of prepared) {
      this.vectors.set(record.id, record);
      ids.push(record.id);
    }
    return { ids, count: ids.length };
  }

  async upsert(vectors: VectorizeVector[]): Promise<VectorizeVectorMutation> {
    if (vectors.length > MAX_VECTORIZE_BATCH_SIZE) {
      throw new Error(`Vectorize upsert batch exceeds ${MAX_VECTORIZE_BATCH_SIZE} vectors`);
    }
    const prepared: StoredVectorRecord[] = [];
    for (const vec of vectors) {
      assertValidVectorId(vec.id);
      const values = assertValidVectorValues(vec.values, this.dimensions);
      prepared.push({
        id: vec.id,
        values,
        ...(vec.namespace !== undefined ? { namespace: vec.namespace } : {}),
        ...(vec.metadata !== undefined ? { metadata: cloneMetadata(vec.metadata) } : {}),
      });
    }
    const ids: string[] = [];
    for (const record of prepared) {
      this.vectors.set(record.id, record);
      ids.push(record.id);
    }
    return { ids, count: ids.length };
  }

  async query(
    vector: VectorFloatArray | number[],
    options: VectorizeQueryOptions = {},
  ): Promise<VectorizeMatches> {
    const queryValues = assertValidVectorValues(vector, this.dimensions);
    const topK = options.topK ?? 10;
    if (!Number.isInteger(topK) || topK < 0) {
      throw new Error("topK must be a non-negative integer");
    }
    if (topK === 0) {
      return { matches: [], count: 0 };
    }

    const scored: Array<{ record: StoredVectorRecord; score: number }> = [];
    for (const record of this.vectors.values()) {
      if (options.namespace !== undefined && record.namespace !== options.namespace) {
        continue;
      }
      if (!matchesMetadataFilter(record.metadata, options.filter)) {
        continue;
      }
      const score = cosineSimilarity(queryValues, record.values);
      scored.push({ record, score });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0;
    });

    const returnValues = options.returnValues === true;
    const returnMetadata = options.returnMetadata ?? "none";

    const matches: VectorizeMatch[] = scored.slice(0, topK).map(({ record, score }) => {
      const match: VectorizeMatch = {
        id: record.id,
        score,
        ...(record.namespace !== undefined ? { namespace: record.namespace } : {}),
      };
      if (returnValues) {
        match.values = [...record.values];
      }
      if (returnMetadata === "all" || returnMetadata === true) {
        const meta = cloneMetadata(record.metadata);
        if (meta !== undefined) {
          match.metadata = meta;
        }
      } else if (returnMetadata === "indexed") {
        const meta = filterMetadataKeys(record.metadata, this.indexedMetadataKeys);
        if (meta !== undefined) {
          match.metadata = meta;
        }
      }
      return match;
    });

    return {
      matches,
      count: matches.length,
    };
  }

  async deleteByIds(ids: string[]): Promise<VectorizeVectorMutation> {
    if (ids.length > MAX_VECTORIZE_BATCH_SIZE) {
      throw new Error(`Vectorize deleteByIds batch exceeds ${MAX_VECTORIZE_BATCH_SIZE} ids`);
    }
    const deletedIds: string[] = [];
    for (const id of ids) {
      assertValidVectorId(id);
      if (this.vectors.delete(id)) {
        deletedIds.push(id);
      }
    }
    return {
      ids: deletedIds,
      count: deletedIds.length,
    };
  }

  async getByIds(ids: string[]): Promise<VectorizeVector[]> {
    if (ids.length > MAX_VECTORIZE_BATCH_SIZE) {
      throw new Error(`Vectorize getByIds batch exceeds ${MAX_VECTORIZE_BATCH_SIZE} ids`);
    }
    const results: VectorizeVector[] = [];
    for (const id of ids) {
      assertValidVectorId(id);
      const record = this.vectors.get(id);
      if (record) {
        results.push({
          id: record.id,
          values: [...record.values],
          ...(record.namespace !== undefined ? { namespace: record.namespace } : {}),
          ...(record.metadata !== undefined ? { metadata: cloneMetadata(record.metadata) } : {}),
        });
      }
    }
    return results;
  }
}

let sharedMockVectorize: MockVectorize | undefined;

export function getSharedMockVectorize(): MockVectorize {
  if (!sharedMockVectorize) {
    sharedMockVectorize = new MockVectorize();
  }
  return sharedMockVectorize;
}

export function resetSharedMockVectorize(): void {
  sharedMockVectorize?.clear();
  sharedMockVectorize = undefined;
}

export function isLocalVectorizeStubError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = error.message;
  return (
    /needs to be run remotely/i.test(msg) ||
    /do not support local development/i.test(msg) ||
    /remote bindings/i.test(msg)
  );
}

export interface ResolveVectorizeOptions {
  binding?: VectorizeIndex;
  fallbackMock?: VectorizeIndex;
  useMock?: boolean;
}

export function resolveVectorizeBinding(options: ResolveVectorizeOptions = {}): VectorizeIndex {
  if (options.useMock) {
    return options.fallbackMock ?? getSharedMockVectorize();
  }

  if (!options.binding) {
    if (options.fallbackMock) {
      return options.fallbackMock;
    }
    throw new Error("VECTORIZE binding is not configured");
  }

  const fallback = options.fallbackMock;
  if (!fallback) {
    return options.binding;
  }

  const primary = options.binding;
  let useFallback = false;

  const invokeWithFallback = async <T>(
    runPrimary: () => Promise<T>,
    runFallback: () => Promise<T>,
  ): Promise<T> => {
    if (useFallback) {
      return runFallback();
    }
    try {
      return await runPrimary();
    } catch (error) {
      if (isLocalVectorizeStubError(error)) {
        useFallback = true;
        return runFallback();
      }
      throw error;
    }
  };

  return {
    describe: () =>
      invokeWithFallback(
        () => primary.describe(),
        () => fallback.describe(),
      ),
    query: (vector, queryOptions) =>
      invokeWithFallback(
        () => primary.query(vector, queryOptions),
        () => fallback.query(vector, queryOptions),
      ),
    insert: (vectors) =>
      invokeWithFallback(
        () => primary.insert(vectors),
        () => fallback.insert(vectors),
      ),
    upsert: (vectors) =>
      invokeWithFallback(
        () => primary.upsert(vectors),
        () => fallback.upsert(vectors),
      ),
    deleteByIds: (ids) =>
      invokeWithFallback(
        () => primary.deleteByIds(ids),
        () => fallback.deleteByIds(ids),
      ),
    getByIds: (ids) =>
      invokeWithFallback(
        () => primary.getByIds(ids),
        () => fallback.getByIds(ids),
      ),
  };
}
