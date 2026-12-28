export type SecretPatternCategory =
  | "flaregraph_api_key"
  | "legacy_graphiti_api_key"
  | "confirm_token"
  | "google_api_key"
  | "openai_api_key"
  | "github_token"
  | "github_pat"
  | "aws_access_key"
  | "aws_secret_access_key"
  | "slack_token"
  | "stripe_live_key"
  | "gitlab_pat"
  | "npm_token"
  | "huggingface_token"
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
const PEM_HEADER_RE = new RegExp(PEM_HEADER, "g");
const PEM_FOOTER_RE = new RegExp(PEM_FOOTER);
// RFC 1421 / RFC 4880 armor headers (`Proc-Type:`, `Comment: <a@b> #1`, ...). The value may
// contain any characters, so the whole line is consumed as part of the redacted block.
const PEM_ARMOR_LINE_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}:(?:[ \t].*)?$/;
const PEM_BODY_LINE_RE = /^[A-Za-z0-9+/=_-]+$/;

// Allow JSON-escaped whitespace sequences (\n, \t, \r, \b, \f, \uXXXX) directly
// before non-PEM tokens so normalized JSON episodes and logs cannot bypass scanning.
const LEAD = "(?:(?<![A-Za-z0-9])|(?<=\\\\[bfnrt])|(?<=\\\\u[0-9a-fA-F]{4}))";

function freezeRule(rule: SecretPatternRule): SecretPatternRule {
  return Object.freeze({
    ...rule,
    redactPattern: Object.freeze({ ...rule.redactPattern }),
  });
}

function makeSimpleRule(
  id: string,
  category: SecretPatternCategory,
  patternBody: string,
  replacement: string,
  flags = "g",
): SecretPatternRule {
  const full = `${LEAD}${patternBody}`;
  const detectFlags = flags.replace(/g/g, "");
  return freezeRule({
    id,
    category,
    detectPattern: new RegExp(full, detectFlags),
    redactPattern: { source: full, flags },
    replacement,
  });
}

const FLAREGRAPH_API_KEY_RULE = makeSimpleRule(
  "flaregraph_api_key",
  "flaregraph_api_key",
  "fg_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
  "fg_[REDACTED]",
);

const LEGACY_GRAPHITI_API_KEY_RULE = makeSimpleRule(
  "legacy_graphiti_api_key",
  "legacy_graphiti_api_key",
  "gcf_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
  "gcf_[REDACTED]",
);

const CONFIRM_TOKEN_RULE = makeSimpleRule(
  "confirm_token",
  "confirm_token",
  "fgct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])",
  "fgct_[REDACTED]",
);

const LEGACY_CONFIRM_TOKEN_RULE = makeSimpleRule(
  "legacy_confirm_token",
  "confirm_token",
  "gcfct_[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])",
  "gcfct_[REDACTED]",
);

const GOOGLE_API_KEY_RULE = makeSimpleRule(
  "google_api_key",
  "google_api_key",
  "AIza[0-9A-Za-z_-]{33,}(?![A-Za-z0-9_-])",
  "AIza[REDACTED]",
);

const OPENAI_API_KEY_RULE = makeSimpleRule(
  "openai_api_key",
  "openai_api_key",
  "sk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])",
  "sk-[REDACTED]",
);

const GITHUB_APP_INSTALLATION_TOKEN_RULE = makeSimpleRule(
  "github_app_token",
  "github_token",
  "ghs_\\d{1,20}_[A-Za-z0-9_-]{4,512}\\.[A-Za-z0-9_-]{4,2048}\\.[A-Za-z0-9_-]{4,1024}(?![A-Za-z0-9._-])",
  "ghs_[REDACTED]",
);

const GITHUB_TOKEN_RULE = freezeRule({
  id: "github_token",
  category: "github_token",
  detectPattern: new RegExp(`${LEAD}(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])`),
  redactPattern: {
    source: `${LEAD}((?:ghp|gho|ghu|ghs|ghr))_[A-Za-z0-9]{20,}(?![A-Za-z0-9])`,
    flags: "g",
  },
  replacement: "$1_[REDACTED]",
});

const GITHUB_PAT_RULE = makeSimpleRule(
  "github_pat",
  "github_pat",
  "github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])",
  "github_pat_[REDACTED]",
);

const AWS_ACCESS_KEY_RULE = makeSimpleRule(
  "aws_access_key",
  "aws_access_key",
  "AKIA[0-9A-Z]{16}(?![A-Za-z0-9])",
  "AKIA[REDACTED]",
);

const AWS_TEMP_ACCESS_KEY_RULE = makeSimpleRule(
  "aws_temp_access_key",
  "aws_access_key",
  "ASIA[0-9A-Z]{16}(?![A-Za-z0-9])",
  "ASIA[REDACTED]",
);

