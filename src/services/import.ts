import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { runD1Batches } from "../db/batch";
import {
  buildImportUpsertStatements,
  fetchExistingGroupsByUuid,
  fetchExistingHashes,
  type PreparedImportEdge,
  type PreparedImportEntity,
  type PreparedImportEpisode,
} from "../db/import-statements";
import { getTenantById } from "../db/tenants";
import type { TenantRecord } from "../db/types";
import { computeEdgeTextSha256, computeEntityTextSha256, normalizeEntityName } from "../graph/text";
import { sha256Hex } from "../lib/crypto";
import { type ImportRecordsInput, ImportRecordsSchema } from "../schemas/admin";
import { detectSecretInUnknownValue } from "../security/ingest-hygiene";
import type { VectorUpsertRecord } from "../vector/client";
import { parseInput, ServiceError } from "./errors";
import { resolveAiForTenant, resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

export interface ImportRecordsResult {
  tenant_id: string;
  imported: { episodes: number; entities: number; episode_entities: number; edges: number };
  embedded_count: number;
  vector_count: number;
}

interface PendingHashStamp {
  table: "entities" | "edges";
  uuid: string;
  groupId: string;
  finalSha: string;
}

interface PreparedImportBatch {
  episodes: PreparedImportEpisode[];
  entities: PreparedImportEntity[];
  edges: PreparedImportEdge[];
  embeddedCount: number;
  vectorsByGroup: Map<string, VectorUpsertRecord[]>;
  pendingHashStamps: PendingHashStamp[];
}

function collectBatchGroupMap(
  items: readonly { uuid: string; group_id: string }[],
  kind: "episode" | "entity" | "edge",
): Map<string, string> {
  const groups = new Map<string, string>();
  for (const item of items) {
    const prior = groups.get(item.uuid);
    if (prior !== undefined) {
      if (prior !== item.group_id) {
        throw new ServiceError(
          409,
          "group_conflict",
          `Conflicting group_id values for ${kind} '${item.uuid}' in import batch`,
        );
      }
      throw new ServiceError(
        400,
        "invalid_input",
        `Duplicate ${kind} uuid '${item.uuid}' in import batch`,
      );
    }
    groups.set(item.uuid, item.group_id);
  }
  return groups;
}

function assertNoGroupMove(
  auth: AuthContext,
  items: readonly { uuid: string; group_id: string }[],
  existingGroups: Map<string, string>,
  kind: "episode" | "entity" | "edge",
): void {
  for (const item of items) {
    const existingGroup = existingGroups.get(item.uuid);
    if (existingGroup !== undefined && existingGroup !== item.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing ${kind} '${item.uuid}' across groups`,
      );
    }
  }
}

function assertLinkGroups(
  auth: AuthContext,
  groupId: string,
  first: string | undefined,
  second: string | undefined,
  missingMsg: string,
  mismatchStatus: 400 | 403,
  mismatchCode: string,
  mismatchMsg: string,
): void {
  if (!first || !second) {
    throw new ServiceError(400, "invalid_reference", missingMsg);
  }
  assertGroupAllowed(auth, first);
  assertGroupAllowed(auth, second);
  if (first !== groupId || second !== groupId) {
    throw new ServiceError(mismatchStatus, mismatchCode, mismatchMsg);
  }
}

async function validateImportReferences(
  db: D1Database,
  auth: AuthContext,
  targetTenantId: string,
  parsed: ImportRecordsInput,
  edgeUuids: string[],
): Promise<void> {
  const incomingEpisodeGroups = collectBatchGroupMap(parsed.episodes, "episode");
  const incomingEntityGroups = collectBatchGroupMap(parsed.entities, "entity");
  collectBatchGroupMap(parsed.edges, "edge");

  const neededEpisodeUuids = new Set<string>(parsed.episodes.map((ep) => ep.uuid));
  const neededEntityUuids = new Set<string>(parsed.entities.map((e) => e.uuid));
  for (const ee of parsed.episode_entities) {
    neededEpisodeUuids.add(ee.episode_uuid);
    neededEntityUuids.add(ee.entity_uuid);
  }
  for (const edge of parsed.edges) {
    neededEntityUuids.add(edge.source_node_uuid);
    neededEntityUuids.add(edge.target_node_uuid);
  }

  const [existingEpisodeGroups, existingEntityGroups, existingEdgeGroups] = await Promise.all([
    fetchExistingGroupsByUuid(db, "episodes", targetTenantId, [...neededEpisodeUuids]),
    fetchExistingGroupsByUuid(db, "entities", targetTenantId, [...neededEntityUuids]),
    fetchExistingGroupsByUuid(db, "edges", targetTenantId, edgeUuids),
  ]);

  assertNoGroupMove(auth, parsed.episodes, existingEpisodeGroups, "episode");
  assertNoGroupMove(auth, parsed.entities, existingEntityGroups, "entity");
  assertNoGroupMove(auth, parsed.edges, existingEdgeGroups, "edge");

  const epGroups = new Map([...existingEpisodeGroups, ...incomingEpisodeGroups]);
  const entGroups = new Map([...existingEntityGroups, ...incomingEntityGroups]);

  for (const ee of parsed.episode_entities) {
    assertLinkGroups(
      auth,
      ee.group_id,
      epGroups.get(ee.episode_uuid),
      entGroups.get(ee.entity_uuid),
      "Referenced episode or entity does not exist",
      403,
      "group_forbidden",
      "Cannot link episode_entities across different groups",
    );
  }

  for (const edge of parsed.edges) {
    assertLinkGroups(
      auth,
      edge.group_id,
      entGroups.get(edge.source_node_uuid),
      entGroups.get(edge.target_node_uuid),
      "Referenced source or target entity does not exist",
      400,
      "invalid_reference",
      "Edge endpoints must belong to the same group as the edge",
    );
  }
}

async function prepareAndEmbedImportBatch(
  deps: ServiceRuntimeDeps,
  tenant: TenantRecord,
  parsed: ImportRecordsInput,
  edgeUuids: string[],
  nowIso: string,
): Promise<PreparedImportBatch> {
  const entityUuids = parsed.entities.map((e) => e.uuid);
  const [existingEntityHashes, existingEdgeHashes] = await Promise.all([
    fetchExistingHashes(deps.db, "entities", tenant.id, entityUuids),
    fetchExistingHashes(deps.db, "edges", tenant.id, edgeUuids),
  ]);

  const episodes = await Promise.all(
    parsed.episodes.map(async (ep) => ({
      ...ep,
      content_sha256: await sha256Hex(ep.content),
      created_at: ep.created_at ?? nowIso,
    })),
  );

  const embedItems: Array<{ kind: "e" | "f"; uuid: string; groupId: string; text: string }> = [];
  const pendingHashStamps: PendingHashStamp[] = [];
  const toAttrJson = (attrs: Record<string, unknown> | null | undefined) =>
    attrs ? JSON.stringify(attrs) : null;
  const entities = await Promise.all(
    parsed.entities.map(async (e) => {
      const sha = await computeEntityTextSha256(e.name, e.summary);
      const needsEmbed = existingEntityHashes.get(e.uuid) !== sha;
      if (needsEmbed) {
        embedItems.push({
          kind: "e",
          uuid: e.uuid,
          groupId: e.group_id,
          text: `${e.name}\n${e.summary}`,
        });
        pendingHashStamps.push({
          table: "entities",
          uuid: e.uuid,
          groupId: e.group_id,
          finalSha: sha,
        });
      }
      return {
        ...e,
        normalized_name: e.normalized_name ?? normalizeEntityName(e.name),
        labels_json: JSON.stringify(e.labels),
        text_sha256: needsEmbed ? "" : sha,
        attributes_json: toAttrJson(e.attributes),
        created_at: e.created_at ?? nowIso,
        updated_at: e.updated_at ?? nowIso,
      };
    }),
  );

  const edges = await Promise.all(
    parsed.edges.map(async (edge) => {
      const sha = await computeEdgeTextSha256(edge.name, edge.fact);
      const needsEmbed = existingEdgeHashes.get(edge.uuid) !== sha;
      if (needsEmbed) {
        embedItems.push({
          kind: "f",
          uuid: edge.uuid,
          groupId: edge.group_id,
          text: `${edge.name}\n${edge.fact}`,
        });
        pendingHashStamps.push({
          table: "edges",
          uuid: edge.uuid,
          groupId: edge.group_id,
          finalSha: sha,
        });
      }
      return {
        ...edge,
        text_sha256: needsEmbed ? "" : sha,
        episodes_json: JSON.stringify(edge.episodes),
        attributes_json: toAttrJson(edge.attributes),
        created_at: edge.created_at ?? nowIso,
      };
    }),
  );

  // Batch-embed changed entities/edges at 768-dim before mutating D1/Vectorize
  const vectorsByGroup = new Map<string, VectorUpsertRecord[]>();
  if (embedItems.length > 0) {
    const vectors = await resolveAiForTenant(deps, tenant).embedding.embed(
      embedItems.map((item) => item.text),
    );
    if (vectors.length !== embedItems.length) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vectors for ${embedItems.length} import records`,
      );
    }
    for (const [i, item] of embedItems.entries()) {
      const values = vectors[i];
      if (!values) continue;
      const list = vectorsByGroup.get(item.groupId) ?? [];
      list.push({ kind: item.kind, uuid: item.uuid, values });
      vectorsByGroup.set(item.groupId, list);
    }
  }

  return {
    episodes,
    entities,
    edges,
    embeddedCount: embedItems.length,
    vectorsByGroup,
    pendingHashStamps,
  };
}

