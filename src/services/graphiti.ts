import {
  type AIProviderBundle,
  resolveAIProviders,
  type TenantAIProviderConfig,
} from "../ai/provider";
import {
  assertGroupAllowed,
  assertUtf8MaxBytes,
  generateApiKey,
  MAX_IDENTIFIER_BYTES,
  resolveReadableGroupIds,
  sha256Hex,
} from "../auth/keys";
import {
  type AuthContext,
  AuthError,
  assertCanMintKey,
  requireBootstrapAdmin,
  requireScope,
  requireScopes,
  type Scope,
} from "../auth/scopes";
import { isFeatureFlagEnabled } from "../config/flags";
import {
  claimDlqEntryForReplay,
  getIngestionDlqById,
  type IngestionDlqRecord,
  listIngestionDlq,
  releaseDlqEntryClaim,
} from "../db/dlq";
import {
  type ApiKeyRecord,
  createTenant,
  type EdgeRecord,
  type EpisodeRecord,
  getApiKeyById,
  getEdgeWithGroupCheck,
  getEpisodeWithGroupCheck,
  getTenantById,
  insertApiKey,
  resolveTargetTenantId,
  revokeApiKey,
  type TenantRecord,
} from "../db/tenants";
import { normalizeEntityName } from "../graph/entity-resolution";
import { type SummarizeSagaResult, summarizeSaga } from "../graph/sagas";
import { type AddTripletResult, addTriplet } from "../graph/triplets";
import { createLogger, type StructuredLogger } from "../observability/logger";
import {
  type AddMemoryBatchInput,
  AddMemoryBatchSchema,
  type AddMemoryInput,
  AddMemorySchema,
  AddTripletSchema,
  type AddTripletSchemaInput,
  type BuildCommunitiesInput,
  BuildCommunitiesSchema,
  type ClearGraphInput,
  ClearGraphSchema,
  CreateKeySchema,
  type CreateKeySchemaInput,
  CreateTenantSchema,
  type CreateTenantSchemaInput,
  type DeleteEdgeInput,
  DeleteEdgeSchema,
  type DeleteEpisodeInput,
  DeleteEpisodeSchema,
  type GetEdgeInput,
  GetEdgeSchema,
  type GetEpisodeEntitiesInput,
  GetEpisodeEntitiesSchema,
  type GetEpisodesInput,
  GetEpisodesSchema,
  type GetStatusInput,
  GetStatusSchema,
  type ImportRecordsInput,
  ImportRecordsSchema,
  type ListCommunitiesInput,
  ListCommunitiesSchema,
  type ListDlqInput,
  ListDlqSchema,
  type ListGroupsInput,
  ListGroupsSchema,
  type ReembedGraphInput,
  ReembedGraphSchema,
  type RegisterGroupInput,
  RegisterGroupSchema,
  type ReplayDlqInput,
  ReplayDlqSchema,
  RevokeKeySchema,
  type RevokeKeySchemaInput,
  type SearchFactsInput,
  SearchFactsSchema,
  type SearchNodesInput,
  SearchNodesSchema,
  SummarizeSagaSchema,
  type SummarizeSagaSchemaInput,
} from "../schemas/graphiti";
import type { EntityRecord } from "../search/fts";
import { type ScoredFact, type ScoredNode, searchMemoryFacts, searchNodes } from "../search/hybrid";
import type { RerankerBinding } from "../search/rerank";
import {
  consumeConfirmToken,
  type IssueConfirmTokenResult,
  issueConfirmToken,
} from "../security/confirm-token";
import { detectSecretInText, normalizeEpisodeContent } from "../security/ingest-hygiene";
import type { AppEnv } from "../types/env";
import {
  TenantVectorizeClient,
  type VectorDeleteRecord,
  type VectorUpsertRecord,
} from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";
import type { AddEpisodeParams } from "../workflows/add-episode";
import type { BuildCommunitiesParams } from "../workflows/build-communities";
import { deriveIngestWorkflowId } from "../workflows/ingest-queue";
import type { ReembedGraphParams } from "../workflows/reembed-graph";
import { InputValidationError, parseInput, ServiceError, type ServiceErrorStatus } from "./errors";

export { InputValidationError, parseInput, ServiceError, type ServiceErrorStatus };

export const FREE_TIER_VECTOR_LIMIT = 6510;
export const VECTOR_CAPACITY_WARNING_RATIO = 0.8;
export const VECTOR_CAPACITY_WARNING_THRESHOLD = Math.ceil(
  FREE_TIER_VECTOR_LIMIT * VECTOR_CAPACITY_WARNING_RATIO,
); // 5208

const D1_MAX_IN_PARAMS = 90;
const D1_BATCH_STATEMENT_LIMIT = 50;

export interface ServiceRuntimeDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  ai: AIProviderBundle;
  env: AppEnv;
  logger: StructuredLogger;
  nowMs?: () => number;
}

export interface ResolveServiceDepsOverrides extends Partial<Omit<ServiceRuntimeDeps, "ai">> {
  ai?: Partial<AIProviderBundle>;
  vectorizeBinding?: VectorizeIndex;
  useMockVectorize?: boolean;
  tenant?: TenantAIProviderConfig | null;
  fetchImpl?: typeof fetch;
}

interface AiBundleMetadata {
  customProviders?: Partial<AIProviderBundle>;
  fetchImpl?: typeof fetch;
}

const aiBundleMetadata = new WeakMap<AIProviderBundle, AiBundleMetadata>();

export function resolveServiceDeps(
  env: AppEnv,
  overrides?: ResolveServiceDepsOverrides,
): ServiceRuntimeDeps {
  const effectiveEnv = overrides?.env ?? env;
  const db = overrides?.db ?? effectiveEnv.DB;
  if (!db) {
    throw new AuthError(503, "server_misconfigured", "DB binding is not configured");
  }

  let vectorize: TenantVectorizeClient;
  if (overrides?.vectorize) {
    vectorize = overrides.vectorize;
  } else {
    const binding = overrides?.vectorizeBinding ?? effectiveEnv.VECTORIZE;
    const allowMock = overrides?.useMockVectorize === true || Boolean(effectiveEnv.TEST_MIGRATIONS);
    if (!binding && !allowMock) {
      throw new AuthError(503, "server_misconfigured", "VECTORIZE binding is not configured");
    }
    vectorize = new TenantVectorizeClient(
      resolveVectorizeBinding({
        binding,
        fallbackMock: getSharedMockVectorize(),
        useMock: overrides?.useMockVectorize ?? !binding,
      }),
    );
  }

  const customAi = overrides?.ai;
  const hasFullCustomAi = Boolean(
    customAi?.embedding && customAi?.extraction && customAi?.decision,
  );
  const ai = hasFullCustomAi
    ? (customAi as AIProviderBundle)
    : resolveAIProviders(effectiveEnv, {
        tenant: overrides?.tenant,
        customProviders: customAi,
        fetchImpl: overrides?.fetchImpl,
      });

  if (!hasFullCustomAi) {
    aiBundleMetadata.set(ai, {
      customProviders: customAi,
      fetchImpl: overrides?.fetchImpl,
    });
  }

  const logger = overrides?.logger ?? createLogger({ component: "graphiti-service" });

  return {
    db,
    vectorize,
    ai,
    env: effectiveEnv,
    logger,
    ...(overrides?.nowMs ? { nowMs: overrides.nowMs } : {}),
  };
}

function resolveAiForTenant(
  deps: ServiceRuntimeDeps,
  tenant: TenantRecord | null,
): AIProviderBundle {
  const meta = aiBundleMetadata.get(deps.ai);
  if (!meta) {
    return deps.ai;
  }
  if (!tenant?.llm_provider && !tenant?.embedding_provider && !tenant?.decision_provider) {
    return deps.ai;
  }
  return resolveAIProviders(deps.env, {
    tenant,
    customProviders: meta.customProviders,
    fetchImpl: meta.fetchImpl,
  });
}

