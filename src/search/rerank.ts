import { createLogger, type StructuredLogger } from "../observability/logger";
import { compareByScoreDescUuidAsc } from "./common";

export const DEFAULT_MMR_LAMBDA = 0.7;
export const MAX_RERANK_CANDIDATES = 30;
export const MAX_RERANK_TEXT_CHARS = 2000;
export const MAX_MMR_TOKENS_PER_ITEM = 256;
export const DEFAULT_WORKERS_AI_RERANKER_MODEL = "@cf/baai/bge-reranker-base";

export interface RerankerBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

function tokenizeForSimilarity(text: string): Set<string> {
  const truncated = text.slice(0, MAX_RERANK_TEXT_CHARS);
  const tokens = truncated
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1);
  const set = new Set<string>();
  for (const token of tokens) {
    set.add(token);
    if (set.size >= MAX_MMR_TOKENS_PER_ITEM) {
      break;
    }
  }
  return set;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

interface RerankerScoreEntry {
  id: number;
  score: number;
}

function parseRerankerResponse(raw: unknown): RerankerScoreEntry[] {
  if (!raw || typeof raw !== "object") {
    return [];
  }
  const container = raw as { response?: unknown; data?: unknown };
  const list = Array.isArray(container.response)
    ? container.response
    : Array.isArray(container.data)
      ? container.data
      : Array.isArray(raw)
        ? raw
        : [];

  const entries: RerankerScoreEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as { id?: unknown; score?: unknown };
    if (
      typeof candidate.id === "number" &&
      Number.isInteger(candidate.id) &&
      typeof candidate.score === "number" &&
      Number.isFinite(candidate.score)
    ) {
      entries.push({ id: candidate.id, score: candidate.score });
    }
  }
  return entries;
}

function rescaleToBoundedRange<T extends { score: number }>(
  reordered: T[],
  bounded: readonly T[],
): T[] {
  const maxScore = Math.max(...bounded.map((x) => x.score));
  const minScore = Math.min(...bounded.map((x) => x.score));
  const denom = reordered.length - 1;
  const flatStep = Math.max(Math.abs(minScore), 1) * 1e-6;
  return reordered.map((item, idx) => ({
    ...item,
    score:
      maxScore > minScore
        ? maxScore - (idx / denom) * (maxScore - minScore)
        : minScore + (denom - idx) * flatStep,
  }));
}

/**
 * Re-scores up to MAX_RERANK_CANDIDATES items using Cloudflare Workers AI
 * cross-encoder reranker (default: @cf/baai/bge-reranker-base).
 * Degrades gracefully to the original RRF order if ai.run throws or returns empty results.
 * Partitions scored vs unscored items so incompatible score scales are never mixed.
 */
