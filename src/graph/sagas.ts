import type { ExtractionProvider } from "../ai/extraction";
import { assertGroupAllowed } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { D1_MAX_IN_PARAMS } from "../db/batch";
import { resolveTargetTenantId } from "../db/tenants";
import type { SagaRecord } from "../db/types";
import { chunkArray, compareLex, parseDistinctJsonStringArray } from "../lib/collections";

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

const SAGA_PROMPT_MAX_CHARS = 32_768;
const SAGA_TRUNCATION_SUFFIX = "... [truncated]";

function formatSagaEpisodeEntry(ep: SagaEpisodeRow, idx: number, content: string): string {
  const sourceMeta = ep.source_description ? `${ep.source} (${ep.source_description})` : ep.source;
  return [`${idx + 1}. [${ep.reference_time}] ${ep.name} (source: ${sourceMeta})`, content].join(
    "\n",
  );
}

function buildSagaPrompt(
  sagaName: string,
  episodes: readonly SagaEpisodeRow[],
  maxChars = SAGA_PROMPT_MAX_CHARS,
): string {
  const header = `Saga: ${sagaName}\nEpisodes (${episodes.length}) in chronological order:`;
  if (episodes.length === 0) {
    return `${header}\n- (no linked episodes recorded)`;
  }

  const fullEntries = episodes.map((ep, idx) => formatSagaEpisodeEntry(ep, idx, ep.content.trim()));
  const fullPrompt = `${header}\n\n${fullEntries.join("\n\n")}`;
  if (fullPrompt.length <= maxChars) {
    return fullPrompt;
  }

  const bodyBudget = Math.max(0, maxChars - header.length - 2);
  const perEpisodeCap = Math.max(512, Math.floor(bodyBudget / episodes.length));
  const selectedReversed: string[] = [];
  let remaining = bodyBudget;

  for (let idx = episodes.length - 1; idx >= 0; idx--) {
    const ep = episodes[idx];
    if (!ep) continue;
    const sepCost = selectedReversed.length > 0 ? 2 : 0;
    const entryBudget = Math.min(remaining - sepCost, perEpisodeCap);
    if (entryBudget <= 0) {
      break;
    }

    const rawContent = ep.content.trim();
    const metaOnly = formatSagaEpisodeEntry(ep, idx, "");
    const metaOverhead = metaOnly.length;
    let entryText = formatSagaEpisodeEntry(ep, idx, rawContent);

    if (entryText.length > entryBudget) {
      const allowedContent = entryBudget - metaOverhead - SAGA_TRUNCATION_SUFFIX.length;
      if (allowedContent > 0) {
        entryText = formatSagaEpisodeEntry(
          ep,
          idx,
          `${rawContent.slice(0, allowedContent)}${SAGA_TRUNCATION_SUFFIX}`,
        );
      } else if (selectedReversed.length === 0) {
        entryText = formatSagaEpisodeEntry(ep, idx, rawContent).slice(0, entryBudget);
      } else {
        break;
      }
    }

    if (entryText.length + sepCost > remaining) {
      if (selectedReversed.length === 0) {
        selectedReversed.push(entryText.slice(0, remaining));
      }
      break;
    }

    selectedReversed.push(entryText);
    remaining -= entryText.length + sepCost;
  }

  return `${header}\n\n${selectedReversed.reverse().join("\n\n")}`.slice(0, maxChars);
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

  const tenantId = await resolveTargetTenantId(deps.db, auth, input.tenantId);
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

  const episodeUuids = parseDistinctJsonStringArray(sagaRow.episode_uuids).slice(-50);
  const orderedEpisodes = await loadChronologicalEpisodes(
    deps.db,
    tenantId,
    input.groupId,
    sagaRow.name,
    episodeUuids,
  );

  const boundedPrompt = buildSagaPrompt(sagaRow.name, orderedEpisodes.slice(-50));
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