async function resolveServiceTenantId(
  db: D1Database,
  auth: AuthContext,
  requestedTenantId?: string,
): Promise<string> {
  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  return resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function runD1Batches(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  for (const batch of chunkArray(statements, D1_BATCH_STATEMENT_LIMIT)) {
    await db.batch(batch);
  }
}

function parseJsonStringArray(raw: string): string[] {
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

export interface StatusCounts {
  episodes: number;
  entities: number;
  edges: number;
  communities: number;
  sagas: number;
  dlq_pending: number;
}

export interface StatusProviderSummary {
  extraction: { provider: string; model: string };
  embedding: { provider: string; model: string };
  decision: { provider: string; model: string };
}

export interface GetStatusResult {
  status: "ok";
  tenant_id: string;
  counts: StatusCounts;
  registered_groups: string[];
  providers: StatusProviderSummary;
  vector_capacity_warning: boolean;
  vector_count?: number;
}

export interface GroupRecord {
  tenant_id: string;
  group_id: string;
  description: string | null;
  created_at: string;
}

export interface RegisterGroupResult {
  tenant_id: string;
  group_id: string;
  description: string | null;
  created_at: string;
  created: boolean;
}

export interface ListGroupsResult {
  tenant_id: string;
  groups: GroupRecord[];
  count: number;
}

async function listTenantRegisteredGroupIds(
  db: D1Database,
  tenantId: string,
  allowedGroups: string[] | null,
): Promise<string[]> {
  const groupClause =
    allowedGroups !== null ? ` AND group_id IN (${allowedGroups.map(() => "?").join(", ")})` : "";
  const bindings: unknown[] = allowedGroups !== null ? [tenantId, ...allowedGroups] : [tenantId];
  const res = await db
    .prepare(`SELECT group_id FROM groups WHERE tenant_id = ?${groupClause} ORDER BY group_id ASC`)
    .bind(...bindings)
    .all<{ group_id: string }>();
  return res.results.map((row) => row.group_id);
}

async function assertGroupRegisteredIfStrict(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
): Promise<void> {
  const allRegistered = await db
    .prepare("SELECT group_id FROM groups WHERE tenant_id = ? ORDER BY group_id ASC")
    .bind(tenantId)
    .all<{ group_id: string }>();

  if (allRegistered.results.length === 0) {
    return;
  }

  const registeredSet = new Set(allRegistered.results.map((row) => row.group_id));
  if (registeredSet.has(groupId)) {
    return;
  }

  const readable = resolveReadableGroupIds(auth);
  const visible =
    readable === null
      ? allRegistered.results.map((row) => row.group_id)
      : allRegistered.results.map((row) => row.group_id).filter((id) => readable.includes(id));

  const validList = visible.length > 0 ? visible.join(", ") : "(none)";
  throw new ServiceError(
    400,
    "unknown_group",
    `Unregistered group_id '${groupId}'. Use one of the registered groups [${validList}] or register the new project with register_group first.`,
    { valid_groups: visible },
  );
}

export async function registerGroupService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: RegisterGroupInput,
): Promise<RegisterGroupResult> {
  requireScope(auth, "write");
  const parsed = parseInput(RegisterGroupSchema, input);
  assertGroupAllowed(auth, parsed.group_id);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const nowIso = new Date(deps.nowMs?.() ?? Date.now()).toISOString();
  const initialDescription = parsed.description ?? null;

  const insertResult = await deps.db
    .prepare(
      "INSERT OR IGNORE INTO groups (tenant_id, group_id, description, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(tenantId, parsed.group_id, initialDescription, nowIso)
    .run();

  const created = (insertResult.meta.changes ?? 0) === 1;
  if (!created && parsed.description !== undefined) {
    await deps.db
      .prepare("UPDATE groups SET description = ? WHERE tenant_id = ? AND group_id = ?")
      .bind(parsed.description, tenantId, parsed.group_id)
      .run();
  }

  const saved = await deps.db
    .prepare(
      "SELECT tenant_id, group_id, description, created_at FROM groups WHERE tenant_id = ? AND group_id = ? LIMIT 1",
    )
    .bind(tenantId, parsed.group_id)
    .first<GroupRecord>();

  return {
    tenant_id: tenantId,
    group_id: parsed.group_id,
    description: saved?.description ?? initialDescription,
    created_at: saved?.created_at ?? nowIso,
    created,
  };
}

export async function listGroupsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: ListGroupsInput,
): Promise<ListGroupsResult> {
  requireScope(auth, "read");
  const parsed = parseInput(ListGroupsSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(auth);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const groupClause =
    allowedGroups !== null ? ` AND group_id IN (${allowedGroups.map(() => "?").join(", ")})` : "";
  const bindings: unknown[] = allowedGroups !== null ? [tenantId, ...allowedGroups] : [tenantId];

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, group_id, description, created_at
         FROM groups
        WHERE tenant_id = ?${groupClause}
        ORDER BY group_id ASC`,
    )
    .bind(...bindings)
    .all<GroupRecord>();

  return {
    tenant_id: tenantId,
    groups: res.results,
    count: res.results.length,
  };
}

export async function getStatusService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: GetStatusInput,
): Promise<GetStatusResult> {
  requireScope(auth, "read");
  const parsed = parseInput(GetStatusSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(auth);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const groupClause =
    allowedGroups !== null ? ` AND group_id IN (${allowedGroups.map(() => "?").join(", ")})` : "";
  const countBindings: unknown[] =
    allowedGroups !== null ? [tenantId, ...allowedGroups] : [tenantId];

  const [
    episodesRow,
    entitiesRow,
    edgesRow,
    communitiesRow,
    sagasRow,
    dlqRow,
    registeredGroups,
    vecDescribe,
  ] = await Promise.all([
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE tenant_id = ?${groupClause}`)
      .bind(...countBindings)
      .first<{ count: number }>(),
    deps.db
      .prepare(
        `SELECT COUNT(*) AS count FROM ingestion_dlq WHERE tenant_id = ? AND replayed_at IS NULL${groupClause}`,
      )
      .bind(...countBindings)
      .first<{ count: number }>(),
    listTenantRegisteredGroupIds(deps.db, tenantId, allowedGroups),
    deps.vectorize.describe(),
  ]);

  const tenantAi = resolveAiForTenant(deps, tenant);
  const vectorCount = Number(vecDescribe.vectorCount ?? 0);
  const vectorCapacityWarning = vectorCount >= VECTOR_CAPACITY_WARNING_THRESHOLD;
  const isAdmin = auth.kind === "bootstrap" || auth.scopes.includes("admin");

  return {
    status: "ok",
    tenant_id: tenantId,
    counts: {
      episodes: Number(episodesRow?.count ?? 0),
      entities: Number(entitiesRow?.count ?? 0),
      edges: Number(edgesRow?.count ?? 0),
      communities: Number(communitiesRow?.count ?? 0),
      sagas: Number(sagasRow?.count ?? 0),
      dlq_pending: Number(dlqRow?.count ?? 0),
    },
    registered_groups: registeredGroups,
    providers: {
      extraction: {
        provider: tenantAi.extraction.providerName,
        model: tenantAi.extraction.model,
      },
      embedding: {
        provider: tenantAi.embedding.providerName,
        model: tenantAi.embedding.model,
      },
      decision: {
        provider: tenantAi.decision.providerName,
        model: tenantAi.decision.model,
      },
    },
    vector_capacity_warning: vectorCapacityWarning,
    ...(isAdmin ? { vector_count: vectorCount } : {}),
  };
}

export interface AddMemoryResult {
  workflow_id: string;
  episode_uuid: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export interface AddMemoryBatchResult {
  queued: number;
  episodes: AddMemoryResult[];
}

async function prepareEpisodeParams(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: AddMemoryInput,
): Promise<AddEpisodeParams> {
  const parsed = parseInput(AddMemorySchema, input);
  const groupId = parsed.group_id;
  assertGroupAllowed(auth, groupId);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  await assertGroupRegisteredIfStrict(deps.db, auth, tenantId, groupId);

  if (parsed.uuid !== undefined) {
    const existingEpisode = await deps.db
      .prepare("SELECT group_id FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1")
      .bind(tenantId, parsed.uuid)
      .first<{ group_id: string }>();

    if (existingEpisode) {
      assertGroupAllowed(auth, existingEpisode.group_id);
      if (existingEpisode.group_id !== groupId) {
        throw new ServiceError(
          409,
          "episode_group_conflict",
          `Episode '${parsed.uuid}' already exists in group '${existingEpisode.group_id}'`,
        );
      }
    }
  }

  const episodeUuid = parsed.uuid ?? crypto.randomUUID();
  const rawContent = [parsed.episode_body, parsed.content].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (!rawContent) {
    throw new ServiceError(
      400,
      "invalid_input",
      "Either episode_body or content must be a non-empty non-whitespace string",
    );
  }

  const normalized = normalizeEpisodeContent(rawContent, parsed.source);
  if (!normalized.ok) {
    throw new ServiceError(400, normalized.code, normalized.message);
  }
  const content = normalized.content;

  for (const candidate of [parsed.name, content, parsed.source_description, parsed.agent_id]) {
    if (typeof candidate !== "string") {
      continue;
    }
    const secretMatch = detectSecretInText(candidate);
    if (secretMatch) {
      throw new ServiceError(
        400,
        "secret_detected",
        `Episode rejected: detected potential secret or credential (${secretMatch.category}). Remove secrets before storing in memory.`,
      );
    }
  }
  const nowMs = deps.nowMs?.() ?? Date.now();
  const referenceTime = parsed.reference_time ?? new Date(nowMs).toISOString();

  return {
    tenantId,
    groupId,
    episodeUuid,
    name: parsed.name,
    source: parsed.source,
    ...(parsed.source_description !== undefined
      ? { sourceDescription: parsed.source_description }
      : {}),
    createdByKeyId: auth.keyId,
    ...(parsed.agent_id !== undefined ? { agentId: parsed.agent_id } : {}),
    content,
    referenceTime,
    ...(parsed.saga !== undefined ? { saga: parsed.saga } : {}),
    ...(parsed.saga_previous_episode_uuid !== undefined
      ? { sagaPreviousEpisodeUuid: parsed.saga_previous_episode_uuid }
      : {}),
    ...(parsed.entity_types !== undefined ? { entityTypes: parsed.entity_types } : {}),
    ...(parsed.edge_types !== undefined ? { edgeTypes: parsed.edge_types } : {}),
  };
}

export async function addMemoryService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: AddMemoryInput,
): Promise<AddMemoryResult> {
  requireScope(auth, "write");
  const params = await prepareEpisodeParams(deps, auth, input);

  const useQueue =
    isFeatureFlagEnabled(deps.env.FEATURE_INGEST_QUEUE) &&
    deps.env.INGEST_QUEUE !== undefined &&
    typeof deps.env.INGEST_QUEUE.send === "function";

  if (useQueue && deps.env.INGEST_QUEUE) {
    const workflowId = await deriveIngestWorkflowId(params.tenantId, params.episodeUuid);
    await deps.env.INGEST_QUEUE.send(params);
    return {
      workflow_id: workflowId,
      episode_uuid: params.episodeUuid,
      tenant_id: params.tenantId,
      group_id: params.groupId,
      status: "queued",
    };
  }

  const workflowBinding = deps.env.ADD_EPISODE_WORKFLOW as unknown as
    | Workflow<AddEpisodeParams>
    | undefined;
  if (!workflowBinding) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "ADD_EPISODE_WORKFLOW binding is not configured",
    );
  }

  const instance = await workflowBinding.create({ params });
  return {
    workflow_id: instance.id,
    episode_uuid: params.episodeUuid,
    tenant_id: params.tenantId,
    group_id: params.groupId,
    status: "queued",
  };
}