export async function importRecordsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<ImportRecordsResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ImportRecordsSchema, input);
  resolveReadableGroupIds(auth);

  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  for (const list of [parsed.episodes, parsed.entities, parsed.episode_entities, parsed.edges]) {
    for (const record of list) assertGroupAllowed(auth, record.group_id);
  }

  const counts = {
    episodes: parsed.episodes.length,
    entities: parsed.entities.length,
    episode_entities: parsed.episode_entities.length,
    edges: parsed.edges.length,
  };
  if (counts.episodes + counts.entities + counts.episode_entities + counts.edges === 0) {
    return { tenant_id: targetTenantId, imported: counts, embedded_count: 0, vector_count: 0 };
  }

  const secretMatch = detectSecretInUnknownValue({
    episodes: parsed.episodes,
    entities: parsed.entities,
    episode_entities: parsed.episode_entities,
    edges: parsed.edges,
  });
  if (secretMatch) {
    throw new ServiceError(
      400,
      "secret_detected",
      `Import rejected: detected potential secret or credential (${secretMatch.category}). Remove secrets before storing in memory.`,
    );
  }

  const edgeUuids = parsed.edges.map((e) => e.uuid);
  await validateImportReferences(deps.db, auth, targetTenantId, parsed, edgeUuids);

  const nowIso = new Date(deps.nowMs?.() ?? Date.now()).toISOString();
  const prepared = await prepareAndEmbedImportBatch(deps, tenant, parsed, edgeUuids, nowIso);
  const statements = buildImportUpsertStatements(deps.db, targetTenantId, nowIso, {
    ...prepared,
    episode_entities: parsed.episode_entities,
  });

  try {
    await deps.db.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/NOT NULL constraint failed:\s*(?:episodes|entities|edges)\.group_id/i.test(msg)) {
      throw new ServiceError(
        409,
        "group_conflict",
        "Concurrent cross-group conflict detected during import",
      );
    }
    throw err;
  }

  let upsertedVectorCount = 0;
  for (const [groupId, records] of prepared.vectorsByGroup.entries()) {
    const res = await deps.vectorize.upsertRecords(targetTenantId, groupId, records);
    upsertedVectorCount += res.count;
  }

  if (prepared.pendingHashStamps.length > 0) {
    const stampStatements = prepared.pendingHashStamps.map((stamp) =>
      stamp.table === "entities"
        ? deps.db
            .prepare(
              "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
            )
            .bind(stamp.finalSha, targetTenantId, stamp.groupId, stamp.uuid)
        : deps.db
            .prepare(
              "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
            )
            .bind(stamp.finalSha, targetTenantId, stamp.groupId, stamp.uuid),
    );
    await runD1Batches(deps.db, stampStatements);
  }

  return {
    tenant_id: targetTenantId,
    imported: counts,
    embedded_count: prepared.embeddedCount,
    vector_count: upsertedVectorCount,
  };
}
