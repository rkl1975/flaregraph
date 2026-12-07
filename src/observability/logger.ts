const FG_KEY_PATTERN = /\bfg_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}\b/g;
const LEGACY_GCF_KEY_PATTERN = /\bgcf_[0-9a-fA-F]{16}_[A-Za-z0-9_-]{20,}\b/g;
const CONFIRM_TOKEN_PATTERN = /\bfgct_[A-Za-z0-9_-]{10,}\b/g;
const LEGACY_CONFIRM_TOKEN_PATTERN = /\bgcfct_[A-Za-z0-9_-]{10,}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_KEY_PATTERN = /([?&]key=)[^&\s"'#]+/gi;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const OPENAI_API_KEY_PATTERN = /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g;

const NAMED_SECRET_NAMES = [
  "authorization",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
  "confirm_token",
  "api_key_pepper",
  "bootstrap_admin_token",
  "typesafe_api_key",
].join("|");

const QUOTED_SECRET_PAIR_PATTERN = new RegExp(
  `(["'])(${NAMED_SECRET_NAMES})\\1(\\s*:\\s*)(["'])([^"'\\r\\n]*)\\4`,
  "gi",
);

const HEADER_OR_PARAM_SECRET_PATTERN = new RegExp(
  `(^|[\\s,&?;(])(${NAMED_SECRET_NAMES})(\\s*[=:]\\s*)(?:Bearer\\s+(?:\\[REDACTED\\]|[A-Za-z0-9._~+/=-]+)|Basic\\s+(?:\\[REDACTED\\]|[A-Za-z0-9+/=]+)|[^\\s"',;\\r\\n&]+(?:;\\s*[^=\\s"',;\\r\\n]+=[^\\s"',;\\r\\n;]+)*)`,
  "gi",
);

const SENSITIVE_OBJECT_KEY_PATTERN =
  /^(authorization|cf-access-client-secret|cf-access-jwt-assertion|cookie|x-api-key|x-goog-api-key|confirm_token|token|secret|api_key|api_key_pepper|bootstrap_admin_token|typesafe_api_key|pepper|password|key_hash)$/i;

export type LogLevel = "info" | "warn" | "error";

export interface StructuredLogger {
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}

export function redactText(input: string): string {
  return input
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(FG_KEY_PATTERN, "fg_[REDACTED]")
    .replace(LEGACY_GCF_KEY_PATTERN, "gcf_[REDACTED]")
    .replace(CONFIRM_TOKEN_PATTERN, "fgct_[REDACTED]")
    .replace(LEGACY_CONFIRM_TOKEN_PATTERN, "gcfct_[REDACTED]")
    .replace(QUOTED_SECRET_PAIR_PATTERN, "$1$2$1$3$4[REDACTED]$4")
    .replace(HEADER_OR_PARAM_SECRET_PATTERN, "$1$2$3[REDACTED]")
    .replace(QUERY_KEY_PATTERN, "$1[REDACTED]")
    .replace(GOOGLE_API_KEY_PATTERN, "AIza[REDACTED]")
    .replace(OPENAI_API_KEY_PATTERN, "sk-[REDACTED]");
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
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactText(value.message),
    };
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

  const out: Record<string, unknown> = {};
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

function emitLog(
  level: LogLevel,
  baseContext: Record<string, unknown>,
  message: string,
  fields?: Record<string, unknown>,
): void {
  const redactedContext = redactObject(baseContext);
  const redactedFields = fields ? (redactObject(fields) as Record<string, unknown>) : {};

  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    message: redactText(message),
    ...redactedContext,
    ...redactedFields,
  };

  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function createLogger(context: Record<string, unknown> = {}): StructuredLogger {
  const safeContext = { ...context };
  return {
    info: (message, fields) => emitLog("info", safeContext, message, fields),
    warn: (message, fields) => emitLog("warn", safeContext, message, fields),
    error: (message, fields) => emitLog("error", safeContext, message, fields),
  };
}
