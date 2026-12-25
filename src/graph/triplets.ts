import type { EmbeddingProvider } from "../ai/embeddings";
import { assertGroupAllowed, assertUtf8MaxBytes } from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { resolveTargetTenantId } from "../db/tenants";
import type { EdgeRecord, EntityRecord } from "../db/types";
import { canonicalJson } from "../lib/canonical-json";
import { sha256Hex } from "../lib/crypto";
import { ServiceError } from "../services/errors";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";
import { normalizeEntityName } from "./entity-resolution";

export { normalizeEntityName };

export interface TripletEntityInput {
  uuid?: string;
  name: string;
  labels?: string[];
  summary?: string;
  attributes?: Record<string, unknown> | null;
}

export interface TripletEdgeInput {
  uuid?: string;
  name: string;
  fact: string;
  valid_at?: string | null;
  invalid_at?: string | null;
  expired_at?: string | null;
  attributes?: Record<string, unknown> | null;
}

export interface AddTripletInput {
  tenantId?: string;
  groupId?: string;
  sourceEntity: TripletEntityInput;
  targetEntity: TripletEntityInput;
  edge: TripletEdgeInput;
}

export interface AddTripletEntityResult {
  uuid: string;
  name: string;
  normalized_name: string;
  labels: string[];
  summary: string;
  text_sha256: string;
  created: boolean;
  embedded: boolean;
}

export interface AddTripletEdgeResult {
  uuid: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  text_sha256: string;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  created: boolean;
  embedded: boolean;
}

export interface AddTripletResult {
  tenant_id: string;
  group_id: string;
  source_entity: AddTripletEntityResult;
  target_entity: AddTripletEntityResult;
  edge: AddTripletEdgeResult;
  embedded_count: number;
  vector_ids: string[];
}

export interface AddTripletDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  embedding: EmbeddingProvider;
}

interface ResolvedEntityDraft {
  uuid: string;
  name: string;
  normalizedName: string;
  labels: string[];
  labelsJson: string;
  summary: string;
  text: string;
  textSha256: string;
  attributesJson: string | null;
  createdAt: string;
  updatedAt: string;
  created: boolean;
  needsEmbed: boolean;
  existing: EntityRecord | null;
}

function assertNonEmptyTrimmedString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertOptionalId(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string when provided`);
  }
  return value.trim();
}

function assertOptionalNullableTimestamp(value: unknown, field: string): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string or null`);
  }
  return value.trim();
}

function assertOptionalLabels(value: unknown, field: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AuthError(400, "invalid_input", `${field} must be an array of strings`);
  }
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new AuthError(400, "invalid_input", `${field} entries must be non-empty strings`);
    }
    const trimmed = item.trim();
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function assertOptionalAttributes(
  value: unknown,
  field: string,
): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AuthError(400, "invalid_input", `${field} must be a plain object or null`);
  }
  return value as Record<string, unknown>;
}

function parseLabelsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function attributesJsonEqual(a: string | null, b: string | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  try {
    return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b));
  } catch {
    return false;
  }
}

async function buildEntityDraft(
  entityInput: TripletEntityInput,
  fieldPrefix: string,
  existing: EntityRecord | null,
  explicitUuid: string | undefined,
  matchedByNormalizedName: boolean,
  nowIso: string,
): Promise<ResolvedEntityDraft> {
  const inputName = assertNonEmptyTrimmedString(entityInput.name, `${fieldPrefix}.name`);
  const name = matchedByNormalizedName && existing ? existing.name : inputName;
  const normalizedName = normalizeEntityName(name);
  const inputLabels = assertOptionalLabels(entityInput.labels, `${fieldPrefix}.labels`);
  if (entityInput.summary !== undefined && typeof entityInput.summary !== "string") {
    throw new AuthError(400, "invalid_input", `${fieldPrefix}.summary must be a string`);
  }
  const inputAttributes = assertOptionalAttributes(
    entityInput.attributes,
    `${fieldPrefix}.attributes`,
  );

  const uuid = existing ? existing.uuid : (explicitUuid ?? crypto.randomUUID());
  const labels =
    inputLabels !== undefined
      ? inputLabels
      : existing
        ? parseLabelsJson(existing.labels)
        : ["Entity"];
  const labelsJson = JSON.stringify(labels);
  const summary =
    entityInput.summary !== undefined ? entityInput.summary : existing ? existing.summary : "";
  const attributesJson =
    inputAttributes !== undefined
      ? inputAttributes === null
        ? null
        : JSON.stringify(inputAttributes)
      : existing
        ? existing.attributes
        : null;

  const text = `${name}\n${summary}`;
  const textSha256 = await sha256Hex(text);
  const needsEmbed = existing === null || existing.text_sha256 !== textSha256;

  return {
    uuid,
    name,
    normalizedName,
    labels,
    labelsJson,
    summary,
    text,
    textSha256,
    attributesJson,
    createdAt: existing ? existing.created_at : nowIso,
    updatedAt: nowIso,
    created: existing === null,
    needsEmbed,
    existing,
  };
}

