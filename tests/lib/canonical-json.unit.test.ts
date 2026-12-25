import { describe, expect, it } from "vitest";
import { canonicalJson, normalizeForCanonicalJson } from "../../src/lib/canonical-json";

describe("src/lib/canonical-json", () => {
  it("produces identical output regardless of object key insertion order", () => {
    const a = { z: 1, a: { d: 4, b: [3, { y: 2, x: 1 }] } };
    const b = { a: { b: [3, { x: 1, y: 2 }], d: 4 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"b":[3,{"x":1,"y":2}],"d":4},"z":1}');
  });

  it("drops undefined, function, and symbol properties from objects", () => {
    const input = {
      b: undefined,
      a: 1,
      c: () => "ignored",
      d: Symbol("ignored"),
      e: null,
    };
    expect(normalizeForCanonicalJson(input)).toEqual({ a: 1, e: null });
    expect(canonicalJson(input)).toBe('{"a":1,"e":null}');
  });

  it("recursively normalizes toJSON() return values", () => {
    const dt = new Date("2026-06-01T12:00:00.000Z");
    const custom = {
      toJSON: () => ({ b: 2, a: 1 }),
    };
    expect(canonicalJson({ when: dt, nested: custom })).toBe(
      '{"nested":{"a":1,"b":2},"when":"2026-06-01T12:00:00.000Z"}',
    );
  });

  it("handles primitives and top-level undefined safely", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson("hi")).toBe('"hi"');
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson([3, undefined, 1])).toBe("[3,null,1]");
  });
});
