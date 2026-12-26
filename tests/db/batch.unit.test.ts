import { describe, expect, it, vi } from "vitest";
import {
  D1_BATCH_STATEMENT_LIMIT,
  D1_MAX_IN_PARAMS,
  runD1Batches,
  sqlPlaceholders,
} from "../../src/db/batch";
import { chunkArray } from "../../src/lib/collections";

describe("src/db/batch helpers", () => {
  it("exports canonical D1 batching limits", () => {
    expect(D1_MAX_IN_PARAMS).toBe(90);
    expect(D1_BATCH_STATEMENT_LIMIT).toBe(50);
  });

  it("builds SQL placeholder lists and rejects invalid counts", () => {
    expect(sqlPlaceholders(1)).toBe("?");
    expect(sqlPlaceholders(3)).toBe("?, ?, ?");
    expect(() => sqlPlaceholders(0)).toThrow(RangeError);
    expect(() => sqlPlaceholders(-2)).toThrow(RangeError);
    expect(() => sqlPlaceholders(1.5)).toThrow(RangeError);
  });

  it("chunks arrays cleanly and rejects invalid chunk sizes", () => {
    expect(chunkArray([], 5)).toEqual([]);
    expect(chunkArray([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(() => chunkArray([1], 0)).toThrow(RangeError);
    expect(() => chunkArray([1], -3)).toThrow(RangeError);
    expect(() => chunkArray([1], 1.5)).toThrow(RangeError);
  });

  it("runs D1 batches in D1_BATCH_STATEMENT_LIMIT chunks and skips empty lists", async () => {
    const batchMock = vi.fn().mockResolvedValue([]);
    const fakeDb = { batch: batchMock } as unknown as D1Database;

    await runD1Batches(fakeDb, []);
    expect(batchMock).not.toHaveBeenCalled();

    const statements = Array.from({ length: 105 }, (_, idx) => ({
      id: idx,
    })) as unknown as D1PreparedStatement[];

    await runD1Batches(fakeDb, statements);
    expect(batchMock).toHaveBeenCalledTimes(3);
    expect(batchMock.mock.calls[0]?.[0]).toHaveLength(50);
    expect(batchMock.mock.calls[1]?.[0]).toHaveLength(50);
    expect(batchMock.mock.calls[2]?.[0]).toHaveLength(5);

    batchMock.mockClear();
    await runD1Batches(fakeDb, statements.slice(0, 5), 2);
    expect(batchMock).toHaveBeenCalledTimes(3);
    expect(batchMock.mock.calls[2]?.[0]).toHaveLength(1);
  });
});
