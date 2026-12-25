import type { DecisionProvider } from "../ai/decisions";
import type { EdgeRecord } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import type { ScopedVectorMatch } from "../vector/client";
import { cosineSimilarity } from "../vector/constants";
import type { ExtractedFact } from "./extraction-schema";

export interface PreparedFact {
  index: number;
  fact: ExtractedFact;
  sourceUuid: string;
  targetUuid: string;
  factName: string;
  factText: string;
  embedText: string;
  textSha256: string;
  newEdgeUuid: string;
}

export async function deterministicEdgeUuid(
  tenantId: string,
  groupId: string,
  episodeUuid: string,
  index: number,
  sourceUuid: string,
  targetUuid: string,
  textSha256: string,
): Promise<string> {
  const hex = await sha256Hex(
    `${tenantId}\0${groupId}\0${episodeUuid}\0${index}\0${sourceUuid}\0${targetUuid}\0${textSha256}`,
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function parseIsoTimestampMs(
  candidate: string | null | undefined,
  fallbackPrimary: string,
  fallbackSecondary: string,
): number {
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const primaryMs = Date.parse(fallbackPrimary);
  if (Number.isFinite(primaryMs)) {
    return primaryMs;
  }
  const secondaryMs = Date.parse(fallbackSecondary);
  if (Number.isFinite(secondaryMs)) {
    return secondaryMs;
  }
  return 0;
}

export function collectContradictionCandidates(params: {
  item: PreparedFact;
  vector: readonly number[];
  rawVectorMatches: readonly Pick<ScopedVectorMatch, "uuid" | "score">[];
  activeEdgesByUuid: ReadonlyMap<string, EdgeRecord>;
  activeBatchEdgeVectors: ReadonlyMap<string, readonly number[]>;
  invalidatedInBatch: ReadonlySet<string>;
  similarityThreshold: number;
  vectorTopK: number;
}): Map<string, EdgeRecord> {
  const {
    item,
    vector,
    rawVectorMatches,
    activeEdgesByUuid,
    activeBatchEdgeVectors,
    invalidatedInBatch,
    similarityThreshold,
    vectorTopK,
  } = params;

  // Gather deduplicated active candidates strictly scoped to (tenantId, groupId)
  const candidatesByUuid = new Map<string, EdgeRecord>();

  for (const candidate of activeEdgesByUuid.values()) {
    if (candidate.uuid === item.newEdgeUuid || invalidatedInBatch.has(candidate.uuid)) {
      continue;
    }
    const samePair =
      (candidate.source_node_uuid === item.sourceUuid &&
        candidate.target_node_uuid === item.targetUuid) ||
      (candidate.source_node_uuid === item.targetUuid &&
        candidate.target_node_uuid === item.sourceUuid);
    if (samePair) {
      candidatesByUuid.set(candidate.uuid, candidate);
    }
  }

  for (const match of rawVectorMatches) {
    if (match.score < similarityThreshold) {
      continue;
    }
    if (match.uuid === item.newEdgeUuid || invalidatedInBatch.has(match.uuid)) {
      continue;
    }
    const hydrated = activeEdgesByUuid.get(match.uuid);
    if (hydrated) {
      candidatesByUuid.set(hydrated.uuid, hydrated);
    }
  }

  // Check active edges inserted earlier in this same batch (not yet present in Vectorize)
  const batchVectorMatches: Array<{ uuid: string; score: number }> = [];
  for (const [batchEdgeUuid, batchVector] of activeBatchEdgeVectors.entries()) {
    if (
      batchEdgeUuid === item.newEdgeUuid ||
      invalidatedInBatch.has(batchEdgeUuid) ||
      candidatesByUuid.has(batchEdgeUuid)
    ) {
      continue;
    }
    const score = cosineSimilarity(vector, batchVector);
    if (score >= similarityThreshold) {
      batchVectorMatches.push({ uuid: batchEdgeUuid, score });
    }
  }
  batchVectorMatches.sort((a, b) => b.score - a.score);
  for (const match of batchVectorMatches.slice(0, vectorTopK)) {
    const batchEdge = activeEdgesByUuid.get(match.uuid);
    if (batchEdge) {
      candidatesByUuid.set(batchEdge.uuid, batchEdge);
    }
  }

  return candidatesByUuid;
}

export interface TemporalInvalidationResult {
  decisionCalls: number;
  toInvalidateUuids: string[];
  finalInvalidAt: string | null;
  preClosed: boolean;
}

export async function evaluateTemporalInvalidation(params: {
  decision: DecisionProvider;
  candidates: Iterable<EdgeRecord>;
  item: PreparedFact;
  newValidAt: string;
  newValidAtMs: number;
  explicitInvalidAt: string | null;
  nowIso: string;
}): Promise<TemporalInvalidationResult> {
  const { decision: decisionProvider, candidates, item, newValidAt, newValidAtMs, nowIso } = params;

  let decisionCalls = 0;
  const toInvalidateUuids: string[] = [];
  let preClosedInvalidAt: string | null = null;
  let preClosedInvalidAtMs: number | null = null;

  for (const candidate of candidates) {
    decisionCalls += 1;
    const decision = await decisionProvider.decideYesNo({
      instructions:
        "Determine whether the new fact contradicts, replaces, or invalidates the existing active knowledge graph fact.",
      input: JSON.stringify({
        candidate_uuid: candidate.uuid,
        existing_fact: {
          uuid: candidate.uuid,
          name: candidate.name,
          fact: candidate.fact,
          valid_at: candidate.valid_at,
          created_at: candidate.created_at,
        },
        new_fact: {
          name: item.factName,
          fact: item.factText,
          valid_at: newValidAt,
        },
      }),
      trueCriteria:
        "The new fact contradicts, updates, or supersedes the existing fact so both cannot simultaneously be active (for example: changed role, employer, location, status, preference, or corrected value).",
      falseCriteria:
        "Both facts can coexist as compatible, additive, or unrelated truths without contradiction.",
    });

    if (!decision.answer) {
      continue;
    }

    const existingValidAtStr = candidate.valid_at ?? candidate.created_at;
    const existingValidAtMs = parseIsoTimestampMs(existingValidAtStr, candidate.created_at, nowIso);

    if (newValidAtMs >= existingValidAtMs) {
      // New fact is newer or contemporaneous -> invalidate the older active edge
      toInvalidateUuids.push(candidate.uuid);
    } else {
      // Out-of-order historical fact (new.valid_at < existing.valid_at):
      // keep the newer existing edge active, and pre-close the historical fact.
      if (preClosedInvalidAtMs === null || existingValidAtMs < preClosedInvalidAtMs) {
        preClosedInvalidAt = existingValidAtStr;
        preClosedInvalidAtMs = existingValidAtMs;
      }
    }
  }

  let finalInvalidAt: string | null = params.explicitInvalidAt;
  let preClosed = false;
  if (preClosedInvalidAt !== null) {
    if (finalInvalidAt === null) {
      finalInvalidAt = preClosedInvalidAt;
    } else {
      const explicitMs = parseIsoTimestampMs(finalInvalidAt, preClosedInvalidAt, nowIso);
      if (preClosedInvalidAtMs !== null && preClosedInvalidAtMs < explicitMs) {
        finalInvalidAt = preClosedInvalidAt;
      }
    }
    preClosed = true;
  }

  return {
    decisionCalls,
    toInvalidateUuids,
    finalInvalidAt,
    preClosed,
  };
}
