import { AuthError } from "../auth/types";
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

/** Maximum container nesting depth accepted by structured secret scanning. */
export const MAX_SECRET_SCAN_DEPTH = 64;
/** Maximum number of values (strings, keys, scalars, containers) visited per scan. */
export const MAX_SECRET_SCAN_NODES = 500_000;

/**
 * Thrown when structured input exceeds the depth or node budget so callers
 * reject it as a controlled 400 instead of risking a stack overflow (SEC-020).
 */
export class PayloadComplexityError extends AuthError {
  constructor(message: string) {
    super(400, "invalid_input", message);
    this.name = "PayloadComplexityError";
  }
}

/**
 * Iteratively walks `value` in document order (keys before their values),
 * calling `visit` for every string. Returns the first non-null visit result.
 * Throws PayloadComplexityError when nesting or node budgets are exceeded.
 */
function walkStrings(
  value: unknown,
  visit: (text: string) => SecretMatch | null,
): SecretMatch | null {
  const seen = new Set<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;

  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    nodes += 1;
    if (nodes > MAX_SECRET_SCAN_NODES) {
      throw new PayloadComplexityError(
        `Payload exceeds the maximum of ${MAX_SECRET_SCAN_NODES} values allowed for secret scanning`,
      );
    }
    const current = frame.value;
    if (typeof current === "string") {
      const result = visit(current);
      if (result !== null) {
        return result;
      }
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    const childDepth = frame.depth + 1;
    if (childDepth > MAX_SECRET_SCAN_DEPTH) {
      throw new PayloadComplexityError(
        `Payload exceeds the maximum nesting depth of ${MAX_SECRET_SCAN_DEPTH}`,
      );
    }
    seen.add(current);

    // Push children in reverse so the stack pops them in document order.
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ value: current[i], depth: childDepth });
      }
      continue;
    }
    const entries = Object.entries(current);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry === undefined) {
        continue;
      }
      stack.push({ value: entry[1], depth: childDepth });
      stack.push({ value: entry[0], depth: childDepth });
    }
  }
  return null;
}

/**
 * Scans every string and object key in `value` for secrets. Traversal is
 * iterative and bounded; oversized or overly nested input throws
 * PayloadComplexityError (HTTP 400 `invalid_input`).
 */
export function detectSecretInUnknownValue(value: unknown): SecretMatch | null {
  return walkStrings(value, detectSecretInText);
}

function detectSecretInRecord(record: Record<string, unknown> | undefined): SecretMatch | null {
  if (!record) {
    return null;
  }
  const deepMatch = detectSecretInUnknownValue(record);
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
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(input.content);
    } catch {
      // Non-JSON content already scanned as raw text above.
    }
    // Outside the try so PayloadComplexityError fails closed instead of being swallowed.
    const parsedMatch = detectSecretInUnknownValue(parsedJson);
    if (parsedMatch) {
      return parsedMatch;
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
    try {
      walkStrings(parsed, () => null);
    } catch (err) {
      if (err instanceof PayloadComplexityError) {
        return { ok: false, code: "invalid_json_episode", message: err.message };
      }
      throw err;
    }
    return { ok: true, content: JSON.stringify(parsed) };
  }

  return { ok: true, content: normalizedNewlines };
}