export async function addMemoryBatchService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: AddMemoryBatchInput,
): Promise<AddMemoryBatchResult> {
  requireScope(auth, "write");
  const parsed = parseInput(AddMemoryBatchSchema, input);

  const prepared: AddEpisodeParams[] = [];
  for (const episode of parsed.episodes) {
    prepared.push(await prepareEpisodeParams(deps, auth, episode));
  }

  const useQueue =
    isFeatureFlagEnabled(deps.env.FEATURE_INGEST_QUEUE) &&
    deps.env.INGEST_QUEUE !== undefined &&
    typeof deps.env.INGEST_QUEUE.sendBatch === "function";

  if (useQueue && deps.env.INGEST_QUEUE) {
    // Cloudflare Queues caps sendBatch() at 256 KB total; chunk conservatively at 200 KB.
    const MAX_SEND_BATCH_BYTES = 200_000;
    const encoder = new TextEncoder();
    let chunk: Array<{ body: AddEpisodeParams }> = [];
    let chunkBytes = 0;

    for (const body of prepared) {
      const msgBytes = encoder.encode(JSON.stringify(body)).byteLength + 64;
      if (chunk.length > 0 && chunkBytes + msgBytes > MAX_SEND_BATCH_BYTES) {
        await deps.env.INGEST_QUEUE.sendBatch(chunk);
        chunk = [];
        chunkBytes = 0;
      }
      chunk.push({ body });
      chunkBytes += msgBytes;
    }
    if (chunk.length > 0) {
      await deps.env.INGEST_QUEUE.sendBatch(chunk);
    }

    const episodes: AddMemoryResult[] = [];
    for (const params of prepared) {
      const workflowId = await deriveIngestWorkflowId(params.tenantId, params.episodeUuid);
      episodes.push({
        workflow_id: workflowId,
        episode_uuid: params.episodeUuid,
        tenant_id: params.tenantId,
        group_id: params.groupId,
        status: "queued" as const,
      });
    }

    return {
      queued: prepared.length,
      episodes,
    };
  }

  const workflowBinding = deps.env.ADD_EPISODE_WORKFLOW as unknown as
    | Workflow<AddEpisodeParams>
    | undefined;
  if (!workflowBinding) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "ADD_EPISODE_WORKFLOW binding is not configured",
    );
  }

  const episodes: AddMemoryResult[] = [];
  for (const params of prepared) {
    const instance = await workflowBinding.create({ params });
    episodes.push({
      workflow_id: instance.id,
      episode_uuid: params.episodeUuid,
      tenant_id: params.tenantId,
      group_id: params.groupId,
      status: "queued",
    });
  }

  return {
    queued: episodes.length,
    episodes,
  };
}

export interface GetEpisodesResult {
  tenant_id: string;
  episodes: EpisodeRecord[];
  count: number;
}