export async function rerankWithCrossEncoder<T extends { score: number; uuid: string }>(
  ai: RerankerBinding,
  query: string,
  candidates: readonly T[],
  getText: (item: T) => string,
  model = DEFAULT_WORKERS_AI_RERANKER_MODEL,
  logger?: StructuredLogger,
): Promise<T[]> {
  if (candidates.length <= 1) {
    return [...candidates];
  }

  const bounded = candidates.slice(0, MAX_RERANK_CANDIDATES);
  const tail = candidates.slice(MAX_RERANK_CANDIDATES);
  const contexts = bounded.map((item) => ({ text: getText(item).slice(0, MAX_RERANK_TEXT_CHARS) }));

  let raw: unknown;
  try {
    raw = await ai.run(model, {
      query: query.slice(0, 1000),
      contexts,
      top_k: bounded.length,
    });
  } catch (err) {
    const effectiveLogger = logger ?? createLogger({ component: "search-rerank" });
    effectiveLogger.warn("cross_encoder_rerank_fallback", {
      model,
      candidate_count: bounded.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return [...bounded, ...tail];
  }

  const parsed = parseRerankerResponse(raw);
  if (parsed.length === 0) {
    return [...bounded, ...tail];
  }

  const scoreByIndex = new Map<number, number>();
  for (const entry of parsed) {
    if (entry.id >= 0 && entry.id < bounded.length && !scoreByIndex.has(entry.id)) {
      scoreByIndex.set(entry.id, entry.score);
    }
  }

  if (scoreByIndex.size === 0) {
    return [...bounded, ...tail];
  }

  if (scoreByIndex.size === bounded.length) {
    const scoredEntries: Array<{ item: T; ceScore: number; origIdx: number }> = [];
    for (let idx = 0; idx < bounded.length; idx++) {
      const item = bounded[idx];
      const ceScore = scoreByIndex.get(idx);
      if (!item || ceScore === undefined) continue;
      scoredEntries.push({ item: { ...item, score: ceScore }, ceScore, origIdx: idx });
    }
    scoredEntries.sort((a, b) => {
      if (b.ceScore !== a.ceScore) {
        return b.ceScore - a.ceScore;
      }
      return a.origIdx - b.origIdx;
    });
    const scored = scoredEntries.map((entry) => entry.item);
    if (tail.length > 0) {
      return [...rescaleToBoundedRange(scored, bounded), ...tail];
    }
    return [...scored, ...tail];
  }

  const scoredEntries: Array<{ item: T; ceScore: number; origIdx: number }> = [];
  const unscoredItems: T[] = [];
  for (let idx = 0; idx < bounded.length; idx++) {
    const item = bounded[idx];
    if (!item) continue;
    const ceScore = scoreByIndex.get(idx);
    if (ceScore !== undefined) {
      scoredEntries.push({ item, ceScore, origIdx: idx });
    } else {
      unscoredItems.push(item);
    }
  }

  scoredEntries.sort((a, b) => {
    if (b.ceScore !== a.ceScore) {
      return b.ceScore - a.ceScore;
    }
    return a.origIdx - b.origIdx;
  });

  const reordered = [...scoredEntries.map((entry) => entry.item), ...unscoredItems];
  const reassigned = rescaleToBoundedRange(reordered, bounded);

  return [...reassigned, ...tail];
}

/**
 * CPU-bounded Maximal Marginal Relevance (MMR) diversity reranking over at most
 * MAX_RERANK_CANDIDATES items using Unicode-aware normalized token Jaccard similarity.
 */
export function rerankWithMmr<T extends { score: number; uuid: string }>(
  candidates: readonly T[],
  getText: (item: T) => string,
  maxResults: number,
  lambda = DEFAULT_MMR_LAMBDA,
): T[] {
  if (candidates.length <= 1 || maxResults <= 1) {
    return [...candidates].sort(compareByScoreDescUuidAsc).slice(0, Math.max(0, maxResults));
  }

  const clampedLambda = Number.isFinite(lambda)
    ? Math.min(1, Math.max(0, lambda))
    : DEFAULT_MMR_LAMBDA;
  const bounded = [...candidates.slice(0, MAX_RERANK_CANDIDATES)].sort(compareByScoreDescUuidAsc);
  const targetCount = Math.min(maxResults, bounded.length);

  let maxScore = Number.NEGATIVE_INFINITY;
  let minScore = Number.POSITIVE_INFINITY;
  for (const item of bounded) {
    if (item.score > maxScore) maxScore = item.score;
    if (item.score < minScore) minScore = item.score;
  }
  const range = maxScore - minScore;
  const normalizedRelevance = bounded.map((item) =>
    range > 0 ? (item.score - minScore) / range : 1,
  );
  const tokenSets = bounded.map((item) => tokenizeForSimilarity(getText(item)));

  const selectedIndices: number[] = [];
  const remaining = new Set<number>(bounded.map((_, idx) => idx));

  selectedIndices.push(0);
  remaining.delete(0);

  while (selectedIndices.length < targetCount && remaining.size > 0) {
    let bestIdx = -1;
    let bestMmr = Number.NEGATIVE_INFINITY;

    for (const idx of remaining) {
      const candidateTokens = tokenSets[idx];
      const rel = normalizedRelevance[idx] ?? 0;
      let maxSim = 0;
      if (candidateTokens) {
        for (const chosenIdx of selectedIndices) {
          const chosenTokens = tokenSets[chosenIdx];
          if (chosenTokens) {
            const sim = jaccardSimilarity(candidateTokens, chosenTokens);
            if (sim > maxSim) {
              maxSim = sim;
            }
          }
        }
      }
      const mmrScore = clampedLambda * rel - (1 - clampedLambda) * maxSim;
      if (
        bestIdx === -1 ||
        mmrScore > bestMmr ||
        (mmrScore === bestMmr && (bounded[idx]?.uuid ?? "") < (bounded[bestIdx]?.uuid ?? ""))
      ) {
        bestMmr = mmrScore;
        bestIdx = idx;
      }
    }

    if (bestIdx === -1) {
      break;
    }
    selectedIndices.push(bestIdx);
    remaining.delete(bestIdx);
  }

  const selected = selectedIndices
    .map((idx) => bounded[idx])
    .filter((item): item is T => item !== undefined);
  if (maxResults > bounded.length) {
    selected.push(...candidates.slice(MAX_RERANK_CANDIDATES, maxResults));
  }
  return selected;
}
