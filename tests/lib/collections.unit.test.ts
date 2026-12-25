import { describe, expect, it } from "vitest";
import {
  chunkArray,
  compareLex,
  parseDistinctJsonStringArray,
  parseJsonStringArray,
} from "../../src/lib/collections";

describe("src/lib/collections", () => {
  it("chunks arrays evenly and rejects non-positive or non-integer chunk sizes", () => {
    expect(chunkArray([], 3)).toEqual([]);
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([1, 2], 5)).toEqual([[1, 2]]);

    expect(() => chunkArray([1], 0)).toThrow(RangeError);
    expect(() => chunkArray([1], -2)).toThrow(RangeError);
    expect(() => chunkArray([1], 1.5)).toThrow(RangeError);
  });

  it("parses JSON string arrays and filters non-strings and empty strings", () => {
    expect(parseJsonStringArray('["a","b","","c",1,null,true]')).toEqual(["a", "b", "c"]);
    expect(parseJsonStringArray("[]")).toEqual([]);
    expect(parseJsonStringArray("{}")).toEqual([]);
    expect(parseJsonStringArray('"hello"')).toEqual([]);
    expect(parseJsonStringArray("{invalid")).toEqual([]);
  });

  it("deduplicates parsed JSON string arrays in first-seen order", () => {
    expect(parseDistinctJsonStringArray('["b","a","","b",1,null,"c","a"]')).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(parseDistinctJsonStringArray("[]")).toEqual([]);
    expect(parseDistinctJsonStringArray("{}")).toEqual([]);
    expect(parseDistinctJsonStringArray("{invalid")).toEqual([]);
  });

  it("compares strings in deterministic code-unit lexicographic order", () => {
    expect(compareLex("a", "b")).toBe(-1);
    expect(compareLex("b", "a")).toBe(1);
    expect(compareLex("same", "same")).toBe(0);
    expect(["b", "Z", "a", "A"].sort(compareLex)).toEqual(["A", "Z", "a", "b"]);
  });
});
