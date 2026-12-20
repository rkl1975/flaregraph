export interface SecretMatch {
  category: string;
}

const SECRET_RULES: ReadonlyArray<{ category: string; pattern: RegExp }> = [
  {
    category: "flaregraph_api_key",
    pattern: /\bfg_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}\b/,
  },
  {
    category: "legacy_graphiti_api_key",
    pattern: /\bgcf_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}\b/,
  },
  {
    category: "confirm_token",
    pattern: /\b(?:fgct|gcfct)_[A-Za-z0-9_-]{10,}\b/,
  },
  {
    category: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{33,}\b/,
  },
  {
    category: "openai_api_key",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    category: "github_token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  },
  {
    category: "github_pat",
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    category: "aws_access_key",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    category: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    category: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  },
];

export function detectSecretInText(text: string): SecretMatch | null {
  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(text)) {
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
  sourceDescription?: string;
  agentId?: string;
  referenceTime?: string;
  saga?: string;
  sagaPreviousEpisodeUuid?: string;
  entityTypes?: Record<string, unknown>;
  edgeTypes?: Record<string, unknown>;
}

function detectSecretInUnknown(value: unknown, seen: Set<unknown>): SecretMatch | null {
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
      const match = detectSecretInUnknown(item, seen);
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
    const valMatch = detectSecretInUnknown(entryValue, seen);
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
  const deepMatch = detectSecretInUnknown(record, new Set<unknown>());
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