export async function getEpisodesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: GetEpisodesInput,
): Promise<GetEpisodesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(GetEpisodesSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(
    auth,
    parsed.group_id !== undefined ? [parsed.group_id] : undefined,
  );
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  bindings.push(parsed.last_n);

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id, content,
              content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
         FROM episodes
        WHERE ${conditions.join(" AND ")}
        ORDER BY reference_time DESC, created_at DESC, uuid ASC
        LIMIT ?`,
    )
    .bind(...bindings)
    .all<EpisodeRecord>();

  const episodes = res.results ?? [];
  return {
    tenant_id: tenantId,
    episodes,
    count: episodes.length,
  };
}

export interface GetEpisodeEntitiesResult {
  episode: EpisodeRecord;
  entities: EntityRecord[];
  count: number;
}

export async function getEpisodeEntitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  uuidOrInput: string | GetEpisodeEntitiesInput,
): Promise<GetEpisodeEntitiesResult> {
  requireScope(auth, "read");
  const parsed =
    typeof uuidOrInput === "string"
      ? parseInput(GetEpisodeEntitiesSchema, { uuid: uuidOrInput })
      : parseInput(GetEpisodeEntitiesSchema, uuidOrInput);

  const episode = await getEpisodeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!episode) {
    throw new AuthError(404, "episode_not_found", `Episode '${parsed.uuid}' not found`);
  }

  const res = await deps.db
    .prepare(
      `SELECT e.tenant_id, e.uuid, e.group_id, e.name, e.normalized_name,
              e.labels, e.summary, e.text_sha256, e.attributes, e.created_at, e.updated_at
         FROM episode_entities ee
         JOIN entities e
           ON e.tenant_id = ee.tenant_id
          AND e.uuid = ee.entity_uuid
        WHERE ee.tenant_id = ?
          AND ee.episode_uuid = ?
        ORDER BY e.name ASC, e.uuid ASC`,
    )
    .bind(episode.tenant_id, episode.uuid)
    .all<EntityRecord>();

  const entities = res.results ?? [];
  return {
    episode,
    entities,
    count: entities.length,
  };
}

export interface DeleteEpisodeServiceInput {
  uuid: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

export interface DeleteEpisodeImpact {
  episodes: number;
  pruned_edges: number;
  deleted_edges: number;
  deleted_entities: number;
}

export interface DeleteEpisodeResult {
  deleted: true;
  tenant_id: string;
  uuid: string;
  impact: DeleteEpisodeImpact;
}

export async function deleteEpisodeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: DeleteEpisodeServiceInput,
): Promise<IssueConfirmTokenResult | DeleteEpisodeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEpisodeInput = parseInput(DeleteEpisodeSchema, {
    uuid: input?.uuid,
    tenant_id: input?.tenant_id ?? input?.tenantId,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });

  const episode = await getEpisodeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!episode) {
    throw new AuthError(404, "episode_not_found", `Episode '${parsed.uuid}' not found`);
  }

  const tenantId = episode.tenant_id;

  const groupEdgesRes = await deps.db
    .prepare(
      `SELECT uuid, source_node_uuid, target_node_uuid, episodes
         FROM edges
        WHERE tenant_id = ?
          AND group_id = ?`,
    )
    .bind(tenantId, episode.group_id)
    .all<{
      uuid: string;
      source_node_uuid: string;
      target_node_uuid: string;
      episodes: string;
    }>();

  const edgesToDelete: string[] = [];
  const edgesToPrune: Array<{ uuid: string; remainingEpisodesJson: string }> = [];
  const survivingEdgeEntityUuids = new Set<string>();

  for (const edge of groupEdgesRes.results ?? []) {
    const epList = parseJsonStringArray(edge.episodes);
    if (epList.includes(episode.uuid)) {
      const remaining = epList.filter((id) => id !== episode.uuid);
      if (remaining.length === 0) {
        edgesToDelete.push(edge.uuid);
      } else {
        edgesToPrune.push({
          uuid: edge.uuid,
          remainingEpisodesJson: JSON.stringify(remaining),
        });
        survivingEdgeEntityUuids.add(edge.source_node_uuid);
        survivingEdgeEntityUuids.add(edge.target_node_uuid);
      }
    } else {
      survivingEdgeEntityUuids.add(edge.source_node_uuid);
      survivingEdgeEntityUuids.add(edge.target_node_uuid);
    }
  }

  const linkedEntitiesRes = await deps.db
    .prepare(
      `SELECT entity_uuid
         FROM episode_entities
        WHERE tenant_id = ?
          AND episode_uuid = ?`,
    )
    .bind(tenantId, episode.uuid)
    .all<{ entity_uuid: string }>();

  const linkedEntityUuids = Array.from(
    new Set((linkedEntitiesRes.results ?? []).map((row) => row.entity_uuid)),
  );

  const entitiesWithOtherEpisodes = new Set<string>();
  for (const chunk of chunkArray(linkedEntityUuids, D1_MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const otherRes = await deps.db
      .prepare(
        `SELECT DISTINCT entity_uuid
           FROM episode_entities
          WHERE tenant_id = ?
            AND episode_uuid != ?
            AND entity_uuid IN (${placeholders})`,
      )
      .bind(tenantId, episode.uuid, ...chunk)
      .all<{ entity_uuid: string }>();

    for (const row of otherRes.results ?? []) {
      entitiesWithOtherEpisodes.add(row.entity_uuid);
    }
  }

  const orphanedEntityUuids = linkedEntityUuids.filter(
    (entityUuid) =>
      !entitiesWithOtherEpisodes.has(entityUuid) && !survivingEdgeEntityUuids.has(entityUuid),
  );

  const impact: DeleteEpisodeImpact = {
    episodes: 1,
    pruned_edges: edgesToPrune.length,
    deleted_edges: edgesToDelete.length,
    deleted_entities: orphanedEntityUuids.length,
  };

  const nowMs = deps.nowMs?.() ?? Date.now();
  const confirmParams = { tenant_id: tenantId, uuid: episode.uuid };

  if (parsed.dry_run === true) {
    return issueConfirmToken({
      db: deps.db,
      secret: deps.env.CONFIRM_TOKEN_SECRET,
      tenantId,
      keyId: auth.keyId,
      action: "delete_episode",
      params: confirmParams,
      impact: { ...impact },
      nowMs,
    });
  }

  await consumeConfirmToken({
    db: deps.db,
    secret: deps.env.CONFIRM_TOKEN_SECRET,
    tenantId,
    keyId: auth.keyId,
    action: "delete_episode",
    params: confirmParams,
    confirmToken: parsed.confirm_token,
    nowMs,
  });

  const vectorDeletes: VectorDeleteRecord[] = [
    ...edgesToDelete.map((uuid) => ({ kind: "f" as const, uuid })),
    ...orphanedEntityUuids.map((uuid) => ({ kind: "e" as const, uuid })),
  ];
  if (vectorDeletes.length > 0) {
    await deps.vectorize.deleteByRecords(tenantId, vectorDeletes);
  }

  const statements: D1PreparedStatement[] = [];
  for (const edge of edgesToPrune) {
    statements.push(
      deps.db
        .prepare("UPDATE edges SET episodes = ? WHERE tenant_id = ? AND uuid = ?")
        .bind(edge.remainingEpisodesJson, tenantId, edge.uuid),
    );
  }
  for (const edgeUuid of edgesToDelete) {
    statements.push(
      deps.db
        .prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
        .bind(tenantId, edgeUuid),
    );
  }
  for (const entityUuid of orphanedEntityUuids) {
    statements.push(
      deps.db
        .prepare("DELETE FROM entities WHERE tenant_id = ? AND uuid = ?")
        .bind(tenantId, entityUuid),
    );
  }
  statements.push(
    deps.db
      .prepare("DELETE FROM episode_entities WHERE tenant_id = ? AND episode_uuid = ?")
      .bind(tenantId, episode.uuid),
  );
  statements.push(
    deps.db
      .prepare("DELETE FROM episodes WHERE tenant_id = ? AND uuid = ?")
      .bind(tenantId, episode.uuid),
  );

  await runD1Batches(deps.db, statements);

  return {
    deleted: true,
    tenant_id: tenantId,
    uuid: episode.uuid,
    impact,
  };
}

export async function addTripletService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: AddTripletSchemaInput,
): Promise<AddTripletResult> {
  requireScope(auth, "write");
  const parsed = parseInput(AddTripletSchema, input);
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  await assertGroupRegisteredIfStrict(deps.db, auth, tenantId, parsed.group_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  return addTriplet(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
    },
    auth,
    {
      tenantId,
      groupId: parsed.group_id,
      sourceEntity: parsed.source_entity,
      targetEntity: parsed.target_entity,
      edge: parsed.edge,
    },
  );
}

export interface SearchFactsResult {
  tenant_id: string;
  facts: ScoredFact[];
  count: number;
}

export async function searchFactsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: SearchFactsInput,
): Promise<SearchFactsResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchFactsSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  const rerankEnabled = isFeatureFlagEnabled(deps.env.FEATURE_SEARCH_RERANK);
  const rerankerAi =
    rerankEnabled && parsed.rerank === true
      ? (deps.env.AI as unknown as RerankerBinding | undefined)
      : undefined;

  const facts = await searchMemoryFacts(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
      ...(rerankerAi ? { rerankerAi } : {}),
      ...(deps.env.CLOUDFLARE_AI_RERANKER_MODEL
        ? { rerankerModel: deps.env.CLOUDFLARE_AI_RERANKER_MODEL }
        : {}),
    },
    auth,
    {
      tenantId,
      query: parsed.query,
      groupIds: parsed.group_ids,
      maxFacts: parsed.max_facts,
      centerNodeUuid: parsed.center_node_uuid,
      edgeTypes: parsed.edge_types,
      onlyActive: parsed.only_active,
      validAt: parsed.valid_at,
      invalidAt: parsed.invalid_at,
      maxHops: parsed.max_hops,
      rerank: rerankEnabled && parsed.rerank === true,
      mmr: rerankEnabled && parsed.mmr === true,
      mmrLambda: parsed.mmr_lambda,
    },
  );

  return {
    tenant_id: tenantId,
    facts,
    count: facts.length,
  };
}

export interface SearchNodesResult {
  tenant_id: string;
  nodes: ScoredNode[];
  count: number;
}

export async function searchNodesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: SearchNodesInput,
): Promise<SearchNodesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(SearchNodesSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  const rerankEnabled = isFeatureFlagEnabled(deps.env.FEATURE_SEARCH_RERANK);
  const rerankerAi =
    rerankEnabled && parsed.rerank === true
      ? (deps.env.AI as unknown as RerankerBinding | undefined)
      : undefined;

  const nodes = await searchNodes(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
      ...(rerankerAi ? { rerankerAi } : {}),
      ...(deps.env.CLOUDFLARE_AI_RERANKER_MODEL
        ? { rerankerModel: deps.env.CLOUDFLARE_AI_RERANKER_MODEL }
        : {}),
    },
    auth,
    {
      tenantId,
      query: parsed.query,
      groupIds: parsed.group_ids,
      maxNodes: parsed.max_nodes,
      centerNodeUuid: parsed.center_node_uuid,
      edgeTypes: parsed.edge_types,
      onlyActive: parsed.only_active,
      maxHops: parsed.max_hops,
      rerank: rerankEnabled && parsed.rerank === true,
      mmr: rerankEnabled && parsed.mmr === true,
      mmrLambda: parsed.mmr_lambda,
    },
  );

  return {
    tenant_id: tenantId,
    nodes,
    count: nodes.length,
  };
}

export async function getEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  uuidOrInput: string | GetEdgeInput,
): Promise<EdgeRecord> {
  requireScope(auth, "read");
  const parsed =
    typeof uuidOrInput === "string"
      ? parseInput(GetEdgeSchema, { uuid: uuidOrInput })
      : parseInput(GetEdgeSchema, uuidOrInput);

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }
  return edge;
}

export interface DeleteEdgeServiceInput {
  uuid: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

export interface DeleteEdgeResult {
  deleted: true;
  tenant_id: string;
  uuid: string;
  impact: { edges: number };
}

export async function deleteEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: DeleteEdgeServiceInput,
): Promise<IssueConfirmTokenResult | DeleteEdgeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEdgeInput = parseInput(DeleteEdgeSchema, {
    uuid: input?.uuid,
    tenant_id: input?.tenant_id ?? input?.tenantId,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }

  const tenantId = edge.tenant_id;
  const impact = { edges: 1 };
  const nowMs = deps.nowMs?.() ?? Date.now();
  const confirmParams = { tenant_id: tenantId, uuid: edge.uuid };

  if (parsed.dry_run === true) {
    return issueConfirmToken({
      db: deps.db,
      secret: deps.env.CONFIRM_TOKEN_SECRET,
      tenantId,
      keyId: auth.keyId,
      action: "delete_edge",
      params: confirmParams,
      impact,
      nowMs,
    });
  }

  await consumeConfirmToken({
    db: deps.db,
    secret: deps.env.CONFIRM_TOKEN_SECRET,
    tenantId,
    keyId: auth.keyId,
    action: "delete_edge",
    params: confirmParams,
    confirmToken: parsed.confirm_token,
    nowMs,
  });

  await deps.vectorize.deleteByRecords(tenantId, [{ kind: "f", uuid: edge.uuid }]);
  await deps.db
    .prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
    .bind(tenantId, edge.uuid)
    .run();

  return {
    deleted: true,
    tenant_id: tenantId,
    uuid: edge.uuid,
    impact,
  };
}

export interface BuildCommunitiesResult {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function buildCommunitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: BuildCommunitiesInput,
): Promise<BuildCommunitiesResult> {
  requireScope(auth, "write");
  const parsed = parseInput(BuildCommunitiesSchema, input ?? {});
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const workflowBinding = deps.env.BUILD_COMMUNITIES_WORKFLOW as unknown as
    | Workflow<BuildCommunitiesParams>
    | undefined;
  if (!workflowBinding) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "BUILD_COMMUNITIES_WORKFLOW binding is not configured",
    );
  }

  const instance = await workflowBinding.create({
    params: { tenantId, groupId: parsed.group_id },
  });

  return {
    workflow_id: instance.id,
    tenant_id: tenantId,
    group_id: parsed.group_id,
    status: "queued",
  };
}

export interface CommunityRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  summary: string;
  member_entity_uuids: string;
  text_sha256: string;
  created_at: string;
  updated_at: string;
}

export interface ListCommunitiesResult {
  tenant_id: string;
  communities: CommunityRecord[];
  count: number;
}

export async function listCommunitiesService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: ListCommunitiesInput,
): Promise<ListCommunitiesResult> {
  requireScope(auth, "read");
  const parsed = parseInput(ListCommunitiesSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(
    auth,
    parsed.group_id !== undefined ? [parsed.group_id] : undefined,
  );
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  bindings.push(parsed.limit);

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, summary, member_entity_uuids,
              text_sha256, created_at, updated_at
         FROM communities
        WHERE ${conditions.join(" AND ")}
        ORDER BY updated_at DESC, uuid ASC
        LIMIT ?`,
    )
    .bind(...bindings)
    .all<CommunityRecord>();

  const communities = res.results ?? [];
  return {
    tenant_id: tenantId,
    communities,
    count: communities.length,
  };
}

