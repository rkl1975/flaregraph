import {
  type AuthContext,
  AuthError,
  assertUtf8MaxBytes,
  MAX_IDENTIFIER_BYTES,
  resolveReadableGroupIds,
  sha256Hex,
} from "../auth/keys";
import {
  assertValidVectorValues,
  MAX_VECTOR_ID_BYTES,
  MAX_VECTORIZE_BATCH_SIZE,
  VECTOR_DIMENSIONS,
} from "./constants";

export type VectorKind = "e" | "f" | "c";
export type VectorKindLabel = "entity" | "fact" | "community";

export interface VectorUpsertRecord {
  kind: VectorKind;
  uuid: string;
  values: number[];
}

export interface VectorDeleteRecord {
  kind: VectorKind;
  uuid: string;
}

export interface VectorMutationResult {
  ids: string[];
  count: number;
}

export interface QueryScopedParams {
  vector: number[];
  kind: VectorKindLabel;
  groupIds?: string[];
  topK?: number;
  returnValues?: boolean;
}

export interface ScopedVectorMatch {
  id: string;
  uuid: string;
  score: number;
  tenantId: string;
  groupId: string;
  kind: VectorKindLabel;
  values?: number[];
}

export interface VectorIndexDescribeResult extends VectorizeIndexDetails {
  vectorCount: number;
  dimensions: number;
}

const textEncoder = new TextEncoder();

const KIND_TO_LABEL: Record<VectorKind, VectorKindLabel> = {
  e: "entity",
  f: "fact",
  c: "community",
};

const LABEL_TO_KIND: Record<VectorKindLabel, VectorKind> = {
  entity: "e",
  fact: "f",
  community: "c",
};

export function kindToLabel(kind: VectorKind): VectorKindLabel {
  return KIND_TO_LABEL[kind];
}

export function labelToKind(label: VectorKindLabel): VectorKind {
  return LABEL_TO_KIND[label];
}

function assertValidKind(kind: string): asserts kind is VectorKind {
  if (kind !== "e" && kind !== "f" && kind !== "c") {
    throw new AuthError(400, "invalid_input", `Invalid vector kind: ${kind}`);
  }
}

function assertValidKindLabel(kind: string): asserts kind is VectorKindLabel {
  if (kind !== "entity" && kind !== "fact" && kind !== "community") {
    throw new AuthError(400, "invalid_input", `Invalid vector kind label: ${kind}`);
  }
}

const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPACT_UUID_PATTERN = /^[0-9a-f]{32}$/;

async function buildVectorId(tenantId: string, kind: VectorKind, uuid32: string): Promise<string> {
  const tenantHash16 = (await sha256Hex(tenantId)).slice(0, 16);
  const vectorId = `${tenantHash16}:${kind}:${uuid32}`;
  if (textEncoder.encode(vectorId).byteLength > MAX_VECTOR_ID_BYTES) {
    throw new Error(`Generated vector id exceeded ${MAX_VECTOR_ID_BYTES} UTF-8 bytes`);
  }
  return vectorId;
}

function assertValidVectorIdInputs(tenantId: string, kind: string, uuid: string): void {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertValidKind(kind);
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new AuthError(400, "invalid_input", "uuid must be a non-empty string");
  }
}

export async function toVectorId(
  tenantId: string,
  kind: VectorKind,
  uuid: string,
): Promise<string> {
  assertValidVectorIdInputs(tenantId, kind, uuid);

  const uuid32 = CANONICAL_UUID_PATTERN.test(uuid)
    ? uuid.replaceAll("-", "")
    : (await sha256Hex(uuid)).slice(0, 32);
  return buildVectorId(tenantId, kind, uuid32);
}

