import { createRedactRegExp, SECRET_REDACT_RULES } from "../lib/secret-patterns";

const QUERY_KEY_PATTERN = /([?&](?:key|api_key|apikey|access_token|refresh_token)=)[^&\s"'#]+/gi;

const NAMED_SECRET_NAMES = [
  "authorization",
  "proxy-authorization",
  "cf-access-client-secret",
  "cf_access_client_secret",
  "cf-access-jwt-assertion",
  "set-cookie",
  "cookie",
  "x-api-key",
  "x-auth-token",
  "x-confirm-token",
  "x-goog-api-key",
  "confirm_token_secret",
  "confirm_token",
  "confirmToken",
  "access_token",
  "refresh_token",
  "client_secret",
  "token",
  "secret",
  "gemini_api_key",
  "openai_compat_api_key",
  "openai_api_key",
  "api_key_pepper",
  "api_key",
  "apiKey",
  "apikey",
  "bootstrap_admin_token",
  "typesafe_api_key",
  "pepper",
  "password",
  "key_hash",
].join("|");

const JSON_ESCAPED_SECRET_PAIR_PATTERN = new RegExp(
  String.raw`(\\")(${NAMED_SECRET_NAMES})(\\"\s*:\s*\\")((?:\\\\\\\\|\\\\\\"|\\\\[bfnrt/]|\\\\u[0-9a-fA-F]{4}|[^"\\\r\n])*)(\\")`,
  "gi",
);

const QUOTED_SECRET_PAIR_PATTERN = new RegExp(
  `(["'])(${NAMED_SECRET_NAMES})\\1(\\s*:\\s*)("(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`,
  "gi",
);

const UNQUOTED_KEY_QUOTED_VALUE_PATTERN = new RegExp(
  `(^|[\\s,&?;({"'\\[])(${NAMED_SECRET_NAMES})(\\s*[=:]\\s*)("(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`,
  "gi",
);

const AUTHORIZATION_HEADER_PATTERN =
  /(^|[\s,&?;({"'[])(authorization|proxy-authorization)(\s*[=:]\s*)(?:[A-Za-z][A-Za-z0-9._-]{0,31}[ \t]+(?:\[REDACTED\]|[^\s"',;\r\n&\]}]+)|[^\s"',;\r\n&\]}]+)/gi;

const HEADER_OR_PARAM_SECRET_PATTERN = new RegExp(
  `(^|[\\s,&?;({"'\\[])(${NAMED_SECRET_NAMES})(\\s*[=:]\\s*)(?:\\[REDACTED\\]|Bearer\\s+(?:\\[REDACTED\\]|[A-Za-z0-9._~+/=:-]+)|Basic\\s+(?:\\[REDACTED\\]|[A-Za-z0-9+/=]+)|[^\\s"',;\\r\\n&\\]}]+(?:;\\s*[^=\\s"',;\\r\\n\\]}]+=[^\\s"',;\\r\\n;\\]}]+)*)`,
  "gi",
);

const SENSITIVE_OBJECT_KEY_PATTERN = new RegExp(`^(?:${NAMED_SECRET_NAMES})$`, "i");

export function redactText(input: string): string {
  let redacted = input;
  for (const rule of SECRET_REDACT_RULES) {
    redacted = redacted.replace(createRedactRegExp(rule), rule.replacement);
  }
  return redacted
    .replace(JSON_ESCAPED_SECRET_PAIR_PATTERN, "$1$2$3[REDACTED]$5")
    .replace(
      QUOTED_SECRET_PAIR_PATTERN,
      (_match, keyQuote: string, name: string, sep: string, val: string) =>
        `${keyQuote}${name}${keyQuote}${sep}${val[0]}[REDACTED]${val[0]}`,
    )
    .replace(
      UNQUOTED_KEY_QUOTED_VALUE_PATTERN,
      (_match, prefix: string, name: string, sep: string, val: string) =>
        `${prefix}${name}${sep}${val[0]}[REDACTED]${val[0]}`,
    )
    .replace(AUTHORIZATION_HEADER_PATTERN, "$1$2$3[REDACTED]")
    .replace(HEADER_OR_PARAM_SECRET_PATTERN, "$1$2$3[REDACTED]")
    .replace(QUERY_KEY_PATTERN, "$1[REDACTED]");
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
      if (SENSITIVE_OBJECT_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactValueInternal(propVal, seen);
      }
    }
    return out;
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const [key, propVal] of Object.entries(value)) {
    if (SENSITIVE_OBJECT_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactValueInternal(propVal, seen);
    }
  }
  return out;
}

export function redactObject<T>(value: T): T;
export function redactObject(value: unknown): unknown;
export function redactObject(value: unknown): unknown {
  return redactValueInternal(value, new WeakSet<object>());
}