// Accepts aws_secret_access_key, aws-secret-access-key, awsSecretAccessKey (any case),
// optionally quoted or JSON-escaped-quoted, matching the redact.ts key-name spelling.
const AWS_SECRET_KEY_NAME = `aws[_-]?secret[_-]?access[_-]?key(?:\\\\*["'])?\\s*[=:]\\s*(?:\\\\*["'])?`;

const AWS_SECRET_ACCESS_KEY_RULE = freezeRule({
  id: "aws_secret_access_key",
  category: "aws_secret_access_key",
  detectPattern: new RegExp(
    `${LEAD}${AWS_SECRET_KEY_NAME}[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])`,
    "i",
  ),
  redactPattern: {
    source: `${LEAD}(${AWS_SECRET_KEY_NAME})[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])`,
    flags: "gi",
  },
  replacement: "$1[REDACTED]",
});

const SLACK_TOKEN_RULE = makeSimpleRule(
  "slack_token",
  "slack_token",
  "xox[abprs]-[A-Za-z0-9-]{10,256}(?![A-Za-z0-9-])",
  "xox-[REDACTED]",
);

const STRIPE_LIVE_KEY_RULE = freezeRule({
  id: "stripe_live_key",
  category: "stripe_live_key",
  detectPattern: new RegExp(`${LEAD}(?:sk|rk)_live_[A-Za-z0-9]{16,256}(?![A-Za-z0-9])`),
  redactPattern: {
    source: `${LEAD}((?:sk|rk)_live_)[A-Za-z0-9]{16,256}(?![A-Za-z0-9])`,
    flags: "g",
  },
  replacement: "$1[REDACTED]",
});

const GITLAB_PAT_RULE = makeSimpleRule(
  "gitlab_pat",
  "gitlab_pat",
  "glpat-[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])",
  "glpat-[REDACTED]",
);

const NPM_TOKEN_RULE = makeSimpleRule(
  "npm_token",
  "npm_token",
  "npm_[A-Za-z0-9]{36,256}(?![A-Za-z0-9])",
  "npm_[REDACTED]",
);

const HUGGINGFACE_TOKEN_RULE = makeSimpleRule(
  "huggingface_token",
  "huggingface_token",
  "hf_[A-Za-z0-9]{20,256}(?![A-Za-z0-9])",
  "hf_[REDACTED]",
);

const PRIVATE_KEY_RULE = freezeRule({
  id: "private_key",
  category: "private_key",
  detectPattern: new RegExp(PEM_HEADER),
  redactPattern: {
    source: `${PEM_HEADER}`,
    flags: "g",
  },
  replacement: "[REDACTED_PRIVATE_KEY]",
});

const BEARER_TOKEN_RULE = freezeRule({
  id: "bearer_token",
  category: "bearer_token",
  detectPattern: new RegExp(
    `${LEAD}Bearer\\s+(?:[A-Za-z0-9._~+/=-]{20,}(?::[A-Za-z0-9._~+/=-]+)*|[A-Za-z0-9._~+/=-]{4,}:[A-Za-z0-9._~+/=-]{4,}(?::[A-Za-z0-9._~+/=-]+)*)(?![A-Za-z0-9._~+/=-])`,
    "i",
  ),
  redactPattern: {
    source: `${LEAD}Bearer\\s+[A-Za-z0-9._~+/=-]+(?::[A-Za-z0-9._~+/=-]+)*`,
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
  AWS_TEMP_ACCESS_KEY_RULE,
  AWS_SECRET_ACCESS_KEY_RULE,
  SLACK_TOKEN_RULE,
  STRIPE_LIVE_KEY_RULE,
  GITLAB_PAT_RULE,
  NPM_TOKEN_RULE,
  HUGGINGFACE_TOKEN_RULE,
  PRIVATE_KEY_RULE,
  BEARER_TOKEN_RULE,
]);

// Redaction order puts bearer_token first so "Bearer fg_..." redacts the entire
// credential segment to "Bearer [REDACTED]". PEM blocks are handled by redactPemBlocks.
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
  AWS_TEMP_ACCESS_KEY_RULE,
  AWS_SECRET_ACCESS_KEY_RULE,
  SLACK_TOKEN_RULE,
  STRIPE_LIVE_KEY_RULE,
  GITLAB_PAT_RULE,
  NPM_TOKEN_RULE,
  HUGGINGFACE_TOKEN_RULE,
]);

export function createRedactRegExp(rule: SecretPatternRule): RegExp {
  return new RegExp(rule.redactPattern.source, rule.redactPattern.flags);
}

function matchSinglePemNewlineDelimLength(input: string, pos: number, limit: number): number {
  if (pos >= limit) {
    return 0;
  }
  const ch = input[pos];
  if (ch === "\r") {
    return pos + 1 < limit && input[pos + 1] === "\n" ? 2 : 1;
  }
  if (ch === "\n") {
    return 1;
  }
  if (ch === "\\") {
    let p = pos;
    while (p < limit && input[p] === "\\") {
      p += 1;
    }
    const slashCount = p - pos;
    if (p < limit && input[p] === "n") {
      return slashCount + 1;
    }
    if (p < limit && input[p] === "r") {
      let afterR = p + 1;
      let q = afterR;
      while (q < limit && input[q] === "\\") {
        q += 1;
      }
      if (q > afterR && q < limit && input[q] === "n") {
        afterR = q + 1;
      }
      return afterR - pos;
    }
  }
  return 0;
}

