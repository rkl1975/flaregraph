import { createRedactRegExp, redactPemBlocks, SECRET_REDACT_RULES } from "../lib/secret-patterns";

// Query-string and fragment parameters (`?k=v`, `&k=v`, `#k=v`); names are filtered by isSensitiveUrlParam.
const URL_PARAM_PATTERN = /([?&#])([A-Za-z][A-Za-z0-9_.-]{0,63})=([^&\s"'#]+)/g;
// Userinfo in any-scheme (`postgres://u:p@h`, `redis://:p@h`) and protocol-relative (`//u:p@h`) URLs.
// Greedy up to the last `@` before the path/query/fragment so unencoded `@` in passwords is covered.
const URL_USERINFO_PATTERN = /(\/\/)[^/?#\s"'<>[\]{}]*@/g;
const BARE_BASIC_AUTH_PATTERN =
  /(^|[\s,;({"'[])Basic[ \t]+(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{8,}(?![A-Za-z0-9+/=])/g;

// Regex fragments (case-insensitive); `[_-]?` accepts snake_case, kebab-case, and camelCase spellings.
const NAMED_SECRET_NAMES = [
  "(?:proxy[_-]?)?authorization",
  "cf[_-]?access[_-]?client[_-]?secret",
  "cf[_-]?access[_-]?jwt[_-]?assertion",
  "(?:set[_-]?)?cookie",
  "x[_-]?(?:goog[_-]?)?api[_-]?key",
  "x[_-]?auth[_-]?token",
  "(?:x[_-]?)?confirm[_-]?token(?:[_-]?secret)?",
  "access[_-]?token",
  "refresh[_-]?token",
  "client[_-]?secret",
  "private[_-]?key",
  "secret[_-]?key",
  "aws[_-]?secret[_-]?access[_-]?key",
  "api[_-]?key(?:[_-]?pepper)?",
  "tokens?",
  "secret",
  "credentials?",
  "auth",
  "pepper",
  "password",
  "passwd",
  "pwd",
  "key[_-]?hash",
].join("|");

const NORMALIZED_SECRET_EXACT = new Set([
  "authorization",
  "proxyauthorization",
  "cfaccessclientsecret",
  "cfaccessjwtassertion",
  "setcookie",
  "cookie",
  "xapikey",
  "xauthtoken",
  "xconfirmtoken",
  "xgoogapikey",
  "confirmtokensecret",
  "confirmtoken",
  "accesstoken",
  "refreshtoken",
  "clientsecret",
  "privatekey",
  "tokens",
  "token",
  "secret",
  "awssecretaccesskey",
  "secretkey",
  "apikeypepper",
  "apikey",
  "pepper",
  "password",
  "passwd",
  "pwd",
  "auth",
  "credential",
  "credentials",
  "keyhash",
]);

const NON_SECRET_NORMALIZED_KEYS = new Set([
  "maxtokens",
  "totaltokens",
  "prompttokens",
  "completiontokens",
  "inputtokens",
  "outputtokens",
  "tokenlimit",
  "tokencount",
  "tokenizer",
  "maxoutputtokens",
]);

const SENSITIVE_KEY_SUFFIXES = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "secretkey",
  "apikey",
  "privatekey",
  "token",
  "pepper",
  "credential",
  "credentials",
];

// Matches delimited and camelCase-prefixed identifiers such as DB_PASSWORD, CLOUDFLARE_API_TOKEN, dbPassword, oauthClientSecret.
const KEY_PATTERN = `(?:[A-Za-z][A-Za-z0-9_-]{0,48})?(?:${NAMED_SECRET_NAMES})`;

const QUOTED_SECRET_PAIR_PATTERN = new RegExp(
  `(["'])(${KEY_PATTERN})\\1(\\s*:\\s*)("(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|"(?:\\\\.|[^"\\\\\\r\\n])*$|'(?:\\\\.|[^'\\\\\\r\\n])*$)`,
  "gi",
);

const UNQUOTED_KEY_QUOTED_VALUE_PATTERN = new RegExp(
  `(^|[\\s,&?;({"'\\[])(${KEY_PATTERN})(\\s*[=:]\\s*)("(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|"(?:\\\\.|[^"\\\\\\r\\n])*$|'(?:\\\\.|[^'\\\\\\r\\n])*$)`,
  "gi",
);

const BALANCED_CONTAINER_KEY_PATTERN = new RegExp(
  `(["']?)(${KEY_PATTERN})\\1(\\s*[=:]\\s*)([\\[{])`,
  "gi",
);

const AUTHORIZATION_HEADER_PATTERN =
  /(^|[\s,&?;({"'[])(authorization|proxy-authorization)([ \t]*[=:][ \t]*)[^\r\n;&}]+/gi;

// Unquoted value: space-separated words up to a delimiter, line end, or the next `name=`/`name:` pair.
const UNQUOTED_VALUE = `[^\\s"',;\\r\\n&\\]}]+(?:[ \\t]+(?![A-Za-z0-9_.-]+[ \\t]*[=:])[^\\s"',;\\r\\n&\\]}]+)*`;

const HEADER_OR_PARAM_SECRET_PATTERN = new RegExp(
  `(^|[\\s,&?;({"'\\[])(${KEY_PATTERN})([ \\t]*[=:][ \\t]*)(?:\\[REDACTED\\]|Bearer\\s+(?:\\[REDACTED\\]|[A-Za-z0-9._~+/=:-]+)|Basic\\s+(?:\\[REDACTED\\]|[A-Za-z0-9+/=]+)|${UNQUOTED_VALUE}(?:;\\s*[^=\\s"',;\\r\\n\\]}]+=[^\\s"',;\\r\\n;\\]}]+)*)`,
  "gi",
);

const ESCAPED_QUOTE_KEY_PATTERN = new RegExp(
  String.raw`(\\+)"(${KEY_PATTERN})(\\+)"\s*:\s*(?:(\\+)"|([\[{])|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))`,
  "gi",
);

function isSensitiveObjectKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  if (NON_SECRET_NORMALIZED_KEYS.has(normalized)) {
    return false;
  }
  if (NORMALIZED_SECRET_EXACT.has(normalized)) {
    return true;
  }
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isSensitiveUrlParam(name: string): boolean {
  return name.toLowerCase() === "key" || isSensitiveObjectKey(name);
}

/**
 * Scans a balanced JSON/JS array or object starting at `start` (`[` or `{`) in
 * linear time, respecting quoted strings and optional outer backslash-escaped
 * quotes. Returns the exclusive end index after the matching closer, or the
 * safe truncation point if unterminated.
 */
function scanBalancedContainerEnd(input: string, start: number, outerSlashes = 0): number {
  const stack: string[] = [input[start] === "[" ? "]" : "}"];
  let idx = start + 1;
  let inQuote: string | null = null;
  let inEscapedQuoteSlashes = 0;

  while (idx < input.length && stack.length > 0) {
    const ch = input[idx];
    if (outerSlashes === 0) {
      if (inQuote !== null) {
        if (ch === "\\") {
          idx += 2;
          continue;
        }
        if (ch === inQuote) {
          inQuote = null;
        }
        idx += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        idx += 1;
        continue;
      }
    } else if (ch === '"') {
      let slashes = 0;
      let k = idx - 1;
      while (k >= start && input[k] === "\\") {
        slashes += 1;
        k -= 1;
      }
      if (slashes === outerSlashes - 1 && inEscapedQuoteSlashes === 0) {
        // Outer string quote ended (truncated nested JSON); stop before outer quote.
        return idx - slashes;
      }
      if (inEscapedQuoteSlashes > 0) {
        if (slashes < inEscapedQuoteSlashes) {
          return idx - slashes;
        }
        if ((slashes - inEscapedQuoteSlashes) % (2 * (inEscapedQuoteSlashes + 1)) === 0) {
          inEscapedQuoteSlashes = 0;
        }
      } else if (slashes >= outerSlashes) {
        inEscapedQuoteSlashes = slashes;
      }
      idx += 1;
      continue;
    }

    if (inQuote === null && inEscapedQuoteSlashes === 0) {
      if (ch === "[") {
        stack.push("]");
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "]" || ch === "}") {
        if (stack[stack.length - 1] === ch) {
          stack.pop();
        } else {
          return idx;
        }
      }
    }
    idx += 1;
  }

  return idx;
}

/**
 * Redacts balanced unescaped `[...]` and `{...}` values under sensitive keys
 * (handling nested objects and arrays containing `]` or `}` inside strings).
 */
function redactBalancedSensitiveValues(input: string): string {
  if (!input.includes("[") && !input.includes("{")) {
    return input;
  }
  BALANCED_CONTAINER_KEY_PATTERN.lastIndex = 0;
  let result = "";
  let cursor = 0;

  while (cursor < input.length) {
    BALANCED_CONTAINER_KEY_PATTERN.lastIndex = cursor;
    const match = BALANCED_CONTAINER_KEY_PATTERN.exec(input);
    if (!match) {
      result += input.slice(cursor);
      break;
    }
    const keyQuote = match[1] ?? "";
    const keyName = match[2] ?? "";
    const sep = match[3] ?? ":";
    const openIdx = match.index + match[0].length - 1;
    if (!isSensitiveObjectKey(keyName)) {
      result += input.slice(cursor, openIdx + 1);
      cursor = openIdx + 1;
      continue;
    }
    const prevCh = match.index > 0 ? input[match.index - 1] : "";
    if (keyQuote === "" && prevCh && /[A-Za-z0-9_-]/.test(prevCh)) {
      result += input.slice(cursor, openIdx + 1);
      cursor = openIdx + 1;
      continue;
    }
    const endIdx = scanBalancedContainerEnd(input, openIdx, 0);
    result += input.slice(cursor, match.index);
    const replacement = keyQuote
      ? `${keyQuote}${keyName}${keyQuote}${sep}"[REDACTED]"`
      : `${keyName}${sep}[REDACTED]`;
    result += replacement;
    cursor = endIdx;
  }

  return result;
}

/**
 * Redacts JSON-escaped secret string, array, object, and numeric pairs at
 * arbitrary backslash nesting depth (1x, 2x, 3x+ stringified JSON) in linear time.
 */
function redactNestedJsonEscapedPairs(input: string): string {
  if (!input.includes('\\"')) {
    return input;
  }
  ESCAPED_QUOTE_KEY_PATTERN.lastIndex = 0;
  let result = "";
  let cursor = 0;

  while (cursor < input.length) {
    ESCAPED_QUOTE_KEY_PATTERN.lastIndex = cursor;
    const match = ESCAPED_QUOTE_KEY_PATTERN.exec(input);
    if (!match) {
      result += input.slice(cursor);
      break;
    }
    const keyQuoteSlashes = match[1] ?? "\\";
    const keyName = match[2] ?? "";
    const valQuoteSlashes = match[4];
    const containerStart = match[5];
    const numericVal = match[6];
    const matchEnd = match.index + match[0].length;
    if (!isSensitiveObjectKey(keyName)) {
      result += input.slice(cursor, matchEnd);
      cursor = matchEnd;
      continue;
    }

    if (containerStart) {
      const openIdx = matchEnd - 1;
      const endIdx = scanBalancedContainerEnd(input, openIdx, keyQuoteSlashes.length);
      result += input.slice(cursor, openIdx);
      result += `${keyQuoteSlashes}"[REDACTED]${keyQuoteSlashes}"`;
      cursor = endIdx;
      continue;
    }

    if (numericVal !== undefined) {
      const valStart = matchEnd - numericVal.length;
      result += input.slice(cursor, valStart);
      result += `${keyQuoteSlashes}"[REDACTED]${keyQuoteSlashes}"`;
      cursor = matchEnd;
      continue;
    }

    const activeValSlashes = valQuoteSlashes ?? "\\";
    const closingQuote = `${activeValSlashes}"`;
    const slashesLen = activeValSlashes.length;
    result += input.slice(cursor, matchEnd);
    let pos = matchEnd;
    let handled = false;
    while (pos < input.length) {
      const quoteIdx = input.indexOf('"', pos);
      if (quoteIdx === -1) {
        result += "[REDACTED]";
        cursor = input.length;
        handled = true;
        break;
      }
      let totalSlashes = 0;
      let k = quoteIdx - 1;
      while (k >= matchEnd && input[k] === "\\") {
        totalSlashes += 1;
        k -= 1;
      }
      if (totalSlashes < slashesLen) {
        // Outer string ended early (truncated inner JSON): preserve the outer quote.
        result += "[REDACTED]";
        cursor = quoteIdx - totalSlashes;
        handled = true;
        break;
      }
      if ((totalSlashes - slashesLen) % (2 * (slashesLen + 1)) === 0) {
        result += `[REDACTED]${closingQuote}`;
        cursor = quoteIdx + 1;
        handled = true;
        break;
      }
      pos = quoteIdx + 1;
    }
    if (!handled) {
      result += "[REDACTED]";
      cursor = input.length;
    }
  }

  return result;
}

/**
 * Redacts unquoted `name=value` / `name: value` pairs whose name is sensitive.
 * A non-sensitive match (e.g. `max_tokens: token=x`) resumes scanning right
 * after its name so a secret pair swallowed as its value is still redacted.
 */
const ALREADY_REDACTED_VALUE = /^(?:(?:Bearer|Basic)\s+)?\[REDACTED\]$/i;

function redactHeaderOrParamPairs(input: string): string {
  HEADER_OR_PARAM_SECRET_PATTERN.lastIndex = 0;
  let result = "";
  let cursor = 0;
  for (
    let match = HEADER_OR_PARAM_SECRET_PATTERN.exec(input);
    match !== null;
    match = HEADER_OR_PARAM_SECRET_PATTERN.exec(input)
  ) {
    const prefix = match[1] ?? "";
    const name = match[2] ?? "";
    const sep = match[3] ?? "";
    const nameEnd = match.index + prefix.length + name.length;
    if (!isSensitiveObjectKey(name)) {
      HEADER_OR_PARAM_SECRET_PATTERN.lastIndex = nameEnd;
      continue;
    }
    const value = match[0].slice(prefix.length + name.length + sep.length);
    if (ALREADY_REDACTED_VALUE.test(value)) {
      continue;
    }
    result += `${input.slice(cursor, nameEnd)}${sep}[REDACTED]`;
    cursor = match.index + match[0].length;
    HEADER_OR_PARAM_SECRET_PATTERN.lastIndex = cursor;
  }
  return result + input.slice(cursor);
}

export function redactText(input: string): string {
  let redacted = redactPemBlocks(input);
  for (const rule of SECRET_REDACT_RULES) {
    redacted = redacted.replace(createRedactRegExp(rule), rule.replacement);
  }
  redacted = redactNestedJsonEscapedPairs(redacted);
  redacted = redactBalancedSensitiveValues(redacted);
  redacted = redacted
    .replace(
      QUOTED_SECRET_PAIR_PATTERN,
      (_match, keyQuote: string, name: string, sep: string, val: string) => {
        if (!isSensitiveObjectKey(name)) {
          return _match;
        }
        if (val.startsWith('"') || val.startsWith("'")) {
          const quote = val[0] ?? '"';
          const closed = val.length >= 2 && val.endsWith(quote);
          return closed
            ? `${keyQuote}${name}${keyQuote}${sep}${quote}[REDACTED]${quote}`
            : `${keyQuote}${name}${keyQuote}${sep}${quote}[REDACTED]`;
        }
        return `${keyQuote}${name}${keyQuote}${sep}"[REDACTED]"`;
      },
    )
    .replace(
      UNQUOTED_KEY_QUOTED_VALUE_PATTERN,
      (_match, prefix: string, name: string, sep: string, val: string) => {
        if (!isSensitiveObjectKey(name)) {
          return _match;
        }
        if (val.startsWith('"') || val.startsWith("'")) {
          const quote = val[0] ?? '"';
          const closed = val.length >= 2 && val.endsWith(quote);
          return closed
            ? `${prefix}${name}${sep}${quote}[REDACTED]${quote}`
            : `${prefix}${name}${sep}${quote}[REDACTED]`;
        }
        return `${prefix}${name}${sep}[REDACTED]`;
      },
    )
    .replace(AUTHORIZATION_HEADER_PATTERN, (match, prefix: string, name: string, sep: string) => {
      const rest = match.slice(prefix.length + name.length + sep.length);
      if (rest.trim().length === 0) {
        return match;
      }
      // Preserve trailing quote/bracket if the authorization header sat inside JSON text.
      const trimmedEnd = rest.replace(/["'\]]+$/, "");
      const suffix = rest.slice(trimmedEnd.length);
      return `${prefix}${name}${sep}[REDACTED]${suffix}`;
    })
    .replace(BARE_BASIC_AUTH_PATTERN, "$1Basic [REDACTED]");
  return redactHeaderOrParamPairs(redacted)
    .replace(URL_USERINFO_PATTERN, "$1[REDACTED]@")
    .replace(URL_PARAM_PATTERN, (match, sep: string, name: string) =>
      isSensitiveUrlParam(name) ? `${sep}${name}=[REDACTED]` : match,
    );
}

function redactValueInternal(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueInternal(item, seen));
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = Object.create(null);
    out.name = value.name;
    out.message = redactText(value.message);
    if (typeof value.stack === "string") {
      out.stack = redactText(value.stack);
    }
    for (const [key, propVal] of Object.entries(value)) {
      const safeKey = redactText(key);
      if (isSensitiveObjectKey(key)) {
        out[safeKey] = "[REDACTED]";
      } else {
        out[safeKey] = redactValueInternal(propVal, seen);
      }
    }
    return out;
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const [key, propVal] of Object.entries(value)) {
    const safeKey = redactText(key);
    if (isSensitiveObjectKey(key)) {
      out[safeKey] = "[REDACTED]";
    } else {
      out[safeKey] = redactValueInternal(propVal, seen);
    }
  }
  return out;
}

export function redactObject<T>(value: T): T;
export function redactObject(value: unknown): unknown;
export function redactObject(value: unknown): unknown {
  return redactValueInternal(value, new WeakSet<object>());
}
