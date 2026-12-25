import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("src/index: GET /health", () => {
  it("returns 200 ok with no internal metadata", async () => {
    const response = await exports.default.fetch("http://localhost/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.json();
    expect(body).toEqual({ status: "ok" });
  });

  it("sets global security headers including HSTS and X-Frame-Options on /health", async () => {
    const res = await exports.default.fetch("https://brain.example.com/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