async function toLegacyVectorId(tenantId: string, kind: VectorKind, uuid: string): Promise<string> {
  assertValidVectorIdInputs(tenantId, kind, uuid);

  const raw = uuid.replaceAll("-", "").toLowerCase();
  const uuid32 = COMPACT_UUID_PATTERN.test(raw) ? raw : (await sha256Hex(uuid)).slice(0, 32);
  return buildVectorId(tenantId, kind, uuid32);
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function addLegacyVectorIdCandidate(
  candidates: Map<string, Set<string>>,
  legacyId: string,
  uuid: string,
): void {
  const owners = candidates.get(legacyId) ?? new Set<string>();
  owners.add(uuid);
  candidates.set(legacyId, owners);
}

async function findOwnedLegacyVectorIds(
  vectorize: VectorizeIndex,
  candidates: Map<string, Set<string>>,
): Promise<string[]> {
  const candidateIds = Array.from(candidates.keys());
  if (candidateIds.length === 0) {
    return [];
  }

  const ownedIds: string[] = [];
  for (const batch of chunkArray(candidateIds, MAX_VECTORIZE_BATCH_SIZE)) {
    const storedVectors = await vectorize.getByIds(batch);
    for (const vector of storedVectors) {
      const owners = candidates.get(vector.id);
      const metadataUuid = vector.metadata?.uuid;
      if (owners && typeof metadataUuid === "string" && owners.has(metadataUuid)) {
        ownedIds.push(vector.id);
      }
    }
  }
  return ownedIds;
}

export class TenantVectorizeClient {
  private readonly vectorize: VectorizeIndex;

  constructor(vectorize: VectorizeIndex) {
    if (!vectorize) {
      throw new Error("VectorizeIndex binding is required");
    }
    this.vectorize = vectorize;
  }

  async upsertRecords(
    tenantId: string,
    groupId: string,
    records: readonly VectorUpsertRecord[],
  ): Promise<VectorMutationResult> {
    assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    assertUtf8MaxBytes(groupId, "group_id", MAX_IDENTIFIER_BYTES);

    if (records.length === 0) {
      return { ids: [], count: 0 };
    }

    const prepared: VectorizeVector[] = [];
    const legacyCandidates = new Map<string, Set<string>>();
    for (const record of records) {
      assertValidKind(record.kind);
      const values = assertValidVectorValues(record.values, VECTOR_DIMENSIONS);
      const id = await toVectorId(tenantId, record.kind, record.uuid);
      const legacyId = await toLegacyVectorId(tenantId, record.kind, record.uuid);
      if (legacyId !== id) {
        addLegacyVectorIdCandidate(legacyCandidates, legacyId, record.uuid);
      }
      prepared.push({
        id,
        values,
        metadata: {
          tenant_id: tenantId,
          group_id: groupId,
          kind: kindToLabel(record.kind),
          uuid: record.uuid,
        },
      });
    }

    const ownedLegacyIds = await findOwnedLegacyVectorIds(this.vectorize, legacyCandidates);
    if (ownedLegacyIds.length > 0) {
      await this.deleteByIds(ownedLegacyIds);
    }

    const ids: string[] = [];
    let count = 0;
    for (const batch of chunkArray(prepared, MAX_VECTORIZE_BATCH_SIZE)) {
      const mutation = (await this.vectorize.upsert(batch)) as {
        ids?: string[];
        count?: number;
        mutationId?: string;
      };
      const batchIds = Array.isArray(mutation?.ids) ? mutation.ids : batch.map((v) => v.id);
      ids.push(...batchIds);
      count += typeof mutation?.count === "number" ? mutation.count : batchIds.length;
    }

    return { ids, count };
  }

  async queryScoped(auth: AuthContext, params: QueryScopedParams): Promise<ScopedVectorMatch[]> {
    assertUtf8MaxBytes(auth.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    assertValidKindLabel(params.kind);
    const queryVector = assertValidVectorValues(params.vector, VECTOR_DIMENSIONS);

    const allowedGroups = resolveReadableGroupIds(auth, params.groupIds);
    if (allowedGroups !== null && allowedGroups.length === 0) {
      throw new AuthError(403, "group_forbidden", "API key denies all groups");
    }

    const filter: VectorizeVectorMetadataFilter = {
      tenant_id: auth.tenantId,
      kind: params.kind,
    };

    if (allowedGroups !== null) {
      if (allowedGroups.length === 1 && allowedGroups[0] !== undefined) {
        filter.group_id = allowedGroups[0];
      } else {
        filter.group_id = { $in: allowedGroups };
      }
    }

    const topK = params.topK ?? 10;
    const response = await this.vectorize.query(queryVector, {
      topK,
      filter,
      returnMetadata: "all",
      returnValues: params.returnValues ?? false,
    });

    const matches: ScopedVectorMatch[] = [];
    for (const match of response.matches) {
      const metadata = match.metadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        continue;
      }

      const tenantId = metadata.tenant_id;
      const groupId = metadata.group_id;
      const kind = metadata.kind;
      const uuid = metadata.uuid;

      if (tenantId !== auth.tenantId) {
        continue;
      }
      if (kind !== params.kind) {
        continue;
      }
      if (typeof groupId !== "string" || typeof uuid !== "string" || uuid.length === 0) {
        continue;
      }
      if (allowedGroups !== null && !allowedGroups.includes(groupId)) {
        continue;
      }
      if (
        auth.kind !== "bootstrap" &&
        auth.allowedGroupIds !== null &&
        !auth.allowedGroupIds.includes(groupId)
      ) {
        continue;
      }

      const result: ScopedVectorMatch = {
        id: match.id,
        uuid,
        score: match.score,
        tenantId,
        groupId,
        kind,
      };
      if (params.returnValues && match.values !== undefined) {
        result.values = Array.isArray(match.values) ? [...match.values] : Array.from(match.values);
      }
      matches.push(result);
    }

    return matches;
  }

  async deleteByIds(ids: readonly string[]): Promise<VectorMutationResult> {
    if (ids.length === 0) {
      return { ids: [], count: 0 };
    }

    for (const id of ids) {
      assertUtf8MaxBytes(id, "vector_id", MAX_VECTOR_ID_BYTES);
    }

    const deletedIds: string[] = [];
    let count = 0;
    for (const batch of chunkArray(ids, MAX_VECTORIZE_BATCH_SIZE)) {
      const mutation = (await this.vectorize.deleteByIds(batch)) as {
        ids?: string[];
        count?: number;
        mutationId?: string;
      };
      const batchIds = Array.isArray(mutation?.ids) ? mutation.ids : [...batch];
      deletedIds.push(...batchIds);
      count += typeof mutation?.count === "number" ? mutation.count : batchIds.length;
    }

    return { ids: deletedIds, count };
  }

  async deleteByRecords(
    tenantId: string,
    records: readonly VectorDeleteRecord[],
  ): Promise<VectorMutationResult> {
    assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    if (records.length === 0) {
      return { ids: [], count: 0 };
    }

    const currentIds: string[] = [];
    const legacyCandidates = new Map<string, Set<string>>();
    for (const record of records) {
      const currentId = await toVectorId(tenantId, record.kind, record.uuid);
      const legacyId = await toLegacyVectorId(tenantId, record.kind, record.uuid);
      currentIds.push(currentId);
      if (legacyId !== currentId) {
        addLegacyVectorIdCandidate(legacyCandidates, legacyId, record.uuid);
      }
    }

    const ownedLegacyIds = await findOwnedLegacyVectorIds(this.vectorize, legacyCandidates);
    return this.deleteByIds([...currentIds, ...ownedLegacyIds]);
  }

  async describe(): Promise<VectorIndexDescribeResult> {
    const details = await this.vectorize.describe();
    const record = details as VectorizeIndexDetails & {
      vectorCount?: number;
      dimensions?: number;
    };
    const vectorCount =
      typeof record.vectorCount === "number" ? record.vectorCount : details.vectorsCount;
    const dimensions =
      typeof record.dimensions === "number"
        ? record.dimensions
        : "dimensions" in details.config
          ? details.config.dimensions
          : VECTOR_DIMENSIONS;

    return {
      ...details,
      vectorCount,
      dimensions,
    };
  }
}
