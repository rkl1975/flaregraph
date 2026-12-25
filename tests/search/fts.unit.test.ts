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
    expect(sanitizeFtsQuery("___ ___alpha_1___")).toBe('"___alpha_1___"');
    expect(sanitizeFtsQuery("Café naïve_42")).toBe('"Café" OR "naïve_42"');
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
