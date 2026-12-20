import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { type AIProviderBundle, resolveAIProviders } from "../ai/provider";
import {
  AuthError,
  assertIngestKeyAuthorized,
  assertUtf8MaxBytes,
  MAX_IDENTIFIER_BYTES,
  sha256Hex,
} from "../auth/keys";
import { parseEnvBoolean } from "../config/env";
import { recordIngestionDlq } from "../db/dlq";
import { getTenantById } from "../db/tenants";
import {
  EDGE_RESOLUTION_BATCH_SIZE,
  resolveAndInvalidateEdgeBatch,
} from "../graph/edge-invalidation";
import {
  ENTITY_RESOLUTION_BATCH_SIZE,
  type EpisodeExtraction,
  EpisodeExtractionSchema,
  resolveEntityBatch,
} from "../graph/entity-resolution";
import { createLogger } from "../observability/logger";
import { ServiceError } from "../services/errors";
import type { AppEnv } from "../types/env";
import type { AddEpisodeParams, WorkflowStepLike } from "../types/workflows";
import { TenantVectorizeClient } from "../vector/client";
import { getSharedMockVectorize, resolveVectorizeBinding } from "../vector/mock";

export const ADD_EPISODE_NOISE_CONFIDENCE_THRESHOLD = 0.85;

export interface AddEpisodeHooks {
  /**
   * Extension hook for S4.2: chunked edge resolution & bi-temporal invalidation
   * (`step.do("resolve-and-invalidate-edges-batch-${idx}", ...)`).
   */
  resolveAndInvalidateEdges?: (ctx: {
    params: AddEpisodeParams;
    step: WorkflowStepLike;
    db: D1Database;
    vectorize: TenantVectorizeClient;
    ai: AIProviderBundle;
    facts: EpisodeExtraction["facts"];
    entityNameToUuid: Record<string, string>;
    nowIso: string;
  }) => Promise<void>;

  /**
   * Extension hook for S4.2: idempotent saga episode list update
   * (`step.do("update-saga", ...)`).
   */
  updateSaga?: (ctx: {
    params: AddEpisodeParams;
    step: WorkflowStepLike;
    db: D1Database;
    nowIso: string;
  }) => Promise<void>;

  /**
   * Extension hook for S4.2: secret-redacted DLQ persistence on failure
   * (`step.do("record-dlq", ...)`).
   */
  recordDlq?: (ctx: {
    params: AddEpisodeParams;
    step: WorkflowStepLike;
    db: D1Database;
    error: unknown;
    stepName: string;
  }) => Promise<void>;
}

export interface AddEpisodeDeps {
  db: D1Database;
  vectorize: TenantVectorizeClient;
  ai: AIProviderBundle;
  now?: () => string;
  workflowId?: string;
  hooks?: AddEpisodeHooks;
}

export interface PersistEpisodeResult {
  deduplicated: boolean;
  episodeUuid: string;
}

export interface AddEpisodeResult {
  status: "completed" | "deduplicated" | "noise_filtered";
  deduplicated: boolean;
  noiseFiltered: boolean;
  episodeUuid: string;
  entityNameToUuid: Record<string, string>;
  extractedFactsCount: number;
}

function chunkItems<T>(items: readonly T[], chunkSize: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    batches.push(items.slice(i, i + chunkSize));
  }
  return batches;
}

function validateAddEpisodeParams(params: AddEpisodeParams): void {
  assertUtf8MaxBytes(params.tenantId, "tenant_id", MAX_IDENTIFIER_BYTES);
  assertUtf8MaxBytes(params.groupId, "group_id", MAX_IDENTIFIER_BYTES);

  if (typeof params.episodeUuid !== "string" || params.episodeUuid.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "episodeUuid must be a non-empty string");
  }
  if (typeof params.name !== "string" || params.name.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "name must be a non-empty string");
  }
  if (typeof params.source !== "string" || params.source.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "source must be a non-empty string");
  }
  if (typeof params.content !== "string") {
    throw new AuthError(400, "invalid_input", "content must be a string");
  }
  if (typeof params.referenceTime !== "string" || params.referenceTime.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "referenceTime must be a non-empty string");
  }
}

