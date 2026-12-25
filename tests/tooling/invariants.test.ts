import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TestAppEnv } from "../helpers/env.js";

describe("migrations/*: runtime D1 migration invariants", () => {
  it("loads D1 migrations cleanly without datetime('now'), INSERT OR REPLACE, or WITHOUT ROWID", () => {
    const appEnv = env as unknown as TestAppEnv;
    const migrations = appEnv.TEST_MIGRATIONS ?? [];
    expect(migrations.length).toBeGreaterThanOrEqual(4);

    for (const migration of migrations) {
      const sql = migration.queries.join("\n");
      expect(sql).not.toMatch(/\bdatetime\s*\(\s*['"]now['"]\s*\)/i);
      expect(sql).not.toMatch(/\bINSERT\s+OR\s+REPLACE\b/i);
      expect(sql).not.toMatch(/\bWITHOUT\s+ROWID\b/i);
    }
  });
});
