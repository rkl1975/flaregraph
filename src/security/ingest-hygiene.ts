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
