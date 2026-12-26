import type { EmbeddingProvider } from "../ai/embeddings";
import { assertGroupAllowed, assertUtf8MaxBytes } from "../auth/scopes";
import { type AuthContext, AuthError, MAX_IDENTIFIER_BYTES } from "../auth/types";
import { resolveTargetTenantId } from "../db/tenants";
import type { EntityRecord } from "../db/types";
import { ServiceError } from "../services/errors";
import type { TenantVectorizeClient, VectorUpsertRecord } from "../vector/client";
import { computeEdgeTextSha256, normalizeEntityName } from "./text";
import {
  createTripletEdgeInsertStatement,
  createTripletEntityUpsertStatement,
  lookupEdgeInD1,
  lookupEntityInD1,
  readEdgeByUuidInD1,
} from "./triplet-store";
import {
  type AddTripletInput,
  assertNonEmptyTrimmedString,
  assertOptionalAttributes,
  assertOptionalId,
  assertOptionalNullableTimestamp,
  buildEntityDraft,
  edgeMatchesExisting,
  type ResolvedEntityDraft,
  type TripletEntityInput,
} from "./triplet-validation";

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

export async function addTriplet(
  deps: AddTripletDeps,
  auth: AuthContext,
  input: AddTripletInput,
): Promise<AddTripletResult> {
  const tenantId = await resolveTargetTenantId(deps.db, auth, input.tenantId);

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
  let isSameAsSource =
    (targetUuidInput !== undefined && targetUuidInput === sourceDraft.uuid) ||
    (targetUuidInput === undefined && targetNormalizedName === sourceDraft.normalizedName);

  const buildSameEntityTargetDraft = (
    targetExistingEntity: EntityRecord | null,
  ): Promise<ResolvedEntityDraft> => {
    const mergedTargetInput: TripletEntityInput = {
      ...input.targetEntity,
      name: targetUuidInput === undefined ? sourceDraft.name : input.targetEntity.name,
      labels: input.targetEntity.labels ?? sourceDraft.labels,
      summary: input.targetEntity.summary ?? sourceDraft.summary,
      attributes:
        input.targetEntity.attributes !== undefined
          ? input.targetEntity.attributes
          : input.sourceEntity.attributes,
    };
    return buildEntityDraft(
      mergedTargetInput,
      "targetEntity",
      targetExistingEntity,
      sourceDraft.uuid,
      false,
      nowIso,
    );
  };

  let targetDraft: ResolvedEntityDraft;
  if (isSameAsSource) {
    targetDraft = await buildSameEntityTargetDraft(sourceExisting);
  } else {
    const targetExisting = await lookupEntityInD1(
      deps.db,
      auth,
      tenantId,
      groupId,
      targetUuidInput,
      targetNormalizedName,
    );
    if (targetExisting !== null && targetExisting.uuid === sourceDraft.uuid) {
      isSameAsSource = true;
      targetDraft = await buildSameEntityTargetDraft(targetExisting);
    } else {
      targetDraft = await buildEntityDraft(
        input.targetEntity,
        "targetEntity",
        targetExisting,
        targetUuidInput,
        targetUuidInput === undefined && targetExisting !== null,
        nowIso,
      );
    }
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
  const edgeTextSha256 = await computeEdgeTextSha256(edgeName, edgeFact);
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
        ? edgeInvalidAtInput === null
          ? null
          : existingEdge && existingEdge.invalid_at === edgeInvalidAtInput
            ? (existingEdge.expired_at ?? nowIso)
            : nowIso
        : (existingEdge?.expired_at ?? null);
  const edgeAttributesJson =
    edgeAttributesInput !== undefined
      ? edgeAttributesInput === null
        ? null
        : JSON.stringify(edgeAttributesInput)
      : (existingEdge?.attributes ?? null);
  const episodesJson = existingEdge ? existingEdge.episodes : "[]";
  const edgeCreatedAt = existingEdge ? existingEdge.created_at : nowIso;

  if (
    existingEdge !== null &&
    !edgeMatchesExisting(existingEdge, {
      sourceNodeUuid: finalSourceDraft.uuid,
      targetNodeUuid: targetDraft.uuid,
      name: edgeName,
      fact: edgeFact,
      validAt,
      invalidAt,
      expiredAt,
      attributesJson: edgeAttributesJson,
    })
  ) {
    throw new ServiceError(
      409,
      "edge_conflict",
      `Edge '${edgeUuid}' already exists with different endpoints, fact, temporal state, or attributes. Use delete_entity_edge before recreating it.`,
    );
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

  const statements: D1PreparedStatement[] = [
    createTripletEntityUpsertStatement(
      deps.db,
      tenantId,
      groupId,
      finalSourceDraft.needsEmbed ? { ...finalSourceDraft, textSha256: "" } : finalSourceDraft,
    ),
  ];

  if (!isSameAsSource) {
    statements.push(
      createTripletEntityUpsertStatement(
        deps.db,
        tenantId,
        groupId,
        targetDraft.needsEmbed ? { ...targetDraft, textSha256: "" } : targetDraft,
      ),
    );
  }

  let edgeStmtIdx = -1;
  if (existingEdge === null) {
    edgeStmtIdx = statements.length;
    statements.push(
      createTripletEdgeInsertStatement(deps.db, {
        tenantId,
        uuid: edgeUuid,
        groupId,
        sourceNodeUuid: finalSourceDraft.uuid,
        targetNodeUuid: targetDraft.uuid,
        name: edgeName,
        fact: edgeFact,
        textSha256: edgeNeedsEmbed ? "" : edgeTextSha256,
        episodesJson,
        createdAt: edgeCreatedAt,
        validAt,
        invalidAt,
        expiredAt,
        attributesJson: edgeAttributesJson,
      }),
    );
  }

  let batchResults: D1Result[];
  try {
    batchResults = await deps.db.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/NOT NULL constraint failed:\s*(?:entities|edges)\.group_id/i.test(msg)) {
      throw new ServiceError(
        409,
        "group_conflict",
        "Concurrent cross-group conflict detected while writing triplet",
      );
    }
    throw err;
  }

  let edgeCreated = existingEdge === null;
  let finalEdgeNeedsEmbed = edgeNeedsEmbed;
  let recordsToUpsert = vectorRecords;

  if (existingEdge === null && edgeStmtIdx >= 0) {
    const edgeChanges = Number(batchResults[edgeStmtIdx]?.meta?.changes ?? 0);
    if (edgeChanges === 0) {
      const persistedEdge = await readEdgeByUuidInD1(deps.db, tenantId, edgeUuid);
      if (persistedEdge) {
        if (persistedEdge.group_id !== groupId) {
          assertGroupAllowed(auth, persistedEdge.group_id);
          throw new ServiceError(
            409,
            "group_conflict",
            "Concurrent cross-group conflict detected while writing edge",
          );
        }
        if (
          !edgeMatchesExisting(persistedEdge, {
            sourceNodeUuid: finalSourceDraft.uuid,
            targetNodeUuid: targetDraft.uuid,
            name: edgeName,
            fact: edgeFact,
            validAt,
            invalidAt,
            expiredAt,
            attributesJson: edgeAttributesJson,
          })
        ) {
          throw new ServiceError(
            409,
            "edge_conflict",
            `Edge '${edgeUuid}' already exists with different endpoints, fact, temporal state, or attributes. Use delete_entity_edge before recreating it.`,
          );
        }
        edgeCreated = false;
        if (persistedEdge.text_sha256 === edgeTextSha256) {
          finalEdgeNeedsEmbed = false;
          recordsToUpsert = vectorRecords.filter(
            (rec) => !(rec.kind === "f" && rec.uuid === edgeUuid),
          );
        }
      } else {
        throw new ServiceError(
          409,
          "edge_conflict",
          `Concurrent delete detected while writing edge '${edgeUuid}'`,
        );
      }
    }
  }

  let vectorIds: string[] = [];
  if (recordsToUpsert.length > 0) {
    const mutation = await deps.vectorize.upsertRecords(tenantId, groupId, recordsToUpsert);
    vectorIds = mutation.ids;
  }

  const stampStatements: D1PreparedStatement[] = [];
  if (finalSourceDraft.needsEmbed) {
    stampStatements.push(
      deps.db
        .prepare(
          "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(finalSourceDraft.textSha256, tenantId, groupId, finalSourceDraft.uuid),
    );
  }
  if (!isSameAsSource && targetDraft.needsEmbed) {
    stampStatements.push(
      deps.db
        .prepare(
          "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(targetDraft.textSha256, tenantId, groupId, targetDraft.uuid),
    );
  }
  if (finalEdgeNeedsEmbed) {
    stampStatements.push(
      deps.db
        .prepare(
          "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
        )
        .bind(edgeTextSha256, tenantId, groupId, edgeUuid),
    );
  }
  if (stampStatements.length > 0) {
    await deps.db.batch(stampStatements);
  }

  const canReadStored = auth.kind === "bootstrap" || auth.scopes.includes("read");
  const formatEntityResult = (
    draft: ResolvedEntityDraft,
    entityInput: TripletEntityInput,
  ): AddTripletEntityResult => {
    if (canReadStored || draft.created) {
      return {
        uuid: draft.uuid,
        name: draft.name,
        normalized_name: draft.normalizedName,
        labels: draft.labels,
        summary: draft.summary,
        text_sha256: draft.textSha256,
        created: draft.created,
        embedded: draft.needsEmbed,
      };
    }
    const callerName = entityInput.name.trim();
    return {
      uuid: draft.uuid,
      name: callerName,
      normalized_name: normalizeEntityName(callerName),
      labels: entityInput.labels !== undefined ? draft.labels : [],
      summary: entityInput.summary !== undefined ? draft.summary : "",
      text_sha256: "",
      created: false,
      embedded: draft.needsEmbed,
    };
  };

  return {
    tenant_id: tenantId,
    group_id: groupId,
    source_entity: formatEntityResult(finalSourceDraft, input.sourceEntity),
    target_entity: formatEntityResult(targetDraft, input.targetEntity),
    edge: {
      uuid: edgeUuid,
      source_node_uuid: finalSourceDraft.uuid,
      target_node_uuid: targetDraft.uuid,
      name: edgeName,
      fact: edgeFact,
      text_sha256: canReadStored || edgeCreated ? edgeTextSha256 : "",
      valid_at: canReadStored || edgeCreated || edgeValidAtInput !== undefined ? validAt : null,
      invalid_at:
        canReadStored || edgeCreated || edgeInvalidAtInput !== undefined ? invalidAt : null,
      expired_at:
        canReadStored || edgeCreated || edgeExpiredAtInput !== undefined ? expiredAt : null,
      created: edgeCreated,
      embedded: finalEdgeNeedsEmbed,
    },
    embedded_count: recordsToUpsert.length,
    vector_ids: vectorIds,
  };
}
