import { SECRET_DETECT_RULES } from "../lib/secret-patterns";

export interface SecretMatch {
  category: string;
}

export function detectSecretInText(text: string): SecretMatch | null {
  for (const rule of SECRET_DETECT_RULES) {
    if (rule.detectPattern.test(text)) {
      return { category: rule.category };
    }
  }
  return null;
}

export interface EpisodeSecretScanInput {
  groupId?: string;
  uuid?: string;
  name: string;
  content: string;
  source?: "text" | "json" | "message";
  sourceDescription?: string;
  agentId?: string;
  referenceTime?: string;
  saga?: string;
  sagaPreviousEpisodeUuid?: string;
  entityTypes?: Record<string, unknown>;
  edgeTypes?: Record<string, unknown>;
}

export function detectSecretInUnknownValue(
  value: unknown,
  seen: Set<unknown> = new Set<unknown>(),
): SecretMatch | null {
  if (typeof value === "string") {
    return detectSecretInText(value);
  }
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const match = detectSecretInUnknownValue(item, seen);
      if (match) {
        return match;
      }
    }
    return null;
  }

  for (const [key, entryValue] of Object.entries(value)) {
    const keyMatch = detectSecretInText(key);
    if (keyMatch) {
      return keyMatch;
    }
    const valMatch = detectSecretInUnknownValue(entryValue, seen);
    if (valMatch) {
      return valMatch;
    }
  }
  return null;
}

function detectSecretInRecord(record: Record<string, unknown> | undefined): SecretMatch | null {
  if (!record) {
    return null;
  }
  const deepMatch = detectSecretInUnknownValue(record, new Set<unknown>());
  if (deepMatch) {
    return deepMatch;
  }
  try {
    return detectSecretInText(JSON.stringify(record));
  } catch {
    return null;
  }
}

export function detectSecretInEpisodeFields(input: EpisodeSecretScanInput): SecretMatch | null {
  const stringCandidates = [
    input.groupId,
    input.uuid,
    input.name,
    input.content,
    input.sourceDescription,
    input.agentId,
    input.referenceTime,
    input.saga,
    input.sagaPreviousEpisodeUuid,
  ];
  for (const candidate of stringCandidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const match = detectSecretInText(candidate);
    if (match) {
      return match;
    }
  }
  if (input.source === "json" || input.content.startsWith("{") || input.content.startsWith("[")) {
    try {
      const parsedJson: unknown = JSON.parse(input.content);
      const parsedMatch = detectSecretInUnknownValue(parsedJson);
      if (parsedMatch) {
        return parsedMatch;
      }
    } catch {
      // Non-JSON content already scanned as raw text above.
    }
  }
  return detectSecretInRecord(input.entityTypes) ?? detectSecretInRecord(input.edgeTypes);
}

export function normalizeEpisodeContent(
  rawContent: string,
  source: "text" | "json" | "message",
):
  | { ok: true; content: string }
  | { ok: false; code: "invalid_json_episode" | "invalid_input"; message: string } {
  const normalizedNewlines = rawContent
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (normalizedNewlines.length === 0) {
    return {
      ok: false,
      code: "invalid_input",
      message: "Either episode_body or content must be a non-empty non-whitespace string",
    };
  }

  if (source === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizedNewlines);
    } catch {
      return {
        ok: false,
        code: "invalid_json_episode",
        message: "episode_body must be valid JSON when source is 'json'",
      };
    }
    return { ok: true, content: JSON.stringify(parsed) };
  }

  return { ok: true, content: normalizedNewlines };
}
