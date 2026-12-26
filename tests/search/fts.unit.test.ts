import { describe, expect, it } from "vitest";
import { sanitizeFtsQuery } from "../../src/search/fts";

describe("src/search/fts: sanitizeFtsQuery", () => {
  it("strips FTS5 operators (OR, NOT, NEAR, AND) and dangerous syntax characters", () => {
    expect(sanitizeFtsQuery("OR NOT NEAR AND")).toBe("");
    expect(sanitizeFtsQuery('*** ::: ^^^ () "" - + {} [] \\ /')).toBe("");
    expect(sanitizeFtsQuery("   ")).toBe("");

    expect(sanitizeFtsQuery("alice OR bob NOT mallory NEAR/3 eve AND dave")).toBe(
      '"alice" OR "bob" OR "mallory" OR "3" OR "eve" OR "dave"',
    );
    expect(sanitizeFtsQuery("name:secret")).toBe('"name" OR "secret"');
    expect(sanitizeFtsQuery('foo* ^bar (baz) -qux +quux "unclosed')).toBe(
      '"foo" OR "bar" OR "baz" OR "qux" OR "quux" OR "unclosed"',
    );
    expect(sanitizeFtsQuery("___ ___alpha_1___")).toBe('"alpha" OR "1"');
    expect(sanitizeFtsQuery("Café naïve_42")).toBe('"Café" OR "naïve" OR "42"');
  });

  it("splits underscore-joined tokens, caps token length at 64 chars, and blocks FTS5 DoS bypass (SEC-001)", () => {
    expect(sanitizeFtsQuery("project_".repeat(8000))).toBe('"project"');
    const underscoreChain = Array.from({ length: 30 }, (_, idx) => `w${idx}`).join("_");
    expect(sanitizeFtsQuery(underscoreChain).split(" OR ")).toHaveLength(16);
    const longToken = "a".repeat(200);
    expect(sanitizeFtsQuery(longToken)).toBe(`"${"a".repeat(64)}"`);
  });

  it("deduplicates tokens and truncates to at most 16 tokens", () => {
    const twentyTokens = Array.from({ length: 24 }, (_, idx) => `tok${idx + 1}`).join(" ");
    const sanitized = sanitizeFtsQuery(twentyTokens);
    const parts = sanitized.split(" OR ");
    expect(parts).toHaveLength(16);
    expect(parts[0]).toBe('"tok1"');
    expect(parts[15]).toBe('"tok16"');
    expect(sanitized).not.toContain('"tok17"');

    expect(sanitizeFtsQuery("alpha beta alpha gamma", 2)).toBe('"alpha" OR "beta"');
    expect(sanitizeFtsQuery(twentyTokens, 50).split(" OR ")).toHaveLength(16);
  });
});
