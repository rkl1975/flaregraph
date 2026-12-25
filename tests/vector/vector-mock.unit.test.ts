import { beforeEach, describe, expect, it } from "vitest";
import { MockVectorize, makeBasisVector } from "../helpers/pure";

describe("tests/helpers/mock-vectorize: MockVectorize", () => {
  let mock: MockVectorize;

  beforeEach(() => {
    mock = new MockVectorize({ indexedMetadataKeys: ["tenant_id", "group_id", "kind"] });
  });

  it("validates 64-byte UTF-8 IDs and 768-dim finite vectors", async () => {
    await expect(mock.upsert([{ id: "x".repeat(65), values: makeBasisVector(0) }])).rejects.toThrow(
      /64 UTF-8 bytes/,
    );

    await expect(
      mock.upsert([{ id: "🚀".repeat(17), values: makeBasisVector(0) }]),
    ).rejects.toThrow(/64 UTF-8 bytes/);

    await expect(mock.upsert([{ id: "bad-dim", values: [1, 2, 3] }])).rejects.toThrow(/768/);

    const withNaN = makeBasisVector(0);
    withNaN[10] = Number.NaN;
    await expect(mock.upsert([{ id: "bad-nan", values: withNaN }])).rejects.toThrow(/finite/);

    const withInf = makeBasisVector(0);
    withInf[10] = Number.POSITIVE_INFINITY;
    await expect(mock.query(withInf)).rejects.toThrow(/finite/);
  });

  it("ranks vectors by cosine similarity and honors topK, returnValues, and returnMetadata", async () => {
    await mock.upsert([
      {
        id: "exact",
        values: makeBasisVector(0),
        metadata: { tenant_id: "t1", group_id: "g1", kind: "entity", uuid: "u-exact" },
      },
      {
        id: "close",
        values: makeBasisVector(0, 1, 0.5),
        metadata: { tenant_id: "t1", group_id: "g1", kind: "entity", uuid: "u-close" },
      },
      {
        id: "orthogonal",
        values: makeBasisVector(1),
        metadata: { tenant_id: "t1", group_id: "g1", kind: "entity", uuid: "u-orth" },
      },
    ]);

    const top2 = await mock.query(makeBasisVector(0), {
      topK: 2,
      returnValues: true,
      returnMetadata: "all",
    });

    expect(top2.count).toBe(2);
    expect(top2.matches.map((m) => m.id)).toEqual(["exact", "close"]);
    expect(top2.matches[0]?.score).toBeCloseTo(1, 6);
    expect(top2.matches[1]?.score).toBeCloseTo(1 / Math.sqrt(1.25), 6);
    expect(top2.matches[0]?.values?.length).toBe(768);
    expect(top2.matches[0]?.metadata).toEqual({
      tenant_id: "t1",
      group_id: "g1",
      kind: "entity",
      uuid: "u-exact",
    });

    const indexedOnly = await mock.query(makeBasisVector(0), {
      topK: 1,
      returnValues: false,
      returnMetadata: "indexed",
    });
    expect(indexedOnly.matches[0]?.values).toBeUndefined();
    expect(indexedOnly.matches[0]?.metadata).toEqual({
      tenant_id: "t1",
      group_id: "g1",
      kind: "entity",
    });

    const noMeta = await mock.query(makeBasisVector(0), {
      topK: 1,
      returnMetadata: "none",
    });
    expect(noMeta.matches[0]?.metadata).toBeUndefined();
  });

  it("evaluates implicit $eq, $in, and $ne metadata filters", async () => {
    await mock.upsert([
      {
        id: "v1",
        values: makeBasisVector(0),
        metadata: { tenant_id: "t1", group_id: "g1", kind: "entity", uuid: "u1" },
      },
      {
        id: "v2",
        values: makeBasisVector(0),
        metadata: { tenant_id: "t1", group_id: "g2", kind: "entity", uuid: "u2" },
      },
      {
        id: "v3",
        values: makeBasisVector(0),
        metadata: { tenant_id: "t1", group_id: "g3", kind: "fact", uuid: "u3" },
      },
    ]);

    const res = await mock.query(makeBasisVector(0), {
      topK: 10,
      filter: {
        tenant_id: "t1",
        group_id: { $in: ["g1", "g2", "g3"] },
        kind: { $ne: "fact" },
      },
      returnMetadata: "all",
    });

    expect(res.matches.map((m) => m.id)).toEqual(["v1", "v2"]);
  });

  it("supports getByIds, deleteByIds (<= 1000/call), and describe()", async () => {
    await mock.upsert([
      { id: "a", values: makeBasisVector(0), metadata: { tenant_id: "t1" } },
      { id: "b", values: makeBasisVector(1), metadata: { tenant_id: "t1" } },
    ]);

    expect((await mock.describe()).vectorCount).toBe(2);
    expect((await mock.describe()).dimensions).toBe(768);

    const fetched = await mock.getByIds(["b", "missing"]);
    expect(fetched.map((v) => v.id)).toEqual(["b"]);

    const del = await mock.deleteByIds(["a", "missing"]);
    expect(del).toEqual({ ids: ["a"], count: 1 });
    expect((await mock.describe()).vectorCount).toBe(1);

    const tooMany = Array.from({ length: 1001 }, (_, i) => `id-${i}`);
    await expect(mock.deleteByIds(tooMany)).rejects.toThrow(/1000/);
  });

  it("rejects metadata filters exceeding 2048 UTF-8 bytes in query()", async () => {
    const oversizedGroups = Array.from(
      { length: 40 },
      (_, i) => `g${String(i).padStart(2, "0")}-${"x".repeat(60)}`,
    );
    await expect(
      mock.query(makeBasisVector(0), {
        topK: 5,
        filter: {
          tenant_id: "tenant-12345678901234",
          kind: "entity",
          group_id: { $in: oversizedGroups },
        },
      }),
    ).rejects.toThrow(/2048 bytes/);
  });
});
