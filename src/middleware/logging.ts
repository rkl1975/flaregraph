import { createMiddleware } from "hono/factory";
import { createLogger, type StructuredLogger } from "../observability/logger";
import type { HonoAppEnv } from "./auth";

const REQUEST_ID_SAFE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function resolveRequestId(incoming: string | undefined): string {
  if (incoming && REQUEST_ID_SAFE_PATTERN.test(incoming.trim())) {
    return incoming.trim();
  }
  return crypto.randomUUID();
}

export function requestLoggingMiddleware(customLogger?: StructuredLogger) {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    const requestId = resolveRequestId(c.req.header("X-Request-Id"));
    c.set("requestId", requestId);
    const startedAt = Date.now();

    try {
      await next();
    } finally {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const status = c.res?.status ?? 500;
      const auth = c.get("auth");
      const logger = customLogger ?? createLogger({ component: "http-access" });

      if (c.res) {
        try {
          c.res.headers.set("X-Request-Id", requestId);
        } catch {
          const headers = new Headers(c.res.headers);
          headers.set("X-Request-Id", requestId);
          c.res = new Response(c.res.body, {
            status: c.res.status,
            statusText: c.res.statusText,
            headers,
          });
        }
      }

      const fields: Record<string, unknown> = {
        request_id: requestId,
        method: c.req.method,
        path: c.req.path,
        status,
        duration_ms: durationMs,
        ...(auth ? { tenant_id: auth.tenantId, key_id: auth.keyId } : {}),
      };

      if (status >= 500) {
        logger.error("http_request_completed", fields);
      } else if (status >= 400) {
        logger.warn("http_request_completed", fields);
      } else {
        logger.info("http_request_completed", fields);
      }
    }
  });
}
