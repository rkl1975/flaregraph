import type { ExtractionProvider } from "../ai/extraction";
import { assertGroupAllowed } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { D1_MAX_IN_PARAMS } from "../db/batch";
import { resolveTargetTenantId } from "../db/tenants";
import type { SagaRecord } from "../db/types";
import { chunkArray } from "../lib/collections";

const SAGA_SUMMARY_SYSTEM_PROMPT =
  "You synthesize chronological episode sequences into a concise, accurate narrative summary. Preserve temporal progression and key facts without inventing details.";

export interface SummarizeSagaDeps {
  db: D1Database;
  extraction: ExtractionProvider;
  now?: () => Date;
}

export interface SummarizeSagaInput {
  tenantId?: string;
  groupId: string;
  sagaName: string;
}

export interface SummarizeSagaResult {
  uuid: string;
  name: string;
  summary: string;
  episodeCount: number;
  updatedAt: string;
}

interface SagaEpisodeRow {
  uuid: string;
  name: string;
  source: string;
  source_description: string | null;
  content: string;
  reference_time: string;
  created_at: string;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDateTimeStrings(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    return aMs - bMs;
  }
  return compareLex(a, b);
}

function sortSagaEpisodesChronologically(episodes: SagaEpisodeRow[]): void {
  episodes.sort(
    (a, b) =>
      compareDateTimeStrings(a.reference_time, b.reference_time) ||
      compareDateTimeStrings(a.created_at, b.created_at) ||
      compareLex(a.uuid, b.uuid),
  );
}

function parseEpisodeUuids(raw: string): string[] {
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

function buildSagaPrompt(sagaName: string, episodes: readonly SagaEpisodeRow[]): string {
  const header = `Saga: ${sagaName}\nEpisodes (${episodes.length}) in chronological order:`;
  if (episodes.length === 0) {
    return `${header}\n- (no linked episodes recorded)`;
  }

  const lines = episodes.map((ep, idx) => {
    const sourceMeta = ep.source_description
      ? `${ep.source} (${ep.source_description})`
      : ep.source;
    return [
      `${idx + 1}. [${ep.reference_time}] ${ep.name} (source: ${sourceMeta})`,
      ep.content.trim(),
    ].join("\n");
  });

  return `${header}\n\n${lines.join("\n\n")}`;
}

async function loadChronologicalEpisodes(
  db: D1Database,
  tenantId: string,
  groupId: string,
  sagaName: string,
  episodeUuids: readonly string[],
): Promise<SagaEpisodeRow[]> {
  if (episodeUuids.length === 0) {
    const res = await db
      .prepare(
        `SELECT uuid, name, source, source_description, content, reference_time, created_at
           FROM episodes
          WHERE tenant_id = ?
            AND group_id = ?
            AND saga = ?
          ORDER BY reference_time ASC, created_at ASC, uuid ASC`,
      )
      .bind(tenantId, groupId, sagaName)
      .all<SagaEpisodeRow>();
    const loaded = [...res.results];
    sortSagaEpisodesChronologically(loaded);
    return loaded;
  }

  const loaded: SagaEpisodeRow[] = [];
  for (const chunk of chunkArray(episodeUuids, D1_MAX_IN_PARAMS)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT uuid, name, source, source_description, content, reference_time, created_at
           FROM episodes
          WHERE tenant_id = ?
            AND group_id = ?
            AND uuid IN (${placeholders})
          ORDER BY reference_time ASC, created_at ASC, uuid ASC`,
      )
      .bind(tenantId, groupId, ...chunk)
      .all<SagaEpisodeRow>();
    loaded.push(...res.results);
  }

  sortSagaEpisodesChronologically(loaded);
  return loaded;
}

export async function summarizeSaga(
  deps: SummarizeSagaDeps,
  auth: AuthContext,
  input: SummarizeSagaInput,
): Promise<SummarizeSagaResult> {
  if (typeof input.sagaName !== "string" || input.sagaName.trim().length === 0) {
    throw new AuthError(400, "invalid_input", "saga_name must be a non-empty string");
  }

  const effectiveRequestedTenantId =
    input.tenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(deps.db, auth, effectiveRequestedTenantId);
  assertGroupAllowed(auth, input.groupId);

  const sagaRow = await deps.db
    .prepare(
      `SELECT tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at
         FROM sagas
        WHERE tenant_id = ?
          AND group_id = ?
          AND name = ?
        LIMIT 1`,
    )
    .bind(tenantId, input.groupId, input.sagaName)
    .first<SagaRecord>();

  if (!sagaRow) {
    throw new AuthError(
      404,
      "saga_not_found",
      `Saga '${input.sagaName}' not found in group '${input.groupId}'`,
    );
  }

  const episodeUuids = parseEpisodeUuids(sagaRow.episode_uuids).slice(-50);
  const orderedEpisodes = await loadChronologicalEpisodes(
    deps.db,
    tenantId,
    input.groupId,
    sagaRow.name,
    episodeUuids,
  );

  const rawPrompt = buildSagaPrompt(sagaRow.name, orderedEpisodes.slice(-50));
  const boundedPrompt = rawPrompt.slice(0, 32_768);
  const generated = await deps.extraction.generateText({
    system: SAGA_SUMMARY_SYSTEM_PROMPT,
    prompt: boundedPrompt,
  });
  const summary = generated.trim();
  const updatedAt = (deps.now ? deps.now() : new Date()).toISOString();

  await deps.db
    .prepare(
      `UPDATE sagas
          SET summary = ?, updated_at = ?
        WHERE tenant_id = ?
          AND uuid = ?
          AND group_id = ?`,
    )
    .bind(summary, updatedAt, tenantId, sagaRow.uuid, input.groupId)
    .run();

  return {
    uuid: sagaRow.uuid,
    name: sagaRow.name,
    summary,
    episodeCount: orderedEpisodes.length,
    updatedAt,
  };
}