async function lookupEntityInD1(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
  uuid: string | undefined,
  normalizedName: string,
): Promise<EntityRecord | null> {
  if (uuid !== undefined) {
    const row = await db
      .prepare(
        `SELECT tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
         FROM entities
         WHERE tenant_id = ? AND uuid = ?
         LIMIT 1`,
      )
      .bind(tenantId, uuid)
      .first<EntityRecord>();

    if (!row) {
      return null;
    }

    assertGroupAllowed(auth, row.group_id);
    if (row.group_id !== groupId) {
      throw new AuthError(
        400,
        "invalid_input",
        `Entity '${uuid}' belongs to group '${row.group_id}', not '${groupId}'`,
      );
    }
    return row;
  }

  const row = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
       FROM entities
       WHERE tenant_id = ? AND group_id = ? AND normalized_name = ?
       ORDER BY created_at ASC, uuid ASC
       LIMIT 1`,
    )
    .bind(tenantId, groupId, normalizedName)
    .first<EntityRecord>();

  return row ?? null;
}

async function lookupEdgeInD1(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
  uuid: string,
): Promise<EdgeRecord | null> {
  const row = await db
    .prepare(
      `SELECT tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
       FROM edges
       WHERE tenant_id = ? AND uuid = ?
       LIMIT 1`,
    )
    .bind(tenantId, uuid)
    .first<EdgeRecord>();

  if (!row) {
    return null;
  }

  assertGroupAllowed(auth, row.group_id);
  if (row.group_id !== groupId) {
    throw new AuthError(
      400,
      "invalid_input",
      `Edge '${uuid}' belongs to group '${row.group_id}', not '${groupId}'`,
    );
  }
  return row;
}

export async function addTriplet(
  deps: AddTripletDeps,
  auth: AuthContext,
  input: AddTripletInput,
): Promise<AddTripletResult> {
  const effectiveRequestedTenantId =
    input.tenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(deps.db, auth, effectiveRequestedTenantId);

  const groupId = input.groupId ?? "main";
  assertUtf8MaxBytes(groupId, "group_id", MAX_IDENTIFIER_BYTES);
  assertGroupAllowed(auth, groupId);

  if (!input.sourceEntity || typeof input.sourceEntity !== "object") {
    throw new AuthError(400, "invalid_input", "sourceEntity is required");
  }
  if (!input.targetEntity || typeof input.targetEntity !== "object") {
    throw new AuthError(400, "invalid_input", "targetEntity is required");
  }
  if (!input.edge || typeof input.edge !== "object") {
    throw new AuthError(400, "invalid_input", "edge is required");
  }

  const sourceUuidInput = assertOptionalId(input.sourceEntity.uuid, "sourceEntity.uuid");
  const targetUuidInput = assertOptionalId(input.targetEntity.uuid, "targetEntity.uuid");
  const edgeUuidInput = assertOptionalId(input.edge.uuid, "edge.uuid");

  const sourceNameCheck = assertNonEmptyTrimmedString(input.sourceEntity.name, "sourceEntity.name");
  const targetNameCheck = assertNonEmptyTrimmedString(input.targetEntity.name, "targetEntity.name");
  const edgeName = assertNonEmptyTrimmedString(input.edge.name, "edge.name");
  const edgeFact = assertNonEmptyTrimmedString(input.edge.fact, "edge.fact");

  const edgeValidAtInput = assertOptionalNullableTimestamp(input.edge.valid_at, "edge.valid_at");
  const edgeInvalidAtInput = assertOptionalNullableTimestamp(
    input.edge.invalid_at,
    "edge.invalid_at",
  );
  const edgeExpiredAtInput = assertOptionalNullableTimestamp(
    input.edge.expired_at,
    "edge.expired_at",
  );
  const edgeAttributesInput = assertOptionalAttributes(input.edge.attributes, "edge.attributes");

  const nowIso = new Date().toISOString();

  const sourceExisting = await lookupEntityInD1(
    deps.db,
    auth,
    tenantId,
    groupId,
    sourceUuidInput,
    normalizeEntityName(sourceNameCheck),
  );
  const sourceDraft = await buildEntityDraft(
    input.sourceEntity,
    "sourceEntity",
    sourceExisting,
    sourceUuidInput,
    sourceUuidInput === undefined && sourceExisting !== null,
    nowIso,
  );

  const targetNormalizedName = normalizeEntityName(targetNameCheck);
  const isSameAsSource =
    (targetUuidInput !== undefined && targetUuidInput === sourceDraft.uuid) ||
    (targetUuidInput === undefined && targetNormalizedName === sourceDraft.normalizedName);

  let targetDraft: ResolvedEntityDraft;
  if (isSameAsSource) {
    const mergedTargetInput: TripletEntityInput = {
      ...input.targetEntity,
      name: targetUuidInput === undefined ? sourceDraft.name : input.targetEntity.name,
      labels: input.targetEntity.labels ?? sourceDraft.labels,
      summary: input.targetEntity.summary ?? sourceDraft.summary,
    };
    targetDraft = await buildEntityDraft(
      mergedTargetInput,
      "targetEntity",
      sourceExisting,
      sourceDraft.uuid,
      targetUuidInput === undefined,
      nowIso,
    );
  } else {
    const targetExisting = await lookupEntityInD1(
      deps.db,
      auth,
      tenantId,
      groupId,
      targetUuidInput,
      targetNormalizedName,
    );
    targetDraft = await buildEntityDraft(
      input.targetEntity,
      "targetEntity",
      targetExisting,
      targetUuidInput,
      targetUuidInput === undefined && targetExisting !== null,
      nowIso,
    );
  }

  // Deduplicate entity embedding/upsert when source and target share the same UUID.
  // If both point to the same UUID, the target draft carries the final persisted text.
  const finalSourceDraft = isSameAsSource ? targetDraft : sourceDraft;

  const existingEdge =
    edgeUuidInput !== undefined
      ? await lookupEdgeInD1(deps.db, auth, tenantId, groupId, edgeUuidInput)
      : null;

  const edgeUuid = existingEdge ? existingEdge.uuid : (edgeUuidInput ?? crypto.randomUUID());
  const edgeText = `${edgeName}\n${edgeFact}`;
  const edgeTextSha256 = await sha256Hex(edgeText);
  const edgeNeedsEmbed = existingEdge === null || existingEdge.text_sha256 !== edgeTextSha256;

  const validAt =
    edgeValidAtInput !== undefined
      ? edgeValidAtInput
      : existingEdge
        ? existingEdge.valid_at
        : nowIso;
  const invalidAt =
    edgeInvalidAtInput !== undefined ? edgeInvalidAtInput : (existingEdge?.invalid_at ?? null);
  const expiredAt =
    edgeExpiredAtInput !== undefined
      ? edgeExpiredAtInput
      : edgeInvalidAtInput !== undefined
        ? edgeInvalidAtInput
          ? nowIso
          : null
        : (existingEdge?.expired_at ?? null);
  const edgeAttributesJson =
    edgeAttributesInput !== undefined
      ? edgeAttributesInput === null
        ? null
        : JSON.stringify(edgeAttributesInput)
      : (existingEdge?.attributes ?? null);
  const episodesJson = existingEdge ? existingEdge.episodes : "[]";
  const edgeCreatedAt = existingEdge ? existingEdge.created_at : nowIso;

  if (existingEdge !== null) {
    const edgeMatches =
      finalSourceDraft.uuid === existingEdge.source_node_uuid &&
      targetDraft.uuid === existingEdge.target_node_uuid &&
      edgeName === existingEdge.name &&
      edgeFact === existingEdge.fact &&
      validAt === existingEdge.valid_at &&
      invalidAt === existingEdge.invalid_at &&
      expiredAt === existingEdge.expired_at &&
      attributesJsonEqual(edgeAttributesJson, existingEdge.attributes);
    if (!edgeMatches) {
      throw new ServiceError(
        409,
        "edge_conflict",
        `Edge '${edgeUuid}' already exists with different endpoints, fact, temporal state, or attributes. Use delete_entity_edge before recreating it.`,
      );
    }
  }

  const embedItems: Array<{ kind: "e" | "f"; uuid: string; text: string }> = [];
  if (finalSourceDraft.needsEmbed) {
    embedItems.push({
      kind: "e",
      uuid: finalSourceDraft.uuid,
      text: finalSourceDraft.text,
    });
  }
  if (!isSameAsSource && targetDraft.needsEmbed) {
    embedItems.push({
      kind: "e",
      uuid: targetDraft.uuid,
      text: targetDraft.text,
    });
  }
  if (edgeNeedsEmbed) {
    embedItems.push({
      kind: "f",
      uuid: edgeUuid,
      text: edgeText,
    });
  }

  let vectorRecords: VectorUpsertRecord[] = [];
  if (embedItems.length > 0) {
    const vectors = await deps.embedding.embed(embedItems.map((item) => item.text));
    if (vectors.length !== embedItems.length) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vectors for ${embedItems.length} inputs`,
      );
    }
    vectorRecords = embedItems.map((item, idx) => {
      const values = vectors[idx];
      if (!values) {
        throw new Error(`Missing embedding vector at index ${idx}`);
      }
      return {
        kind: item.kind,
        uuid: item.uuid,
        values,
      };
    });
  }

  const entityUpsertSql = `
    INSERT INTO entities (
      tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, attributes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, uuid) DO UPDATE SET
      name = excluded.name,
      normalized_name = excluded.normalized_name,
      labels = excluded.labels,
      summary = excluded.summary,
      text_sha256 = excluded.text_sha256,
      attributes = excluded.attributes,
      updated_at = excluded.updated_at
  `;

  const statements: D1PreparedStatement[] = [
    deps.db
      .prepare(entityUpsertSql)
      .bind(
        tenantId,
        finalSourceDraft.uuid,
        groupId,
        finalSourceDraft.name,
        finalSourceDraft.normalizedName,
        finalSourceDraft.labelsJson,
        finalSourceDraft.summary,
        finalSourceDraft.textSha256,
        finalSourceDraft.attributesJson,
        finalSourceDraft.createdAt,
        finalSourceDraft.updatedAt,
      ),
  ];

  if (!isSameAsSource) {
    statements.push(
      deps.db
        .prepare(entityUpsertSql)
        .bind(
          tenantId,
          targetDraft.uuid,
          groupId,
          targetDraft.name,
          targetDraft.normalizedName,
          targetDraft.labelsJson,
          targetDraft.summary,
          targetDraft.textSha256,
          targetDraft.attributesJson,
          targetDraft.createdAt,
          targetDraft.updatedAt,
        ),
    );
  }

  if (existingEdge === null) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO NOTHING`,
        )
        .bind(
          tenantId,
          edgeUuid,
          groupId,
          finalSourceDraft.uuid,
          targetDraft.uuid,
          edgeName,
          edgeFact,
          edgeTextSha256,
          episodesJson,
          edgeCreatedAt,
          validAt,
          invalidAt,
          expiredAt,
          edgeAttributesJson,
        ),
    );
  }

  let vectorIds: string[] = [];
  if (vectorRecords.length > 0) {
    const mutation = await deps.vectorize.upsertRecords(tenantId, groupId, vectorRecords);
    vectorIds = mutation.ids;
  }

  await deps.db.batch(statements);

  return {
    tenant_id: tenantId,
    group_id: groupId,
    source_entity: {
      uuid: finalSourceDraft.uuid,
      name: finalSourceDraft.name,
      normalized_name: finalSourceDraft.normalizedName,
      labels: finalSourceDraft.labels,
      summary: finalSourceDraft.summary,
      text_sha256: finalSourceDraft.textSha256,
      created: finalSourceDraft.created,
      embedded: finalSourceDraft.needsEmbed,
    },
    target_entity: {
      uuid: targetDraft.uuid,
      name: targetDraft.name,
      normalized_name: targetDraft.normalizedName,
      labels: targetDraft.labels,
      summary: targetDraft.summary,
      text_sha256: targetDraft.textSha256,
      created: targetDraft.created,
      embedded: targetDraft.needsEmbed,
    },
    edge: {
      uuid: edgeUuid,
      source_node_uuid: finalSourceDraft.uuid,
      target_node_uuid: targetDraft.uuid,
      name: edgeName,
      fact: edgeFact,
      text_sha256: edgeTextSha256,
      valid_at: validAt,
      invalid_at: invalidAt,
      expired_at: expiredAt,
      created: existingEdge === null,
      embedded: edgeNeedsEmbed,
    },
    embedded_count: embedItems.length,
    vector_ids: vectorIds,
  };
}