export async function summarizeSagaService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: SummarizeSagaSchemaInput,
): Promise<SummarizeSagaResult> {
  requireScope(auth, "write");
  const parsed = parseInput(SummarizeSagaSchema, input);
  assertGroupAllowed(auth, parsed.group_id);

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  return summarizeSaga(
    {
      db: deps.db,
      extraction: tenantAi.extraction,
      ...(deps.nowMs ? { now: () => new Date(deps.nowMs?.() ?? Date.now()) } : {}),
    },
    auth,
    {
      tenantId,
      groupId: parsed.group_id,
      sagaName: parsed.saga_name,
    },
  );
}

export interface ClearGraphServiceInput {
  tenantId?: string;
  tenant_id?: string;
  groupId?: string;
  group_id?: string;
  groupIds?: string[];
  group_ids?: string[];
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

export interface ClearGraphImpact {
  episodes: number;
  entities: number;
  edges: number;
  communities: number;
  sagas: number;
  episode_entities: number;
}

export interface ClearGraphResult {
  cleared: true;
  tenant_id: string;
  group_ids: string[] | "all";
  impact: ClearGraphImpact;
}

export async function clearGraphService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: ClearGraphServiceInput,
): Promise<IssueConfirmTokenResult | ClearGraphResult> {
  requireScope(auth, "admin");
  const parsed: ClearGraphInput = parseInput(ClearGraphSchema, {
    tenant_id: input?.tenant_id ?? input?.tenantId,
    group_id: input?.group_id ?? input?.groupId,
    group_ids: input?.group_ids ?? input?.groupIds,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });

  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const requestedGroups: string[] = [];
  if (parsed.group_id !== undefined) {
    requestedGroups.push(parsed.group_id);
  }
  if (parsed.group_ids !== undefined) {
    requestedGroups.push(...parsed.group_ids);
  }

  const targetGroups = resolveReadableGroupIds(
    auth,
    requestedGroups.length > 0 ? requestedGroups : undefined,
  );

  const buildScopeClause = (): { clause: string; bindings: unknown[] } => {
    if (targetGroups === null) {
      return { clause: "tenant_id = ?", bindings: [tenantId] };
    }
    const placeholders = targetGroups.map(() => "?").join(", ");
    return {
      clause: `tenant_id = ? AND group_id IN (${placeholders})`,
      bindings: [tenantId, ...targetGroups],
    };
  };

  const scope = buildScopeClause();

  const [edgesRes, entitiesRes, communitiesRes, episodesCount, epEntitiesCount, sagasCount] =
    await Promise.all([
      deps.db
        .prepare(`SELECT uuid FROM edges WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM entities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT uuid FROM communities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .all<{ uuid: string }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episodes WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM episode_entities WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .first<{ count: number }>(),
      deps.db
        .prepare(`SELECT COUNT(*) AS count FROM sagas WHERE ${scope.clause}`)
        .bind(...scope.bindings)
        .first<{ count: number }>(),
    ]);

  const edgeUuids = (edgesRes.results ?? []).map((r) => r.uuid);
  const entityUuids = (entitiesRes.results ?? []).map((r) => r.uuid);
  const communityUuids = (communitiesRes.results ?? []).map((r) => r.uuid);

  const impact: ClearGraphImpact = {
    episodes: Number(episodesCount?.count ?? 0),
    entities: entityUuids.length,
    edges: edgeUuids.length,
    communities: communityUuids.length,
    sagas: Number(sagasCount?.count ?? 0),
    episode_entities: Number(epEntitiesCount?.count ?? 0),
  };

  const nowMs = deps.nowMs?.() ?? Date.now();
  const confirmParams = {
    tenant_id: tenantId,
    group_ids: targetGroups,
  };

  if (parsed.dry_run === true) {
    return issueConfirmToken({
      db: deps.db,
      secret: deps.env.CONFIRM_TOKEN_SECRET,
      tenantId,
      keyId: auth.keyId,
      action: "clear_graph",
      params: confirmParams,
      impact: {
        ...impact,
        group_ids: targetGroups ?? "all",
      },
      nowMs,
    });
  }

  await consumeConfirmToken({
    db: deps.db,
    secret: deps.env.CONFIRM_TOKEN_SECRET,
    tenantId,
    keyId: auth.keyId,
    action: "clear_graph",
    params: confirmParams,
    confirmToken: parsed.confirm_token,
    nowMs,
  });

  const vectorDeletes: VectorDeleteRecord[] = [
    ...entityUuids.map((uuid) => ({ kind: "e" as const, uuid })),
    ...edgeUuids.map((uuid) => ({ kind: "f" as const, uuid })),
    ...communityUuids.map((uuid) => ({ kind: "c" as const, uuid })),
  ];
  if (vectorDeletes.length > 0) {
    await deps.vectorize.deleteByRecords(tenantId, vectorDeletes);
  }

  await deps.db.batch([
    deps.db.prepare(`DELETE FROM edges WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM episode_entities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM episodes WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM entities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM communities WHERE ${scope.clause}`).bind(...scope.bindings),
    deps.db.prepare(`DELETE FROM sagas WHERE ${scope.clause}`).bind(...scope.bindings),
  ]);

  return {
    cleared: true,
    tenant_id: tenantId,
    group_ids: targetGroups ?? "all",
    impact,
  };
}

export async function createTenantService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: CreateTenantSchemaInput,
): Promise<{ tenant: TenantRecord }> {
  requireBootstrapAdmin(auth);
  const parsed = parseInput(CreateTenantSchema, input);
  assertUtf8MaxBytes(parsed.id, "tenant_id", MAX_IDENTIFIER_BYTES);

  const existing = await getTenantById(deps.db, parsed.id);
  if (existing) {
    throw new ServiceError(409, "tenant_exists", `Tenant '${parsed.id}' already exists`);
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const tenant = await createTenant(deps.db, {
    id: parsed.id,
    name: parsed.name,
    llmProvider: parsed.llm_provider ?? null,
    embeddingProvider: parsed.embedding_provider ?? null,
    decisionProvider: parsed.decision_provider ?? null,
    createdAt: new Date(nowMs).toISOString(),
  });

  return { tenant };
}

export interface CreateKeyResult {
  key: ApiKeyRecord;
  api_key: string;
}

export async function createKeyService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: CreateKeySchemaInput,
): Promise<CreateKeyResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(CreateKeySchema, input);
  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const requestedAllowedGroupIds = parsed.allowed_group_ids ?? null;
  (
    assertCanMintKey as (
      auth: AuthContext,
      targetTenantId: string,
      requestedScopes: Scope[],
      requestedAllowedGroupIds?: string[] | null,
    ) => void
  )(auth, targetTenantId, parsed.scopes, requestedAllowedGroupIds);

  if (auth.kind !== "bootstrap" && auth.allowedGroupIds !== null) {
    if (auth.allowedGroupIds.length === 0) {
      throw new AuthError(403, "group_forbidden", "API key denies all groups");
    }
    if (requestedAllowedGroupIds === null) {
      throw new AuthError(
        403,
        "group_forbidden",
        "Group-restricted admin key cannot mint unrestricted keys",
      );
    }
    for (const gid of requestedAllowedGroupIds) {
      if (!auth.allowedGroupIds.includes(gid)) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key cannot mint keys for unauthorized groups",
        );
      }
    }
  }

  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  const generated = await generateApiKey(deps.env.API_KEY_PEPPER);
  const createdAt = deps.nowMs?.() ?? Date.now();
  const record = await insertApiKey(deps.db, {
    id: generated.keyId,
    tenantId: targetTenantId,
    keyHash: generated.keyHash,
    label: parsed.label ?? null,
    scopes: parsed.scopes,
    allowedGroupIds: parsed.allowed_group_ids ?? null,
    createdAt,
    expiresAt: parsed.expires_at ?? null,
  });

  return {
    key: record,
    api_key: generated.rawKey,
  };
}

export interface RevokeKeyServiceInput {
  id: string;
  tenantId?: string;
  tenant_id?: string;
  dryRun?: boolean;
  dry_run?: boolean;
  confirmToken?: string;
  confirm_token?: string;
}

export interface RevokeKeyResult {
  revoked: boolean;
  key_id: string;
  tenant_id: string;
  revoked_at: number;
}

export async function revokeKeyService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: RevokeKeyServiceInput,
): Promise<IssueConfirmTokenResult | RevokeKeyResult> {
  requireScope(auth, "admin");
  const parsed: RevokeKeySchemaInput = parseInput(RevokeKeySchema, {
    id: input?.id,
    tenant_id: input?.tenant_id ?? input?.tenantId,
    dry_run: input?.dry_run ?? input?.dryRun,
    confirm_token: input?.confirm_token ?? input?.confirmToken,
  });
  if (!parsed.id) {
    throw new AuthError(400, "invalid_input", "key id is required");
  }

  let targetTenantId: string;
  let keyRecord: ApiKeyRecord | null;

  if (auth.kind === "bootstrap") {
    const requestedTenantId =
      parsed.tenant_id ?? (auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
    keyRecord = await getApiKeyById(deps.db, parsed.id, requestedTenantId);
    if (!keyRecord) {
      throw new AuthError(404, "key_not_found", `API key '${parsed.id}' not found`);
    }
    targetTenantId = keyRecord.tenant_id;
  } else {
    targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
    keyRecord = await getApiKeyById(deps.db, parsed.id, targetTenantId);
    if (!keyRecord) {
      throw new AuthError(404, "key_not_found", `API key '${parsed.id}' not found`);
    }
    if (auth.allowedGroupIds !== null) {
      if (auth.allowedGroupIds.length === 0) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key with no allowed groups cannot revoke API keys",
        );
      }
      if (keyRecord.allowed_group_ids === null) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key cannot revoke an unrestricted tenant API key",
        );
      }
      const targetGroups = keyRecord.allowed_group_ids;
      const allowedSet = new Set(auth.allowedGroupIds);
      if (targetGroups.length === 0 || targetGroups.some((g) => !allowedSet.has(g))) {
        throw new AuthError(
          403,
          "group_forbidden",
          "Group-restricted admin key can only revoke keys scoped within its allowed groups",
        );
      }
    }
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const confirmParams = { tenant_id: targetTenantId, key_id: keyRecord.id };
  const impact = {
    key_id: keyRecord.id,
    tenant_id: targetTenantId,
    already_revoked: keyRecord.revoked_at !== null,
  };

  if (parsed.dry_run === true) {
    return issueConfirmToken({
      db: deps.db,
      secret: deps.env.CONFIRM_TOKEN_SECRET,
      tenantId: targetTenantId,
      keyId: auth.keyId,
      action: "revoke_key",
      params: confirmParams,
      impact,
      nowMs,
    });
  }

  await consumeConfirmToken({
    db: deps.db,
    secret: deps.env.CONFIRM_TOKEN_SECRET,
    tenantId: targetTenantId,
    keyId: auth.keyId,
    action: "revoke_key",
    params: confirmParams,
    confirmToken: parsed.confirm_token,
    nowMs,
  });

  const revoked = await revokeApiKey(deps.db, targetTenantId, keyRecord.id, nowMs);
  return {
    revoked,
    key_id: keyRecord.id,
    tenant_id: targetTenantId,
    revoked_at: nowMs,
  };
}

export interface ListDlqResult {
  tenant_id: string;
  entries: IngestionDlqRecord[];
  count: number;
}

export async function listDlqService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: ListDlqInput,
): Promise<ListDlqResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ListDlqSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(
    auth,
    parsed.group_id !== undefined ? [parsed.group_id] : undefined,
  );
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const entries = await listIngestionDlq(deps.db, tenantId, {
    groupIds: allowedGroups,
    includeReplayed: parsed.include_replayed,
    limit: parsed.limit,
  });

  return {
    tenant_id: tenantId,
    entries,
    count: entries.length,
  };
}

export interface ReplayDlqResult {
  workflow_id: string;
  dlq_id: string;
  tenant_id: string;
  group_id: string;
  episode_uuid: string;
  status: "queued";
}

function buildReplayParamsFromDlq(entry: IngestionDlqRecord, nowMs: number): AddEpisodeParams {
  let rawPayload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(entry.payload);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      rawPayload = parsed as Record<string, unknown>;
    }
  } catch {
    rawPayload = {};
  }

  const episodeUuid =
    entry.episode_uuid ??
    (typeof rawPayload.episodeUuid === "string" && rawPayload.episodeUuid.trim().length > 0
      ? rawPayload.episodeUuid.trim()
      : crypto.randomUUID());

  const name =
    typeof rawPayload.name === "string" && rawPayload.name.trim().length > 0
      ? rawPayload.name
      : `dlq-replay-${episodeUuid}`;
  const source =
    typeof rawPayload.source === "string" && rawPayload.source.trim().length > 0
      ? rawPayload.source
      : "text";
  const content = typeof rawPayload.content === "string" ? rawPayload.content : "";
  const referenceTime =
    typeof rawPayload.referenceTime === "string" && rawPayload.referenceTime.trim().length > 0
      ? rawPayload.referenceTime
      : new Date(nowMs).toISOString();

  return {
    tenantId: entry.tenant_id,
    groupId: entry.group_id,
    episodeUuid,
    name,
    source,
    ...(typeof rawPayload.sourceDescription === "string"
      ? { sourceDescription: rawPayload.sourceDescription }
      : {}),
    ...(typeof rawPayload.createdByKeyId === "string"
      ? { createdByKeyId: rawPayload.createdByKeyId }
      : {}),
    ...(typeof rawPayload.agentId === "string" ? { agentId: rawPayload.agentId } : {}),
    content,
    referenceTime,
    ...(typeof rawPayload.saga === "string" ? { saga: rawPayload.saga } : {}),
    ...(typeof rawPayload.sagaPreviousEpisodeUuid === "string"
      ? { sagaPreviousEpisodeUuid: rawPayload.sagaPreviousEpisodeUuid }
      : {}),
    ...(typeof rawPayload.entityTypes === "object" &&
    rawPayload.entityTypes !== null &&
    !Array.isArray(rawPayload.entityTypes)
      ? { entityTypes: rawPayload.entityTypes as Record<string, unknown> }
      : {}),
    ...(typeof rawPayload.edgeTypes === "object" &&
    rawPayload.edgeTypes !== null &&
    !Array.isArray(rawPayload.edgeTypes)
      ? { edgeTypes: rawPayload.edgeTypes as Record<string, unknown> }
      : {}),
    replay: true,
  };
}

export async function replayDlqService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: ReplayDlqInput,
): Promise<ReplayDlqResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ReplayDlqSchema, input);

  const workflowBinding = deps.env.ADD_EPISODE_WORKFLOW as unknown as
    | Workflow<AddEpisodeParams>
    | undefined;
  if (!workflowBinding) {
    throw new AuthError(
      503,
      "server_misconfigured",
      "ADD_EPISODE_WORKFLOW binding is not configured",
    );
  }

  let targetTenantId: string;
  let existing: IngestionDlqRecord | null;

  if (auth.kind === "bootstrap") {
    const requestedTenantId =
      parsed.tenant_id ?? (auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
    existing = await getIngestionDlqById(deps.db, parsed.id, requestedTenantId);
    if (!existing) {
      throw new AuthError(404, "dlq_not_found", `DLQ entry '${parsed.id}' not found`);
    }
    targetTenantId = existing.tenant_id;
  } else {
    targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
    existing = await getIngestionDlqById(deps.db, parsed.id, targetTenantId);
    if (!existing) {
      throw new AuthError(404, "dlq_not_found", `DLQ entry '${parsed.id}' not found`);
    }
    assertGroupAllowed(auth, existing.group_id);
  }

  if (existing.replayed_at !== null) {
    throw new ServiceError(
      409,
      "dlq_already_replayed",
      `DLQ entry '${parsed.id}' has already been replayed`,
    );
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const claimed = await claimDlqEntryForReplay(deps.db, targetTenantId, parsed.id, nowMs);
  if (!claimed) {
    throw new ServiceError(
      409,
      "dlq_already_replayed",
      `DLQ entry '${parsed.id}' has already been replayed`,
    );
  }

  const replayParams = buildReplayParamsFromDlq(claimed, nowMs);
  let instance: WorkflowInstance;
  try {
    instance = await workflowBinding.create({ params: replayParams });
  } catch (err) {
    await releaseDlqEntryClaim(deps.db, targetTenantId, parsed.id, nowMs);
    throw err;
  }

  return {
    workflow_id: instance.id,
    dlq_id: claimed.id,
    tenant_id: claimed.tenant_id,
    group_id: claimed.group_id,
    episode_uuid: replayParams.episodeUuid,
    status: "queued",
  };
}

export interface ImportRecordsResult {
  tenant_id: string;
  imported: {
    episodes: number;
    entities: number;
    episode_entities: number;
    edges: number;
  };
  embedded_count: number;
  vector_count: number;
}

const D1_IMPORT_IN_CHUNK_SIZE = 40;

async function fetchExistingGroupsByUuid(
  db: D1Database,
  table: "episodes" | "entities" | "edges",
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, group_id FROM ${table} WHERE tenant_id = ? AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, ...chunk)
      .all<{ uuid: string; group_id: string }>();
    for (const row of res.results ?? []) {
      existing.set(row.uuid, row.group_id);
    }
  }
  return existing;
}

async function fetchExistingHashes(
  db: D1Database,
  table: "entities" | "edges",
  tenantId: string,
  uuids: readonly string[],
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (uuids.length === 0) {
    return existing;
  }
  const uniqueUuids = Array.from(new Set(uuids));
  for (const chunk of chunkArray(uniqueUuids, D1_IMPORT_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, text_sha256 FROM ${table} WHERE tenant_id = ? AND uuid IN (${placeholders})`,
      )
      .bind(tenantId, ...chunk)
      .all<{ uuid: string; text_sha256: string }>();
    for (const row of res.results ?? []) {
      existing.set(row.uuid, row.text_sha256);
    }
  }
  return existing;
}

export async function importRecordsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: ImportRecordsInput,
): Promise<ImportRecordsResult> {
  requireScope(auth, "admin");
  const parsed = parseInput(ImportRecordsSchema, input);
  resolveReadableGroupIds(auth);

  const targetTenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  const tenant = await getTenantById(deps.db, targetTenantId);
  if (!tenant) {
    throw new AuthError(404, "tenant_not_found", "Target tenant does not exist");
  }

  for (const ep of parsed.episodes) {
    assertGroupAllowed(auth, ep.group_id);
  }
  for (const entity of parsed.entities) {
    assertGroupAllowed(auth, entity.group_id);
  }
  for (const ee of parsed.episode_entities) {
    assertGroupAllowed(auth, ee.group_id);
  }
  for (const edge of parsed.edges) {
    assertGroupAllowed(auth, edge.group_id);
  }

  const totalCount =
    parsed.episodes.length +
    parsed.entities.length +
    parsed.episode_entities.length +
    parsed.edges.length;

  if (totalCount === 0) {
    return {
      tenant_id: targetTenantId,
      imported: {
        episodes: 0,
        entities: 0,
        episode_entities: 0,
        edges: 0,
      },
      embedded_count: 0,
      vector_count: 0,
    };
  }

  const incomingEpisodeGroups = new Map<string, string>();
  for (const ep of parsed.episodes) {
    const prior = incomingEpisodeGroups.get(ep.uuid);
    if (prior !== undefined && prior !== ep.group_id) {
      throw new ServiceError(
        409,
        "group_conflict",
        `Conflicting group_id values for episode '${ep.uuid}' in import batch`,
      );
    }
    incomingEpisodeGroups.set(ep.uuid, ep.group_id);
  }

  const incomingEntityGroups = new Map<string, string>();
  for (const entity of parsed.entities) {
    const prior = incomingEntityGroups.get(entity.uuid);
    if (prior !== undefined && prior !== entity.group_id) {
      throw new ServiceError(
        409,
        "group_conflict",
        `Conflicting group_id values for entity '${entity.uuid}' in import batch`,
      );
    }
    incomingEntityGroups.set(entity.uuid, entity.group_id);
  }

  const neededEpisodeUuids = new Set<string>(parsed.episodes.map((ep) => ep.uuid));
  for (const ee of parsed.episode_entities) {
    neededEpisodeUuids.add(ee.episode_uuid);
  }

  const neededEntityUuids = new Set<string>(parsed.entities.map((e) => e.uuid));
  for (const ee of parsed.episode_entities) {
    neededEntityUuids.add(ee.entity_uuid);
  }
  for (const edge of parsed.edges) {
    neededEntityUuids.add(edge.source_node_uuid);
    neededEntityUuids.add(edge.target_node_uuid);
  }

  const [existingEpisodeGroups, existingEntityGroups, existingEdgeGroups] = await Promise.all([
    fetchExistingGroupsByUuid(deps.db, "episodes", targetTenantId, Array.from(neededEpisodeUuids)),
    fetchExistingGroupsByUuid(deps.db, "entities", targetTenantId, Array.from(neededEntityUuids)),
    fetchExistingGroupsByUuid(
      deps.db,
      "edges",
      targetTenantId,
      parsed.edges.map((e) => e.uuid),
    ),
  ]);

  for (const ep of parsed.episodes) {
    const existingGroup = existingEpisodeGroups.get(ep.uuid);
    if (existingGroup !== undefined && existingGroup !== ep.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing episode '${ep.uuid}' across groups`,
      );
    }
  }

  for (const entity of parsed.entities) {
    const existingGroup = existingEntityGroups.get(entity.uuid);
    if (existingGroup !== undefined && existingGroup !== entity.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing entity '${entity.uuid}' across groups`,
      );
    }
  }

  for (const edge of parsed.edges) {
    const existingGroup = existingEdgeGroups.get(edge.uuid);
    if (existingGroup !== undefined && existingGroup !== edge.group_id) {
      assertGroupAllowed(auth, existingGroup);
      throw new ServiceError(
        403,
        "group_forbidden",
        `Cannot move existing edge '${edge.uuid}' across groups`,
      );
    }
  }

  const resolvedEpisodeGroups = new Map<string, string>(existingEpisodeGroups);
  for (const [uuid, groupId] of incomingEpisodeGroups.entries()) {
    resolvedEpisodeGroups.set(uuid, groupId);
  }

  const resolvedEntityGroups = new Map<string, string>(existingEntityGroups);
  for (const [uuid, groupId] of incomingEntityGroups.entries()) {
    resolvedEntityGroups.set(uuid, groupId);
  }

  for (const ee of parsed.episode_entities) {
    const epGroup = resolvedEpisodeGroups.get(ee.episode_uuid);
    const entGroup = resolvedEntityGroups.get(ee.entity_uuid);
    if (!epGroup || !entGroup) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Referenced episode or entity does not exist",
      );
    }
    assertGroupAllowed(auth, epGroup);
    assertGroupAllowed(auth, entGroup);
    if (epGroup !== ee.group_id || entGroup !== ee.group_id) {
      throw new ServiceError(
        403,
        "group_forbidden",
        "Cannot link episode_entities across different groups",
      );
    }
  }

  for (const edge of parsed.edges) {
    const srcGroup = resolvedEntityGroups.get(edge.source_node_uuid);
    const tgtGroup = resolvedEntityGroups.get(edge.target_node_uuid);
    if (!srcGroup || !tgtGroup) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Referenced source or target entity does not exist",
      );
    }
    assertGroupAllowed(auth, srcGroup);
    assertGroupAllowed(auth, tgtGroup);
    if (srcGroup !== edge.group_id || tgtGroup !== edge.group_id) {
      throw new ServiceError(
        400,
        "invalid_reference",
        "Edge endpoints must belong to the same group as the edge",
      );
    }
  }

  const nowIso = new Date(deps.nowMs?.() ?? Date.now()).toISOString();

  const [existingEntityHashes, existingEdgeHashes] = await Promise.all([
    fetchExistingHashes(
      deps.db,
      "entities",
      targetTenantId,
      parsed.entities.map((e) => e.uuid),
    ),
    fetchExistingHashes(
      deps.db,
      "edges",
      targetTenantId,
      parsed.edges.map((e) => e.uuid),
    ),
  ]);

  const preparedEpisodes = await Promise.all(
    parsed.episodes.map(async (ep) => ({
      ...ep,
      content_sha256: ep.content_sha256 ?? (await sha256Hex(ep.content)),
      created_at: ep.created_at ?? nowIso,
    })),
  );

  const embedItems: Array<{
    kind: "e" | "f";
    uuid: string;
    groupId: string;
    text: string;
  }> = [];

  const preparedEntities = await Promise.all(
    parsed.entities.map(async (entity) => {
      const textSha256 =
        entity.text_sha256 ?? (await sha256Hex(`${entity.name}\n${entity.summary}`));
      const existingSha = existingEntityHashes.get(entity.uuid);
      if (existingSha !== textSha256) {
        embedItems.push({
          kind: "e",
          uuid: entity.uuid,
          groupId: entity.group_id,
          text: `${entity.name}\n${entity.summary}`,
        });
      }
      return {
        ...entity,
        normalized_name: entity.normalized_name ?? normalizeEntityName(entity.name),
        labels_json: JSON.stringify(entity.labels),
        text_sha256: textSha256,
        attributes_json: entity.attributes ? JSON.stringify(entity.attributes) : null,
        created_at: entity.created_at ?? nowIso,
        updated_at: entity.updated_at ?? nowIso,
      };
    }),
  );

  const preparedEdges = await Promise.all(
    parsed.edges.map(async (edge) => {
      const textSha256 = edge.text_sha256 ?? (await sha256Hex(`${edge.name}\n${edge.fact}`));
      const existingSha = existingEdgeHashes.get(edge.uuid);
      if (existingSha !== textSha256) {
        embedItems.push({
          kind: "f",
          uuid: edge.uuid,
          groupId: edge.group_id,
          text: `${edge.name}\n${edge.fact}`,
        });
      }
      return {
        ...edge,
        text_sha256: textSha256,
        episodes_json: JSON.stringify(edge.episodes),
        attributes_json: edge.attributes ? JSON.stringify(edge.attributes) : null,
        created_at: edge.created_at ?? nowIso,
      };
    }),
  );

  // Batch-embed changed entities/edges at 768-dim before mutating D1/Vectorize
  const vectorsByGroup = new Map<string, VectorUpsertRecord[]>();
  if (embedItems.length > 0) {
    const tenantAi = resolveAiForTenant(deps, tenant);
    const vectors = await tenantAi.embedding.embed(embedItems.map((item) => item.text));
    if (vectors.length !== embedItems.length) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vectors for ${embedItems.length} import records`,
      );
    }
    for (let i = 0; i < embedItems.length; i++) {
      const item = embedItems[i];
      const values = vectors[i];
      if (!item || !values) {
        continue;
      }
      const groupList = vectorsByGroup.get(item.groupId) ?? [];
      groupList.push({
        kind: item.kind,
        uuid: item.uuid,
        values,
      });
      vectorsByGroup.set(item.groupId, groupList);
    }
  }

  // Strict FK order: episodes -> entities -> episode_entities -> edges
  const statements: D1PreparedStatement[] = [];

  for (const ep of preparedEpisodes) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, source_description,
            content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            name = excluded.name,
            source = excluded.source,
            source_description = excluded.source_description,
            content = excluded.content,
            content_sha256 = excluded.content_sha256,
            reference_time = excluded.reference_time,
            saga = excluded.saga,
            saga_previous_episode_uuid = excluded.saga_previous_episode_uuid`,
        )
        .bind(
          targetTenantId,
          ep.uuid,
          ep.group_id,
          ep.name,
          ep.source,
          ep.source_description ?? null,
          ep.content,
          ep.content_sha256,
          ep.reference_time,
          ep.saga ?? null,
          ep.saga_previous_episode_uuid ?? null,
          ep.created_at,
        ),
    );
  }

  for (const entity of preparedEntities) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO entities (
            tenant_id, uuid, group_id, name, normalized_name, labels,
            summary, text_sha256, attributes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            labels = excluded.labels,
            summary = excluded.summary,
            text_sha256 = excluded.text_sha256,
            attributes = excluded.attributes,
            updated_at = excluded.updated_at`,
        )
        .bind(
          targetTenantId,
          entity.uuid,
          entity.group_id,
          entity.name,
          entity.normalized_name,
          entity.labels_json,
          entity.summary,
          entity.text_sha256,
          entity.attributes_json,
          entity.created_at,
          entity.updated_at,
        ),
    );
  }

  for (const ee of parsed.episode_entities) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO episode_entities (
            tenant_id, group_id, episode_uuid, entity_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, episode_uuid, entity_uuid) DO UPDATE SET
            group_id = excluded.group_id`,
        )
        .bind(
          targetTenantId,
          ee.group_id,
          ee.episode_uuid,
          ee.entity_uuid,
          ee.created_at ?? nowIso,
        ),
    );
  }

  for (const edge of preparedEdges) {
    statements.push(
      deps.db
        .prepare(
          `INSERT INTO edges (
            tenant_id, uuid, group_id, source_node_uuid, target_node_uuid,
            name, fact, text_sha256, episodes, created_at, valid_at, invalid_at, expired_at, attributes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO UPDATE SET
            group_id = excluded.group_id,
            source_node_uuid = excluded.source_node_uuid,
            target_node_uuid = excluded.target_node_uuid,
            name = excluded.name,
            fact = excluded.fact,
            text_sha256 = excluded.text_sha256,
            episodes = excluded.episodes,
            valid_at = excluded.valid_at,
            invalid_at = excluded.invalid_at,
            expired_at = excluded.expired_at,
            attributes = excluded.attributes`,
        )
        .bind(
          targetTenantId,
          edge.uuid,
          edge.group_id,
          edge.source_node_uuid,
          edge.target_node_uuid,
          edge.name,
          edge.fact,
          edge.text_sha256,
          edge.episodes_json,
          edge.created_at,
          edge.valid_at ?? null,
          edge.invalid_at ?? null,
          edge.expired_at ?? null,
          edge.attributes_json,
        ),
    );
  }

  await runD1Batches(deps.db, statements);

  let upsertedVectorCount = 0;
  for (const [groupId, records] of vectorsByGroup.entries()) {
    const res = await deps.vectorize.upsertRecords(targetTenantId, groupId, records);
    upsertedVectorCount += res.count;
  }

  return {
    tenant_id: targetTenantId,
    imported: {
      episodes: preparedEpisodes.length,
      entities: preparedEntities.length,
      episode_entities: parsed.episode_entities.length,
      edges: preparedEdges.length,
    },
    embedded_count: embedItems.length,
    vector_count: upsertedVectorCount,
  };
}

