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
const LEGACY_LOOKUP_BATCH_SIZE = 50;

function formatVectorId(tenantHash16: string, kind: VectorKind, uuid32: string): string {
  const vectorId = `${tenantHash16}:${kind}:${uuid32}`;
  if (textEncoder.encode(vectorId).byteLength > MAX_VECTOR_ID_BYTES) {
    throw new Error(`Generated vector id exceeded ${MAX_VECTOR_ID_BYTES} UTF-8 bytes`);
  }
  return vectorId;
}

function assertValidVectorUuid(uuid: string): void {
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new AuthError(400, "invalid_input", "uuid must be a non-empty string");
  }
}

function assertValidVectorIdInputs(tenantId: string, kind: string, uuid: string): void {
  assertUtf8MaxBytes(tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertValidKind(kind);
  assertValidVectorUuid(uuid);
}

async function resolveVectorIds(
  tenantHash16: string,
  kind: VectorKind,
  uuid: string,
): Promise<{ currentId: string; legacyId: string | null }> {
  if (CANONICAL_UUID_PATTERN.test(uuid)) {
    return {
      currentId: formatVectorId(tenantHash16, kind, uuid.replaceAll("-", "")),
      legacyId: null,
    };
  }

  const hashed32 = (await sha256Hex(uuid)).slice(0, 32);
  const currentId = formatVectorId(tenantHash16, kind, hashed32);
  const strippedLower = uuid.replaceAll("-", "").toLowerCase();
  const legacyId = COMPACT_UUID_PATTERN.test(strippedLower)
    ? formatVectorId(tenantHash16, kind, strippedLower)
    : null;
  return {
    currentId,
    legacyId: legacyId !== null && legacyId !== currentId ? legacyId : null,
  };
}

export async function toVectorId(
  tenantId: string,
  kind: VectorKind,
  uuid: string,
): Promise<string> {
  assertValidVectorIdInputs(tenantId, kind, uuid);
  const tenantHash16 = (await sha256Hex(tenantId)).slice(0, 16);
  return (await resolveVectorIds(tenantHash16, kind, uuid)).currentId;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

interface LegacyVectorCandidate {
  kindLabel: VectorKindLabel;
  uuids: Set<string>;
}

function addLegacyVectorIdCandidate(
  candidates: Map<string, LegacyVectorCandidate>,
  legacyId: string,
  kindLabel: VectorKindLabel,
  uuid: string,
): void {
  const existing = candidates.get(legacyId);
  if (existing) {
    existing.uuids.add(uuid);
    return;
  }
  candidates.set(legacyId, { kindLabel, uuids: new Set([uuid]) });
}

async function findOwnedLegacyVectorIds(
  vectorize: VectorizeIndex,
  tenantId: string,
  candidates: Map<string, LegacyVectorCandidate>,
  expectedGroupId?: string,
): Promise<string[]> {
  const candidateIds = Array.from(candidates.keys());
  if (candidateIds.length === 0) {
    return [];
  }

  const ownedIds: string[] = [];
  for (const batch of chunkArray(candidateIds, LEGACY_LOOKUP_BATCH_SIZE)) {
    const storedVectors = await vectorize.getByIds(batch);
    for (const vector of storedVectors) {
      const candidate = candidates.get(vector.id);
      const metadata = vector.metadata;
      if (!candidate || !metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        continue;
      }
      if (
        metadata.tenant_id === tenantId &&
        metadata.kind === candidate.kindLabel &&
        (expectedGroupId === undefined || metadata.group_id === expectedGroupId) &&
        typeof metadata.uuid === "string" &&
        candidate.uuids.has(metadata.uuid)
      ) {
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

    const tenantHash16 = (await sha256Hex(tenantId)).slice(0, 16);
    const prepared: VectorizeVector[] = [];
    const upsertedIdSet = new Set<string>();
    const legacyCandidates = new Map<string, LegacyVectorCandidate>();
    for (const record of records) {
      assertValidKind(record.kind);
      assertValidVectorUuid(record.uuid);
      const values = assertValidVectorValues(record.values, VECTOR_DIMENSIONS);
      const kindLabel = kindToLabel(record.kind);
      const { currentId, legacyId } = await resolveVectorIds(
        tenantHash16,
        record.kind,
        record.uuid,
      );
      upsertedIdSet.add(currentId);
      if (legacyId !== null) {
        addLegacyVectorIdCandidate(legacyCandidates, legacyId, kindLabel, record.uuid);
      }
      prepared.push({
        id: currentId,
        values,
        metadata: {
          tenant_id: tenantId,
          group_id: groupId,
          kind: kindLabel,
          uuid: record.uuid,
        },
      });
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

    for (const upsertedId of upsertedIdSet) {
      legacyCandidates.delete(upsertedId);
    }
    const ownedLegacyIds = await findOwnedLegacyVectorIds(
      this.vectorize,
      tenantId,
      legacyCandidates,
      groupId,
    );
    if (ownedLegacyIds.length > 0) {
      await this.deleteByIds(ownedLegacyIds);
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

    const tenantHash16 = (await sha256Hex(tenantId)).slice(0, 16);
    const currentIds: string[] = [];
    const currentIdSet = new Set<string>();
    const legacyCandidates = new Map<string, LegacyVectorCandidate>();
    for (const record of records) {
      assertValidKind(record.kind);
      assertValidVectorUuid(record.uuid);
      const { currentId, legacyId } = await resolveVectorIds(
        tenantHash16,
        record.kind,
        record.uuid,
      );
      currentIds.push(currentId);
      currentIdSet.add(currentId);
      if (legacyId !== null) {
        addLegacyVectorIdCandidate(
          legacyCandidates,
          legacyId,
          kindToLabel(record.kind),
          record.uuid,
        );
      }
    }

    for (const currentId of currentIdSet) {
      legacyCandidates.delete(currentId);
    }
    const ownedLegacyIds = await findOwnedLegacyVectorIds(
      this.vectorize,
      tenantId,
      legacyCandidates,
    );
    return this.deleteByIds(Array.from(new Set([...currentIds, ...ownedLegacyIds])));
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
