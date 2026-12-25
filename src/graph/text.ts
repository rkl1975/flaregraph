import { parseJsonStringArray } from "../lib/collections";
import { sha256Hex } from "../lib/crypto";
import type { ExtractedEntity, JsonScalar } from "./extraction-schema";

export interface NormalizedCandidate {
  name: string;
  normalizedName: string;
  labels: string[];
  summary: string;
  attributes: Record<string, JsonScalar> | null;
}

export function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export async function computeEntityTextSha256(name: string, summary: string): Promise<string> {
  return sha256Hex(`${name}\n${summary}`);
}

export async function computeEdgeTextSha256(name: string, fact: string): Promise<string> {
  return sha256Hex(`${name}\n${fact}`);
}

function cleanLabels(labels: readonly string[] | undefined): string[] {
  const cleaned: string[] = [];
  for (const label of labels ?? []) {
    const trimmed = label.trim();
    if (trimmed.length > 0 && !cleaned.includes(trimmed)) {
      cleaned.push(trimmed);
    }
  }
  return cleaned.length > 0 ? cleaned : ["Entity"];
}

export function mergeLabelArrays(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  return cleanLabels([...existing, ...incoming]);
}

export function parseLabelsJson(raw: string): string[] {
  return cleanLabels(parseJsonStringArray(raw));
}

export function parseAttributesJson(raw: string | null): Record<string, JsonScalar> | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, JsonScalar>;
  } catch {
    return null;
  }
}

export function mergeAttributes(
  existing: Record<string, JsonScalar> | null,
  incoming: Record<string, JsonScalar> | null | undefined,
): Record<string, JsonScalar> | null {
  if (!existing && !incoming) {
    return null;
  }
  return {
    ...(existing ?? {}),
    ...(incoming ?? {}),
  };
}

export function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function getOwnString(record: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function setOwnString(record: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function deduplicateBatchEntities(
  entities: readonly ExtractedEntity[],
): NormalizedCandidate[] {
  const byNorm = new Map<string, NormalizedCandidate>();

  for (const entity of entities) {
    const trimmedName = entity.name.trim();
    const normalizedName = normalizeEntityName(trimmedName);
    if (normalizedName.length === 0) {
      continue;
    }

    const incomingLabels = cleanLabels(entity.labels);
    const incomingSummary = entity.summary.trim();
    const incomingAttributes = entity.attributes ?? null;

    const existing = byNorm.get(normalizedName);
    if (!existing) {
      byNorm.set(normalizedName, {
        name: trimmedName,
        normalizedName,
        labels: incomingLabels,
        summary: incomingSummary,
        attributes: incomingAttributes ? { ...incomingAttributes } : null,
      });
      continue;
    }

    existing.labels = mergeLabelArrays(existing.labels, incomingLabels);
    if (incomingSummary.length > existing.summary.length) {
      existing.summary = incomingSummary;
    }
    existing.attributes = mergeAttributes(existing.attributes, incomingAttributes);
  }

  return Array.from(byNorm.values());
}