export interface ReembedGraphResultResponse {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function reembedGraphService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: ReembedGraphInput,
): Promise<IssueConfirmTokenResult | ReembedGraphResultResponse> {
  requireScope(auth, "admin");
  if (!isFeatureFlagEnabled(deps.env.FEATURE_BULK_REEMBED)) {
    throw new AuthError(403, "feature_disabled", "Bulk re-embedding is disabled");
  }
  const parsed = parseInput(ReembedGraphSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  assertGroupAllowed(auth, parsed.group_id);

  const confirmSecret = deps.env.CONFIRM_TOKEN_SECRET;
  if (!confirmSecret || confirmSecret.trim().length === 0) {
    throw new AuthError(503, "server_misconfigured", "CONFIRM_TOKEN_SECRET is not configured");
  }

  const workflow = deps.env.REEMBED_GRAPH_WORKFLOW as Workflow<ReembedGraphParams> | undefined;
  if (!workflow) {
    throw new AuthError(503, "server_misconfigured", "REEMBED_GRAPH_WORKFLOW binding is missing");
  }

  const canonicalParams = { tenant_id: tenantId, group_id: parsed.group_id };

  if (parsed.dry_run === true) {
    const [entRow, edgeRow, commRow] = await Promise.all([
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?")
        .bind(tenantId, parsed.group_id)
        .first<{ count: number }>(),
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND group_id = ?")
        .bind(tenantId, parsed.group_id)
        .first<{ count: number }>(),
      deps.db
        .prepare("SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ? AND group_id = ?")
        .bind(tenantId, parsed.group_id)
        .first<{ count: number }>(),
    ]);

    const entities = Number(entRow?.count ?? 0);
    const edges = Number(edgeRow?.count ?? 0);
    const communities = Number(commRow?.count ?? 0);

    return issueConfirmToken({
      db: deps.db,
      secret: confirmSecret,
      tenantId,
      keyId: auth.keyId,
      action: "reembed_graph",
      params: canonicalParams,
      impact: {
        entities,
        edges,
        communities,
        total_vectors: entities + edges + communities,
      },
      nowMs: deps.nowMs?.(),
    });
  }

  await consumeConfirmToken({
    db: deps.db,
    secret: confirmSecret,
    tenantId,
    keyId: auth.keyId,
    action: "reembed_graph",
    params: canonicalParams,
    confirmToken: parsed.confirm_token,
    nowMs: deps.nowMs?.(),
  });

  const instance = await workflow.create({
    params: {
      tenantId,
      groupId: parsed.group_id,
    },
  });

  return {
    workflow_id: instance.id,
    tenant_id: tenantId,
    group_id: parsed.group_id,
    status: "queued",
  };
}
