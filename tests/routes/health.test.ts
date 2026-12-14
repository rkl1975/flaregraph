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
});