function buildExtractionSystemPrompt(params: AddEpisodeParams): string {
  const lines = [
    "You are an expert knowledge-graph extraction engine.",
    "In a single pass, extract all distinct named entities and all factual relationships from the episode.",
    "Return JSON strictly matching the EpisodeExtraction schema: { entities: [...], facts: [...] }.",
    "For each entity provide: name, labels (concise category tags), summary (concise factual description), and optional scalar attributes.",
    "For each fact provide: source_entity_name (matching an entity name), target_entity_name (matching an entity name), name (concise UPPER_SNAKE_CASE relation label), fact (clear factual statement), optional valid_at/invalid_at ISO-8601 timestamps when stated, and optional scalar attributes.",
  ];

  if (params.entityTypes && Object.keys(params.entityTypes).length > 0) {
    lines.push(`Preferred entity types: ${JSON.stringify(params.entityTypes)}`);
  }
  if (params.edgeTypes && Object.keys(params.edgeTypes).length > 0) {
    lines.push(`Preferred edge/fact types: ${JSON.stringify(params.edgeTypes)}`);
  }

  return lines.join("\n");
}

function buildExtractionUserPrompt(params: AddEpisodeParams): string {
  return JSON.stringify({
    episode_name: params.name,
    source: params.source,
    source_description: params.sourceDescription ?? null,
    reference_time: params.referenceTime,
    content: params.content,
  });
}

function parseEpisodeUuidsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0 && !out.includes(item)) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function upsertSagaEpisode(input: {
  db: D1Database;
  tenantId: string;
  groupId: string;
  sagaName: string;
  episodeUuid: string;
  updatedAt: string;
}): Promise<{ sagaUuid: string; episodeCount: number }> {
  const newSagaUuid = crypto.randomUUID();
  const initialEpisodesJson = JSON.stringify([input.episodeUuid]);

  await input.db
    .prepare(
      `INSERT INTO sagas (
        tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at
      ) VALUES (?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(tenant_id, group_id, name) DO UPDATE SET
        episode_uuids = CASE
          WHEN EXISTS (SELECT 1 FROM json_each(sagas.episode_uuids) WHERE value = ?)
            THEN sagas.episode_uuids
          ELSE json_insert(sagas.episode_uuids, '$[#]', ?)
        END,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.tenantId,
      newSagaUuid,
      input.groupId,
      input.sagaName,
      initialEpisodesJson,
      input.updatedAt,
      input.episodeUuid,
      input.episodeUuid,
    )
    .run();

  const saved = await input.db
    .prepare(
      `SELECT uuid, episode_uuids
         FROM sagas
        WHERE tenant_id = ? AND group_id = ? AND name = ?
        LIMIT 1`,
    )
    .bind(input.tenantId, input.groupId, input.sagaName)
    .first<{ uuid: string; episode_uuids: string }>();

  const savedUuids = saved ? parseEpisodeUuidsJson(saved.episode_uuids) : [input.episodeUuid];
  return {
    sagaUuid: saved?.uuid ?? newSagaUuid,
    episodeCount: savedUuids.length,
  };
}

export async function runAddEpisodePipeline(
  params: AddEpisodeParams,
  step: WorkflowStepLike,
  env: AppEnv,
  deps?: Partial<AddEpisodeDeps>,
): Promise<AddEpisodeResult> {
  validateAddEpisodeParams(params);

  const db = deps?.db ?? env.DB;
  if (!db) {
    throw new Error("DB binding is not configured");
  }

  if (!deps?.vectorize && !env.VECTORIZE && !env.TEST_MIGRATIONS) {
    throw new Error("VECTORIZE binding is not configured");
  }
  const vectorize =
    deps?.vectorize ??
    new TenantVectorizeClient(
      resolveVectorizeBinding({
        binding: env.VECTORIZE,
        fallbackMock: getSharedMockVectorize(),
      }),
    );

  const now = deps?.now ?? (() => new Date().toISOString());
  const workflowId =
    deps?.workflowId && deps.workflowId.trim().length > 0
      ? deps.workflowId.trim()
      : `add-episode:${params.episodeUuid}`;
  const logger = createLogger({
    component: "AddEpisodeWorkflow",
    tenantId: params.tenantId,
    groupId: params.groupId,
    episodeUuid: params.episodeUuid,
    workflowId,
  });
  logger.info("add_episode_workflow_started", {});

  let cachedAi: AIProviderBundle | undefined = deps?.ai;
  const getAi = async (): Promise<AIProviderBundle> => {
    if (cachedAi) {
      return cachedAi;
    }
    const tenant = await getTenantById(db, params.tenantId);
    cachedAi = resolveAIProviders(env, { tenant });
    return cachedAi;
  };

  let currentStep = "persist-episode";

  try {
    // Step 1: Persist episode & deterministic content_sha256 deduplication
    const persistResult = await step.do<PersistEpisodeResult>("persist-episode", async () => {
      // Checking key authorization in ingest-queue.ts and at the top of persist-episode covers
      // queue wait, workflow start, and DLQ replay; an in-flight workflow whose key is revoked
      // after persist-episode is memoized will still complete its remaining steps.
      const parsedNowMs = Date.parse(now());
      await assertIngestKeyAuthorized(db, {
        tenantId: params.tenantId,
        groupId: params.groupId,
        keyId: params.authorizedByKeyId ?? params.createdByKeyId,
        nowMs: Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now(),
      });

      const contentSha256 = await sha256Hex(params.content);
      const existingByUuid = await db
        .prepare(
          "SELECT group_id, content_sha256 FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
        )
        .bind(params.tenantId, params.episodeUuid)
        .first<{ group_id: string; content_sha256: string }>();

      if (existingByUuid) {
        if (existingByUuid.group_id !== params.groupId) {
          throw new AuthError(
            403,
            "group_forbidden",
            "Cannot overwrite existing episode in a different group",
          );
        }
        if (existingByUuid.content_sha256 !== contentSha256) {
          throw new ServiceError(
            409,
            "episode_conflict",
            `Episode '${params.episodeUuid}' already exists with different content`,
          );
        }
      }

      const existing = await db
        .prepare(
          `SELECT uuid FROM episodes
            WHERE tenant_id = ? AND group_id = ? AND content_sha256 = ?
            ORDER BY (uuid = ?) DESC
            LIMIT 1`,
        )
        .bind(params.tenantId, params.groupId, contentSha256, params.episodeUuid)
        .first<{ uuid: string }>();

      // Short-circuit only for a DIFFERENT episodeUuid with identical content;
      // same episodeUuid (step retry or DLQ replay) proceeds idempotently.
      if (existing && existing.uuid !== params.episodeUuid) {
        return {
          deduplicated: true,
          episodeUuid: existing.uuid,
        };
      }

      const createdAt = now();
      const insertRes = await db
        .prepare(
          `INSERT INTO episodes (
            tenant_id, uuid, group_id, name, source, source_description, created_by_key_id, agent_id,
            content, content_sha256, reference_time, saga, saga_previous_episode_uuid, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tenant_id, uuid) DO NOTHING`,
        )
        .bind(
          params.tenantId,
          params.episodeUuid,
          params.groupId,
          params.name,
          params.source,
          params.sourceDescription ?? null,
          params.createdByKeyId ?? null,
          params.agentId ?? null,
          params.content,
          contentSha256,
          params.referenceTime,
          params.saga ?? null,
          params.sagaPreviousEpisodeUuid ?? null,
          createdAt,
        )
        .run();

      if ((insertRes.meta.changes ?? 0) === 0) {
        const reread = await db
          .prepare(
            "SELECT group_id, content_sha256 FROM episodes WHERE tenant_id = ? AND uuid = ? LIMIT 1",
          )
          .bind(params.tenantId, params.episodeUuid)
          .first<{ group_id: string; content_sha256: string }>();

        if (!reread) {
          throw new ServiceError(
            409,
            "episode_conflict",
            "Episode state changed concurrently during persistence",
          );
        }
        if (reread.group_id !== params.groupId) {
          throw new AuthError(
            403,
            "group_forbidden",
            "Cannot overwrite existing episode in a different group",
          );
        }
        if (reread.content_sha256 !== contentSha256) {
          throw new ServiceError(
            409,
            "episode_conflict",
            `Episode '${params.episodeUuid}' already exists with different content`,
          );
        }
      }

      return {
        deduplicated: false,
        episodeUuid: params.episodeUuid,
      };
    });

    if (persistResult.deduplicated) {
      return {
        status: "deduplicated",
        deduplicated: true,
        noiseFiltered: false,
        episodeUuid: persistResult.episodeUuid,
        entityNameToUuid: {},
        extractedFactsCount: 0,
      };
    }

    // Step 2 (optional): Noise triage using cheap DecisionProvider before generative extraction
    if (parseEnvBoolean(env.ENABLE_NOISE_TRIAGE)) {
      currentStep = "triage-noise";
      const triageResult = await step.do<{ isNoise: boolean }>("triage-noise", async () => {
        const ai = await getAi();
        const decision = await ai.decision.decideYesNo({
          instructions:
            "Determine whether this episode is purely non-informational chit-chat or noise with no entities, facts, events, or preferences worth storing in a knowledge graph.",
          input: JSON.stringify({
            name: params.name,
            source: params.source,
            content: params.content,
          }),
          trueCriteria:
            "Purely trivial greetings, acknowledgements, filler, or noise without factual content.",
          falseCriteria:
            "Contains entities, facts, preferences, events, technical context, or relationships worth keeping.",
        });

        return {
          isNoise:
            decision.answer === true &&
            decision.confidence >= ADD_EPISODE_NOISE_CONFIDENCE_THRESHOLD,
        };
      });

      if (triageResult.isNoise) {
        return {
          status: "noise_filtered",
          deduplicated: false,
          noiseFiltered: true,
          episodeUuid: params.episodeUuid,
          entityNameToUuid: {},
          extractedFactsCount: 0,
        };
      }
    }

    // Step 3a: Single-pass combined entity + fact extraction
    currentStep = "extract-entities-and-facts";
    const extraction = await step.do<EpisodeExtraction>("extract-entities-and-facts", async () => {
      const ai = await getAi();
      return ai.extraction.extractStructured({
        system: buildExtractionSystemPrompt(params),
        prompt: buildExtractionUserPrompt(params),
        schema: EpisodeExtractionSchema,
        schemaName: "EpisodeExtraction",
      });
    });

    // Step 3b: Chunked entity resolution (<= 10 entities per step)
    const entityNameToUuid: Record<string, string> = {};
    const entityBatches = chunkItems(extraction.entities, ENTITY_RESOLUTION_BATCH_SIZE);

    for (let idx = 0; idx < entityBatches.length; idx++) {
      const batch = entityBatches[idx];
      if (!batch || batch.length === 0) {
        continue;
      }

      const stepName = `resolve-entities-batch-${idx}`;
      currentStep = stepName;

      const batchMapping = await step.do<Record<string, string>>(stepName, async () => {
        const ai = await getAi();
        const resolved = await resolveEntityBatch(
          {
            db,
            vectorize,
            embedding: ai.embedding,
            decision: ai.decision,
          },
          {
            tenantId: params.tenantId,
            groupId: params.groupId,
            episodeUuid: params.episodeUuid,
            entities: batch,
            nowIso: now(),
          },
        );
        return resolved.nameToUuid;
      });

      Object.assign(entityNameToUuid, batchMapping);
    }

    // Step 4: Chunked edge resolution & bi-temporal invalidation (<= 10 facts per step)
    if (deps?.hooks?.resolveAndInvalidateEdges) {
      currentStep = "resolve-and-invalidate-edges";
      const ai = await getAi();
      await deps.hooks.resolveAndInvalidateEdges({
        params,
        step,
        db,
        vectorize,
        ai,
        facts: extraction.facts,
        entityNameToUuid,
        nowIso: now(),
      });
    } else if (extraction.facts.length > 0) {
      const factBatches = chunkItems(extraction.facts, EDGE_RESOLUTION_BATCH_SIZE);
      for (let idx = 0; idx < factBatches.length; idx++) {
        const batch = factBatches[idx];
        if (!batch || batch.length === 0) {
          continue;
        }

        const stepName = `resolve-and-invalidate-edges-batch-${idx}`;
        currentStep = stepName;

        const batchUpdatedNames = await step.do<Record<string, string>>(stepName, async () => {
          const ai = await getAi();
          const resolved = await resolveAndInvalidateEdgeBatch(
            {
              db,
              vectorize,
              embedding: ai.embedding,
              decision: ai.decision,
            },
            {
              tenantId: params.tenantId,
              groupId: params.groupId,
              episodeUuid: params.episodeUuid,
              referenceTime: params.referenceTime,
              facts: batch,
              nameToUuid: entityNameToUuid,
              nowIso: now(),
            },
          );
          return resolved.nameToUuid;
        });

        Object.assign(entityNameToUuid, batchUpdatedNames);
      }
    }

    // Step 5: Idempotent saga append when params.saga is non-empty
    const sagaName = params.saga?.trim();
    if (sagaName && sagaName.length > 0) {
      currentStep = "update-saga";
      if (deps?.hooks?.updateSaga) {
        await deps.hooks.updateSaga({
          params,
          step,
          db,
          nowIso: now(),
        });
      } else {
        await step.do<{ sagaUuid: string; episodeCount: number }>("update-saga", async () => {
          return upsertSagaEpisode({
            db,
            tenantId: params.tenantId,
            groupId: params.groupId,
            sagaName,
            episodeUuid: params.episodeUuid,
            updatedAt: now(),
          });
        });
      }
    }

    return {
      status: "completed",
      deduplicated: false,
      noiseFiltered: false,
      episodeUuid: params.episodeUuid,
      entityNameToUuid,
      extractedFactsCount: extraction.facts.length,
    };
  } catch (error) {
    if (
      (error instanceof AuthError && (error.status === 401 || error.status === 403)) ||
      (error instanceof ServiceError && error.status === 409)
    ) {
      logger.warn("add_episode_terminal_rejected", {
        stepName: currentStep,
        status: error.status,
        code: error.code,
        error,
      });
      throw error;
    }
    if (deps?.hooks?.recordDlq) {
      await deps.hooks.recordDlq({
        params,
        step,
        db,
        error,
        stepName: currentStep,
      });
    } else {
      try {
        await step.do<string>("record-dlq", async () => {
          const entry = await recordIngestionDlq(db, {
            tenantId: params.tenantId,
            groupId: params.groupId,
            workflowId,
            episodeUuid: params.episodeUuid,
            stepName: currentStep,
            error,
            payload: params,
          });
          return entry.id;
        });
      } catch (dlqError) {
        logger.error("Failed to persist workflow failure to DLQ", {
          failedStep: currentStep,
          dlqError,
        });
      }
    }
    throw error;
  }
}

export class AddEpisodeWorkflow extends WorkflowEntrypoint<AppEnv, AddEpisodeParams> {
  override async run(
    event: Readonly<WorkflowEvent<AddEpisodeParams>>,
    step: WorkflowStep,
  ): Promise<AddEpisodeResult> {
    return runAddEpisodePipeline(event.payload, step, this.env, {
      workflowId: event.instanceId,
    });
  }
}
