export type SecretPatternCategory =
  | "flaregraph_api_key"
  | "legacy_graphiti_api_key"
  | "confirm_token"
  | "google_api_key"
  | "openai_api_key"
  | "github_token"
  | "github_pat"
  | "aws_access_key"
  | "private_key"
  | "bearer_token";

export interface RedactPatternSpec {
  readonly source: string;
  readonly flags: string;
}

export interface SecretPatternRule {
  readonly id: string;
  readonly category: SecretPatternCategory;
  readonly detectPattern: RegExp;
  readonly redactPattern: RedactPatternSpec;
  readonly replacement: string;
}

const PEM_LABEL = "[A-Z0-9 ]{0,32}";
const PEM_HEADER = `-----BEGIN ${PEM_LABEL}PRIVATE KEY(?: BLOCK)?-----`;
const PEM_FOOTER = `-----END ${PEM_LABEL}PRIVATE KEY(?: BLOCK)?-----`;
const PEM_COMPLETE_BODY = `(?:(?!-----BEGIN )[\\s\\S]){0,16384}?${PEM_FOOTER}`;
const PEM_ARMOR_HEADERS =
  "(?:(?:\\\\r|\\\\n|[\\r\\n])+(?:Proc-Type|DEK-Info|Version|Comment|Charset|Hash):[ \\tA-Za-z0-9,._+()/@:;-]*){0,16}";
const PEM_TRUNCATED_BODY = `${PEM_ARMOR_HEADERS}(?:(?:\\\\r|\\\\n|[\\r\\n \\t])+(?!-----BEGIN )[A-Za-z0-9+/=_-]+){0,256}`;

function freezeRule(rule: SecretPatternRule): SecretPatternRule {
  return Object.freeze({
    ...rule,
    redactPattern: Object.freeze({ ...rule.redactPattern }),
  });
}

const FLAREGRAPH_API_KEY_RULE = freezeRule({
  id: "flaregraph_api_key",
  category: "flaregraph_api_key",
  detectPattern: /(?<![A-Za-z0-9])fg_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])fg_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "fg_[REDACTED]",
});

const LEGACY_GRAPHITI_API_KEY_RULE = freezeRule({
  id: "legacy_graphiti_api_key",
  category: "legacy_graphiti_api_key",
  detectPattern: /(?<![A-Za-z0-9])gcf_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])gcf_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "gcf_[REDACTED]",
});

const CONFIRM_TOKEN_RULE = freezeRule({
  id: "confirm_token",
  category: "confirm_token",
  detectPattern: /(?<![A-Za-z0-9])fgct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])fgct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "fgct_[REDACTED]",
});

const LEGACY_CONFIRM_TOKEN_RULE = freezeRule({
  id: "legacy_confirm_token",
  category: "confirm_token",
  detectPattern: /(?<![A-Za-z0-9])gcfct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])gcfct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "gcfct_[REDACTED]",
});

const GOOGLE_API_KEY_RULE = freezeRule({
  id: "google_api_key",
  category: "google_api_key",
  detectPattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{33,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{33,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "AIza[REDACTED]",
});

const OPENAI_API_KEY_RULE = freezeRule({
  id: "openai_api_key",
  category: "openai_api_key",
  detectPattern: /(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
    flags: "g",
  },
  replacement: "sk-[REDACTED]",
});

const GITHUB_APP_INSTALLATION_TOKEN_RULE = freezeRule({
  id: "github_app_token",
  category: "github_token",
  detectPattern:
    /(?<![A-Za-z0-9])ghs_\d+_[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9._-])/,
  redactPattern: {
    source:
      "(?<![A-Za-z0-9])ghs_\\d+_[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9._-])",
    flags: "g",
  },
  replacement: "ghs_[REDACTED]",
});

const GITHUB_TOKEN_RULE = freezeRule({
  id: "github_token",
  category: "github_token",
  detectPattern: /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])((?:ghp|gho|ghu|ghs|ghr))_[A-Za-z0-9]{20,}(?![A-Za-z0-9])",
    flags: "g",
  },
  replacement: "$1_[REDACTED]",
});

const GITHUB_PAT_RULE = freezeRule({
  id: "github_pat",
  category: "github_pat",
  detectPattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])",
    flags: "g",
  },
  replacement: "github_pat_[REDACTED]",
});

const AWS_ACCESS_KEY_RULE = freezeRule({
  id: "aws_access_key",
  category: "aws_access_key",
  detectPattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
  redactPattern: {
    source: "(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])",
    flags: "g",
  },
  replacement: "AKIA[REDACTED]",
});

const PRIVATE_KEY_RULE = freezeRule({
  id: "private_key",
  category: "private_key",
  detectPattern: new RegExp(PEM_HEADER),
  redactPattern: {
    source: `${PEM_HEADER}(?:${PEM_COMPLETE_BODY}|${PEM_TRUNCATED_BODY})`,
    flags: "g",
  },
  replacement: "[REDACTED_PRIVATE_KEY]",
});

const BEARER_TOKEN_RULE = freezeRule({
  id: "bearer_token",
  category: "bearer_token",
  detectPattern:
    /(?<![A-Za-z0-9])Bearer\s+(?:[A-Za-z0-9._~+/=-]{20,}(?::[A-Za-z0-9._~+/=-]+)*|[A-Za-z0-9._~+/=-]{4,}:[A-Za-z0-9._~+/=-]{4,}(?::[A-Za-z0-9._~+/=-]+)*)(?![A-Za-z0-9._~+/=-])/i,
  redactPattern: {
    source: "(?<![A-Za-z0-9])Bearer\\s+[A-Za-z0-9._~+/=-]+(?::[A-Za-z0-9._~+/=-]+)*",
    flags: "gi",
  },
  replacement: "Bearer [REDACTED]",
});

// Detection order puts bearer_token last so specific formats (e.g. "Bearer fg_...")
// report their concrete category instead of generic "bearer_token".
export const SECRET_DETECT_RULES: readonly SecretPatternRule[] = Object.freeze([
  FLAREGRAPH_API_KEY_RULE,
  LEGACY_GRAPHITI_API_KEY_RULE,
  CONFIRM_TOKEN_RULE,
  LEGACY_CONFIRM_TOKEN_RULE,
  GOOGLE_API_KEY_RULE,
  OPENAI_API_KEY_RULE,
  GITHUB_APP_INSTALLATION_TOKEN_RULE,
  GITHUB_TOKEN_RULE,
  GITHUB_PAT_RULE,
  AWS_ACCESS_KEY_RULE,
  PRIVATE_KEY_RULE,
  BEARER_TOKEN_RULE,
]);

// Redaction order puts bearer_token first so "Bearer fg_..." redacts the entire
// credential segment to "Bearer [REDACTED]".
export const SECRET_REDACT_RULES: readonly SecretPatternRule[] = Object.freeze([
  BEARER_TOKEN_RULE,
  FLAREGRAPH_API_KEY_RULE,
  LEGACY_GRAPHITI_API_KEY_RULE,
  CONFIRM_TOKEN_RULE,
  LEGACY_CONFIRM_TOKEN_RULE,
  GOOGLE_API_KEY_RULE,
  OPENAI_API_KEY_RULE,
  GITHUB_APP_INSTALLATION_TOKEN_RULE,
  GITHUB_TOKEN_RULE,
  GITHUB_PAT_RULE,
  AWS_ACCESS_KEY_RULE,
  PRIVATE_KEY_RULE,
]);

export function createRedactRegExp(rule: SecretPatternRule): RegExp {
  return new RegExp(rule.redactPattern.source, rule.redactPattern.flags);
}
