export const DEFAULT_MMR_LAMBDA = 0.7;
export const MAX_RERANK_CANDIDATES = 30;
export const DEFAULT_WORKERS_AI_RERANKER_MODEL = "@cf/baai/bge-reranker-base";

export interface RerankerBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export function isFeatureFlagEnabled(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

function compareScoredDescUuidAsc<T extends { score: number; uuid: string }>(a: T, b: T): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  return a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0;
}

function tokenizeForSimilarity(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
  return new Set(tokens);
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

/**
 * Re-scores up to MAX_RERANK_CANDIDATES items using Cloudflare Workers AI
 * cross-encoder reranker (default: @cf/baai/bge-reranker-base).
 */
export async function rerankWithCrossEncoder<T extends { score: number; uuid: string }>(
  ai: RerankerBinding,
  query: string,
  candidates: readonly T[],
  getText: (item: T) => string,
  model = DEFAULT_WORKERS_AI_RERANKER_MODEL,
): Promise<T[]> {
  if (candidates.length <= 1) {
    return [...candidates];
  }

  const bounded = candidates.slice(0, MAX_RERANK_CANDIDATES);
  const contexts = bounded.map((item) => ({ text: getText(item).slice(0, 2000) }));

  const raw = await ai.run(model, {
    query: query.slice(0, 1000),
    contexts,
    top_k: bounded.length,
  });

  const parsed = parseRerankerResponse(raw);
  if (parsed.length === 0) {
    return [...bounded];
  }

  const scoreByIndex = new Map<number, number>();
  for (const entry of parsed) {
    if (entry.id >= 0 && entry.id < bounded.length && !scoreByIndex.has(entry.id)) {
      scoreByIndex.set(entry.id, entry.score);
    }
  }

  const rescored = bounded.map((item, idx) => {
    const ceScore = scoreByIndex.get(idx);
    return ceScore !== undefined ? { ...item, score: ceScore } : { ...item };
  });

  rescored.sort(compareScoredDescUuidAsc);
  return rescored;
}

/**
 * CPU-bounded Maximal Marginal Relevance (MMR) diversity reranking over at most
 * MAX_RERANK_CANDIDATES items using normalized token Jaccard similarity.
 */
export function rerankWithMmr<T extends { score: number; uuid: string }>(
  candidates: readonly T[],
  getText: (item: T) => string,
  maxResults: number,
  lambda = DEFAULT_MMR_LAMBDA,
): T[] {
  if (candidates.length <= 1 || maxResults <= 1) {
    return candidates.slice(0, Math.max(0, maxResults));
  }

  const clampedLambda = Number.isFinite(lambda)
    ? Math.min(1, Math.max(0, lambda))
    : DEFAULT_MMR_LAMBDA;
  const bounded = candidates.slice(0, MAX_RERANK_CANDIDATES);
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

  // Always pick the top-relevance candidate first (bounded is pre-sorted).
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

  return selectedIndices.map((idx) => bounded[idx]).filter((item): item is T => item !== undefined);
}
