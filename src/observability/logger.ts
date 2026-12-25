import { redactObject, redactText } from "./redact";

export type LogLevel = "info" | "warn" | "error";

export interface StructuredLogger {
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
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
