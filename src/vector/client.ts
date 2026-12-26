import { assertUtf8MaxBytes, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { chunkArray, compareLex } from "../lib/collections";
import { sha256Hex } from "../lib/crypto";
import {
  assertValidVectorValues,
  MAX_VECTOR_ID_BYTES,
  MAX_VECTORIZE_BATCH_SIZE,
  MAX_VECTORIZE_FILTER_BYTES,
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

export function kindToLabel(kind: VectorKind): VectorKindLabel {
  return KIND_TO_LABEL[kind];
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

function buildScopedGroupFilters(
  tenantId: string,
  kind: VectorKindLabel,
  allowedGroups: readonly string[] | null,
): VectorizeVectorMetadataFilter[] {
  if (allowedGroups === null) {
    return [{ tenant_id: tenantId, kind }];
  }
  if (allowedGroups.length === 1 && allowedGroups[0] !== undefined) {
    return [{ tenant_id: tenantId, kind, group_id: allowedGroups[0] }];
  }

  const filters: VectorizeVectorMetadataFilter[] = [];
  let batch: string[] = [];

  const toFilter = (groups: string[]): VectorizeVectorMetadataFilter =>
    groups.length === 1 && groups[0] !== undefined
      ? { tenant_id: tenantId, kind, group_id: groups[0] }
      : { tenant_id: tenantId, kind, group_id: { $in: groups } };

  for (const groupId of allowedGroups) {
    const candidate = [...batch, groupId];
    const byteLength = textEncoder.encode(JSON.stringify(toFilter(candidate))).byteLength;
    if (batch.length > 0 && byteLength > MAX_VECTORIZE_FILTER_BYTES) {
      filters.push(toFilter(batch));
      batch = [groupId];
    } else {
      batch = candidate;
    }
  }
  if (batch.length > 0) {
    filters.push(toFilter(batch));
  }
  return filters;
}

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

async function computeVectorId(
  tenantHash16: string,
  kind: VectorKind,
  uuid: string,
): Promise<string> {
  if (CANONICAL_UUID_PATTERN.test(uuid)) {
    return formatVectorId(tenantHash16, kind, uuid.replaceAll("-", ""));
  }

  const hashed32 = (await sha256Hex(uuid)).slice(0, 32);
  // Prefix hashed non-canonical IDs with "h" (52 bytes <= 64) so they never share
  // the canonical 32-hex UUID namespace (SEC-002).
  return formatVectorId(tenantHash16, kind, `h${hashed32}`);
}

export async function toVectorId(
  tenantId: string,
  kind: VectorKind,
  uuid: string,
): Promise<string> {
  assertValidVectorIdInputs(tenantId, kind, uuid);
  const tenantHash16 = (await sha256Hex(tenantId)).slice(0, 16);
  return computeVectorId(tenantHash16, kind, uuid);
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
    for (const record of records) {
      assertValidKind(record.kind);
      assertValidVectorUuid(record.uuid);
      const values = assertValidVectorValues(record.values, VECTOR_DIMENSIONS);
      const kindLabel = kindToLabel(record.kind);
      const currentId = await computeVectorId(tenantHash16, record.kind, record.uuid);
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

    return { ids, count };
  }

  async queryScoped(auth: AuthContext, params: QueryScopedParams): Promise<ScopedVectorMatch[]> {
    assertUtf8MaxBytes(auth.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
    if (auth.tenantId === "__platform__") {
      throw new AuthError(
        400,
        "invalid_input",
        "Reserved platform sentinel tenant_id is not permitted for vector queries",
      );
    }
    assertValidKindLabel(params.kind);
    const queryVector = assertValidVectorValues(params.vector, VECTOR_DIMENSIONS);

    const allowedGroups = resolveReadableGroupIds(auth, params.groupIds);
    if (allowedGroups !== null && allowedGroups.length === 0) {
      throw new AuthError(403, "group_forbidden", "API key denies all groups");
    }

    const filters = buildScopedGroupFilters(auth.tenantId, params.kind, allowedGroups);
    const topK = params.topK ?? 10;
    const responses = await Promise.all(
      filters.map((filter) =>
        this.vectorize.query(queryVector, {
          topK,
          filter,
          returnMetadata: "all",
          returnValues: params.returnValues ?? false,
        }),
      ),
    );

    const matchesById = new Map<string, ScopedVectorMatch>();
    for (const response of responses) {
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

        const existing = matchesById.get(match.id);
        if (existing && existing.score >= match.score) {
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
          result.values = Array.isArray(match.values)
            ? [...match.values]
            : Array.from(match.values);
        }
        matchesById.set(match.id, result);
      }
    }

    const matches = Array.from(matchesById.values());
    if (filters.length > 1) {
      matches.sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return compareLex(a.id, b.id);
      });
      return matches.slice(0, topK);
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
    for (const record of records) {
      assertValidKind(record.kind);
      assertValidVectorUuid(record.uuid);
      currentIds.push(await computeVectorId(tenantHash16, record.kind, record.uuid));
    }

    return this.deleteByIds(Array.from(new Set(currentIds)));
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
