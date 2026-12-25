import { createMiddleware } from "hono/factory";
import type { HonoAppEnv } from "./auth";

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Cache-Control", "no-store"],
  ["X-Content-Type-Options", "nosniff"],
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
];

export function applySecurityHeaders(response: Response): Response {
  try {
    for (const [key, value] of SECURITY_HEADERS) {
      response.headers.set(key, value);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [key, value] of SECURITY_HEADERS) {
      headers.set(key, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function securityHeadersMiddleware() {
  return createMiddleware<HonoAppEnv>(async (c, next) => {
    try {
      await next();
    } finally {
      if (c.res) {
        c.res = applySecurityHeaders(c.res);
      }
    }
  });
}