function matchPemNewlineDelimLength(input: string, pos: number, limit: number): number {
  let cursor = pos;
  while (cursor < limit) {
    const step = matchSinglePemNewlineDelimLength(input, cursor, limit);
    if (step === 0) {
      break;
    }
    cursor += step;
  }
  return cursor - pos;
}

function findNextPemDelimEnd(
  input: string,
  from: number,
  limit = input.length,
): { nextLineStart: number; lineEnd: number } {
  let idx = from;
  while (idx < limit) {
    const step = matchPemNewlineDelimLength(input, idx, limit);
    if (step > 0) {
      return { lineEnd: idx, nextLineStart: idx + step };
    }
    if (input[idx] === "\\") {
      // Skip consecutive backslashes in one O(n) pass so long runs never re-scan quadratically.
      while (idx < limit && input[idx] === "\\") {
        idx += 1;
      }
      continue;
    }
    idx += 1;
  }
  return { lineEnd: limit, nextLineStart: limit };
}

/**
 * Linear-time PEM/PGP private key block redactor.
 * Handles arbitrarily large complete blocks and truncated blocks at any JSON
 * backslash escape depth while preserving prose immediately after a valid footer.
 */
export function redactPemBlocks(input: string): string {
  if (!input.includes("PRIVATE KEY")) {
    return input;
  }

  PEM_HEADER_RE.lastIndex = 0;
  let result = "";
  let cursor = 0;

  while (cursor < input.length) {
    PEM_HEADER_RE.lastIndex = cursor;
    const headerMatch = PEM_HEADER_RE.exec(input);
    if (!headerMatch) {
      result += input.slice(cursor);
      break;
    }

    const headerStart = headerMatch.index;
    const headerEnd = headerStart + headerMatch[0].length;
    result += input.slice(cursor, headerStart);

    // Search forward for either a closing footer or another BEGIN header.
    const nextBeginIdx = input.indexOf("-----BEGIN ", headerEnd);
    const searchSliceEnd = nextBeginIdx === -1 ? input.length : nextBeginIdx;
    const searchSlice = input.slice(headerEnd, searchSliceEnd);
    const footerMatch = PEM_FOOTER_RE.exec(searchSlice);
    if (footerMatch) {
      result += "[REDACTED_PRIVATE_KEY]";
      cursor = headerEnd + footerMatch.index + footerMatch[0].length;
      continue;
    }

    // Truncated block: consume an inline body on the header line, then armor headers and
    // base64/key-like lines across raw or arbitrarily escaped newline delimiters until
    // prose or the next BEGIN marker.
    let pos = headerEnd;
    let inBody = false;
    let isHeaderLine = true;
    while (pos < searchSliceEnd) {
      let lineStart = pos;
      if (!isHeaderLine) {
        const delimLen = matchPemNewlineDelimLength(input, pos, searchSliceEnd);
        if (delimLen === 0) {
          break;
        }
        lineStart = pos + delimLen;
        if (lineStart >= searchSliceEnd) {
          pos = lineStart;
          break;
        }
      }
      const { lineEnd } = findNextPemDelimEnd(input, lineStart, searchSliceEnd);
      const boundedEnd = Math.min(lineEnd, searchSliceEnd);
      const rawLine = input.slice(lineStart, boundedEnd);
      const trimmedLine = rawLine.trim();
      const onHeaderLine = isHeaderLine;
      isHeaderLine = false;

      if (trimmedLine.length === 0) {
        pos = boundedEnd;
        continue;
      }
      if (!inBody && !onHeaderLine && PEM_ARMOR_LINE_RE.test(trimmedLine)) {
        pos = boundedEnd;
        continue;
      }
      if (PEM_BODY_LINE_RE.test(trimmedLine)) {
        inBody = true;
        pos = boundedEnd;
        continue;
      }
      // Partial key line followed by prose, quotes, or JSON punctuation. On the header line,
      // space-separated inline body chunks (newlines flattened to spaces) are consumed too.
      const keyPrefix = onHeaderLine
        ? /^[ \t]*[A-Za-z0-9+/=_-]+(?:[ \t]+[A-Za-z0-9+/=_-]+)*(?=\\*["']|[\s"'}\],;]|$)/.exec(
            rawLine,
          )
        : /^[A-Za-z0-9+/=_-]+(?=\\*["']|[\s"'}\],;]|$)/.exec(rawLine);
      if (keyPrefix && (inBody || onHeaderLine || rawLine === trimmedLine)) {
        pos = lineStart + keyPrefix[0].length;
      }
      break;
    }

    result += "[REDACTED_PRIVATE_KEY]";
    cursor = pos;
  }

  return result;
}
