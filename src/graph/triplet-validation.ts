import { AuthError } from "../auth/types";
import type { EdgeRecord, EntityRecord } from "../db/types";
import { canonicalJson } from "../lib/canonical-json";
import { parseJsonStringArray } from "../lib/collections";
import {
  computeEntityTextSha256,
  MAX_ATTRIBUTES_KEYS,
  MAX_ENTITY_LABEL_CHARS,
  MAX_ENTITY_LABELS,
  normalizeEntityName,
} from "./text";

const MAX_ATTRIBUTES_SERIALIZED_CHARS = 8192;

export interface TripletEntityInput {
  uuid?: string;
  name: string;
  labels?: string[];
  summary?: string;
  attributes?: Record<string, unknown> | null;
}

export interface TripletEdgeInput {
  uuid?: string;
  name: string;
  fact: string;
  valid_at?: string | null;
  invalid_at?: string | null;
  expired_at?: string | null;
  attributes?: Record<string, unknown> | null;
}

export interface AddTripletInput {
  tenantId?: string;
  groupId?: string;
  sourceEntity: TripletEntityInput;
  targetEntity: TripletEntityInput;
  edge: TripletEdgeInput;
}

export interface ResolvedEntityDraft {
  uuid: string;
  name: string;
  normalizedName: string;
  labels: string[];
  labelsJson: string;
  summary: string;
  text: string;
  textSha256: string;
  attributesJson: string | null;
  createdAt: string;
  updatedAt: string;
  created: boolean;
  needsEmbed: boolean;
  existing: EntityRecord | null;
}

export function assertNonEmptyTrimmedString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function assertOptionalId(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string when provided`);
  }
  return value.trim();
}

export function assertOptionalNullableTimestamp(
  value: unknown,
  field: string,
): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AuthError(400, "invalid_input", `${field} must be a non-empty string or null`);
  }
  return value.trim();
}

function assertOptionalLabels(value: unknown, field: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AuthError(400, "invalid_input", `${field} must be an array of strings`);
  }
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new AuthError(400, "invalid_input", `${field} entries must be non-empty strings`);
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_ENTITY_LABEL_CHARS) {
      throw new AuthError(
        400,
        "invalid_input",
        `${field} entries must not exceed ${MAX_ENTITY_LABEL_CHARS} chars`,
      );
    }
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  if (normalized.length > MAX_ENTITY_LABELS) {
    throw new AuthError(
      400,
      "invalid_input",
      `${field} must not exceed ${MAX_ENTITY_LABELS} entries`,
    );
  }
  return normalized;
}

export function assertOptionalAttributes(
  value: unknown,
  field: string,
): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AuthError(400, "invalid_input", `${field} must be a plain object or null`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > MAX_ATTRIBUTES_KEYS) {
    throw new AuthError(
      400,
      "invalid_input",
      `${field} must not exceed ${MAX_ATTRIBUTES_KEYS} keys`,
    );
  }
  for (const key of keys) {
    if (key.length > 64) {
      throw new AuthError(400, "invalid_input", `${field} keys must not exceed 64 chars`);
    }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(record);
  } catch {
    throw new AuthError(400, "invalid_input", `${field} must be JSON-serializable`);
  }
  if (serialized.length > MAX_ATTRIBUTES_SERIALIZED_CHARS) {
    throw new AuthError(
      400,
      "invalid_input",
      `${field} must not exceed ${MAX_ATTRIBUTES_SERIALIZED_CHARS} serialized chars`,
    );
  }
  return record;
}

function attributesJsonEqual(a: string | null, b: string | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  try {
    return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b));
  } catch {
    return false;
  }
}

export async function buildEntityDraft(
  entityInput: TripletEntityInput,
  fieldPrefix: string,
  existing: EntityRecord | null,
  explicitUuid: string | undefined,
  matchedByNormalizedName: boolean,
  nowIso: string,
): Promise<ResolvedEntityDraft> {
  const inputName = assertNonEmptyTrimmedString(entityInput.name, `${fieldPrefix}.name`);
  const name = matchedByNormalizedName && existing ? existing.name : inputName;
  const normalizedName = normalizeEntityName(name);
  const inputLabels = assertOptionalLabels(entityInput.labels, `${fieldPrefix}.labels`);
  if (entityInput.summary !== undefined && typeof entityInput.summary !== "string") {
    throw new AuthError(400, "invalid_input", `${fieldPrefix}.summary must be a string`);
  }
  const inputAttributes = assertOptionalAttributes(
    entityInput.attributes,
    `${fieldPrefix}.attributes`,
  );

  const uuid = existing ? existing.uuid : (explicitUuid ?? crypto.randomUUID());
  const labels =
    inputLabels !== undefined
      ? inputLabels
      : existing
        ? parseJsonStringArray(existing.labels)
        : ["Entity"];
  const labelsJson = JSON.stringify(labels);
  const summary =
    entityInput.summary !== undefined ? entityInput.summary : existing ? existing.summary : "";
  const attributesJson =
    inputAttributes !== undefined
      ? inputAttributes === null
        ? null
        : JSON.stringify(inputAttributes)
      : existing
        ? existing.attributes
        : null;

  const text = `${name}\n${summary}`;
  const textSha256 = await computeEntityTextSha256(name, summary);
  const needsEmbed = existing === null || existing.text_sha256 !== textSha256;

  return {
    uuid,
    name,
    normalizedName,
    labels,
    labelsJson,
    summary,
    text,
    textSha256,
    attributesJson,
    createdAt: existing ? existing.created_at : nowIso,
    updatedAt: nowIso,
    created: existing === null,
    needsEmbed,
    existing,
  };
}

export function edgeMatchesExisting(
  existingEdge: EdgeRecord,
  candidate: {
    sourceNodeUuid: string;
    targetNodeUuid: string;
    name: string;
    fact: string;
    validAt: string | null;
    invalidAt: string | null;
    expiredAt: string | null;
    attributesJson: string | null;
  },
): boolean {
  return (
    candidate.sourceNodeUuid === existingEdge.source_node_uuid &&
    candidate.targetNodeUuid === existingEdge.target_node_uuid &&
    candidate.name === existingEdge.name &&
    candidate.fact === existingEdge.fact &&
    candidate.validAt === existingEdge.valid_at &&
    candidate.invalidAt === existingEdge.invalid_at &&
    candidate.expiredAt === existingEdge.expired_at &&
    attributesJsonEqual(candidate.attributesJson, existingEdge.attributes)
  );
}
