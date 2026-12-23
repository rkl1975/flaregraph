import { beforeEach, describe, expect, it } from "vitest";
import { AuthError } from "../../src/auth/keys";
import { TenantVectorizeClient, toVectorId } from "../../src/vector/client";
import { VECTOR_DIMENSIONS } from "../../src/vector/constants";
import {
  MockVectorize,
  makeApiKeyAuth,
  makeBasisVector,
  resolveVectorizeBinding,
} from "../helpers/pure";

describe("src/vector/client: toVectorId", () => {
  it("builds a deterministic 51-byte ASCII ID for canonical lowercase UUIDs", async () => {
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";

    const idA = await toVectorId("tenant-1", "e", canonicalUuid);
    const idB = await toVectorId("tenant-1", "e", canonicalUuid);

    expect(idA).toBe(idB);
    expect(new TextEncoder().encode(idA).byteLength).toBe(51);
    expect(idA).toMatch(/^[0-9a-f]{16}:e:550e8400e29b41d4a716446655440000$/);
  });

  it("does not collide distinct UUID spellings that are distinct D1 primary keys", async () => {
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const upperUuid = "550E8400-E29B-41D4-A716-446655440000";

    const ids = new Set([
      await toVectorId("tenant-1", "e", canonicalUuid),
      await toVectorId("tenant-1", "e", compactUuid),
      await toVectorId("tenant-1", "e", upperUuid),
    ]);

    expect(ids.size).toBe(3);
  });

  it("produces deterministic 51-byte IDs via SHA-256 fallback for >45-char legacy IDs", async () => {
    const legacyId = "4:12345678-90ab-cdef-1234-567890abcdef:9876543210987654321";
    expect(legacyId.length).toBeGreaterThan(45);

    const id1 = await toVectorId("tenant-legacy", "f", legacyId);
    const id2 = await toVectorId("tenant-legacy", "f", legacyId);
    const otherLegacy = await toVectorId("tenant-legacy", "f", `${legacyId}-other`);

    expect(id1).toBe(id2);
    expect(id1).not.toBe(otherLegacy);
    expect(new TextEncoder().encode(id1).byteLength).toBe(51);
    expect(id1).toMatch(/^[0-9a-f]{16}:f:[0-9a-f]{32}$/);
  });

  it("isolates IDs across tenants and vector kinds", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const t1Entity = await toVectorId("tenant-1", "e", uuid);
    const t2Entity = await toVectorId("tenant-2", "e", uuid);
    const t1Fact = await toVectorId("tenant-1", "f", uuid);
    const t1Comm = await toVectorId("tenant-1", "c", uuid);

    expect(t1Entity).not.toBe(t2Entity);
    expect(t1Entity).not.toBe(t1Fact);
    expect(t1Fact).not.toBe(t1Comm);
  });

  it("rejects empty or >64 UTF-8 byte tenantId", async () => {
    await expect(toVectorId("", "e", "abc")).rejects.toThrow(AuthError);
    await expect(toVectorId("a".repeat(65), "e", "abc")).rejects.toThrow(AuthError);
    // 17 4-byte emoji characters = 68 UTF-8 bytes even though JS string.length is 34
    await expect(toVectorId("🚀".repeat(17), "e", "abc")).rejects.toThrow(AuthError);
  });
});

describe("src/vector/mock: MockVectorize", () => {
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
});

describe("src/vector/client: TenantVectorizeClient", () => {
  let mock: MockVectorize;
  let client: TenantVectorizeClient;

  beforeEach(() => {
    mock = new MockVectorize();
    client = new TenantVectorizeClient(mock);
  });

  it("rejects >64-byte tenantId or groupId on upsertRecords", async () => {
    await expect(
      client.upsertRecords("t".repeat(65), "g1", [
        { kind: "e", uuid: "u1", values: makeBasisVector(0) },
      ]),
    ).rejects.toThrow(AuthError);

    await expect(
      client.upsertRecords("t1", "g".repeat(65), [
        { kind: "e", uuid: "u1", values: makeBasisVector(0) },
      ]),
    ).rejects.toThrow(AuthError);

    await expect(
      client.upsertRecords("t1", "🔒".repeat(17), [
        { kind: "e", uuid: "u1", values: makeBasisVector(0) },
      ]),
    ).rejects.toThrow(AuthError);
  });

  it("enforces tenant_id and group_id isolation on queryScoped", async () => {
    await client.upsertRecords("tenant-alpha", "group-a", [
      { kind: "e", uuid: "11111111-1111-1111-1111-111111111111", values: makeBasisVector(0) },
    ]);
    await client.upsertRecords("tenant-alpha", "group-b", [
      { kind: "e", uuid: "22222222-2222-2222-2222-222222222222", values: makeBasisVector(0) },
    ]);
    await client.upsertRecords("tenant-beta", "group-a", [
      { kind: "e", uuid: "33333333-3333-3333-3333-333333333333", values: makeBasisVector(0) },
    ]);

    const authUnrestricted = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: null });
    const allAlpha = await client.queryScoped(authUnrestricted, {
      vector: makeBasisVector(0),
      kind: "entity",
      topK: 10,
    });
    expect(allAlpha.map((m) => m.uuid).sort()).toEqual([
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
    ]);

    const onlyGroupA = await client.queryScoped(authUnrestricted, {
      vector: makeBasisVector(0),
      kind: "entity",
      groupIds: ["group-a"],
      topK: 10,
    });
    expect(onlyGroupA.map((m) => m.uuid)).toEqual(["11111111-1111-1111-1111-111111111111"]);

    const scopedAuth = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: ["group-b"] });
    const scopedResult = await client.queryScoped(scopedAuth, {
      vector: makeBasisVector(0),
      kind: "entity",
      topK: 10,
    });
    expect(scopedResult.map((m) => m.uuid)).toEqual(["22222222-2222-2222-2222-222222222222"]);

    await expect(
      client.queryScoped(scopedAuth, {
        vector: makeBasisVector(0),
        kind: "entity",
        groupIds: ["group-a"],
      }),
    ).rejects.toThrow(AuthError);
  });

  it("denies queryScoped when allowed_group_ids is empty []", async () => {
    await client.upsertRecords("tenant-alpha", "group-a", [
      { kind: "f", uuid: "11111111-1111-1111-1111-111111111111", values: makeBasisVector(0) },
    ]);

    const denyAllAuth = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: [] });

    await expect(
      client.queryScoped(denyAllAuth, {
        vector: makeBasisVector(0),
        kind: "fact",
      }),
    ).rejects.toMatchObject({ status: 403, code: "group_forbidden" });
  });

  it("injects tenant_id and group_id filter into Vectorize query and post-filters mismatched rows", async () => {
    const capturedOptions: VectorizeQueryOptions[] = [];
    const customIndex: VectorizeIndex = {
      describe: () => mock.describe(),
      insert: (v) => mock.insert(v),
      upsert: (v) => mock.upsert(v),
      deleteByIds: (ids) => mock.deleteByIds(ids),
      getByIds: (ids) => mock.getByIds(ids),
      query: async (_vec, opts) => {
        if (opts) {
          capturedOptions.push(opts);
        }
        return {
          count: 3,
          matches: [
            {
              id: "valid",
              score: 0.99,
              metadata: { tenant_id: "tenant-alpha", group_id: "g1", kind: "entity", uuid: "u1" },
            },
            {
              id: "cross-tenant-leak",
              score: 0.98,
              metadata: { tenant_id: "tenant-beta", group_id: "g1", kind: "entity", uuid: "u2" },
            },
            {
              id: "cross-group-leak",
              score: 0.97,
              metadata: { tenant_id: "tenant-alpha", group_id: "g2", kind: "entity", uuid: "u3" },
            },
          ],
        };
      },
    };

    const customClient = new TenantVectorizeClient(customIndex);
    const auth = makeApiKeyAuth({ tenantId: "tenant-alpha", allowedGroupIds: ["g1", "g3"] });
    const matches = await customClient.queryScoped(auth, {
      vector: makeBasisVector(0),
      kind: "entity",
      topK: 5,
    });

    expect(capturedOptions[0]?.filter).toEqual({
      tenant_id: "tenant-alpha",
      kind: "entity",
      group_id: { $in: ["g1", "g3"] },
    });
    expect(matches.map((m) => m.uuid)).toEqual(["u1"]);
  });

  it("removes a legacy alias vector only when its metadata belongs to the upserted record", async () => {
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const legacyId = await toVectorId("tenant-alpha", "e", canonicalUuid);
    const currentId = await toVectorId("tenant-alpha", "e", compactUuid);
    expect(currentId).not.toBe(legacyId);

    await mock.upsert([
      {
        id: legacyId,
        values: makeBasisVector(0),
        metadata: {
          tenant_id: "tenant-alpha",
          group_id: "group-a",
          kind: "entity",
          uuid: compactUuid,
        },
      },
    ]);

    await client.upsertRecords("tenant-alpha", "group-a", [
      { kind: "e", uuid: compactUuid, values: makeBasisVector(1) },
    ]);

    expect(await mock.getByIds([legacyId])).toEqual([]);
    expect(await mock.getByIds([currentId])).toHaveLength(1);
  });

  it("preserves a legacy alias vector owned by a different UUID spelling", async () => {
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const legacyId = await toVectorId("tenant-alpha", "e", canonicalUuid);

    await mock.upsert([
      {
        id: legacyId,
        values: makeBasisVector(0),
        metadata: {
          tenant_id: "tenant-alpha",
          group_id: "group-a",
          kind: "entity",
          uuid: canonicalUuid,
        },
      },
    ]);

    await client.upsertRecords("tenant-alpha", "group-a", [
      { kind: "e", uuid: compactUuid, values: makeBasisVector(1) },
    ]);

    expect(await mock.getByIds([legacyId])).toHaveLength(1);
  });

  it("upserts replacement vectors before deleting owned legacy aliases", async () => {
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const legacyId = await toVectorId("tenant-alpha", "e", canonicalUuid);
    const currentId = await toVectorId("tenant-alpha", "e", compactUuid);

    await mock.upsert([
      {
        id: legacyId,
        values: makeBasisVector(0),
        metadata: {
          tenant_id: "tenant-alpha",
          group_id: "group-a",
          kind: "entity",
          uuid: compactUuid,
        },
      },
    ]);

    let failUpsert = true;
    const flakyIndex: VectorizeIndex = {
      describe: () => mock.describe(),
      query: (v, o) => mock.query(v, o),
      insert: (v) => mock.insert(v),
      getByIds: (ids) => mock.getByIds(ids),
      deleteByIds: (ids) => mock.deleteByIds(ids),
      upsert: async (vectors) => {
        if (failUpsert) {
          throw new Error("transient upsert failure");
        }
        return mock.upsert(vectors);
      },
    };
    const flakyClient = new TenantVectorizeClient(flakyIndex);

    await expect(
      flakyClient.upsertRecords("tenant-alpha", "group-a", [
        { kind: "e", uuid: compactUuid, values: makeBasisVector(1) },
      ]),
    ).rejects.toThrow("transient upsert failure");
    expect(await mock.getByIds([legacyId])).toHaveLength(1);
    expect(await mock.getByIds([currentId])).toEqual([]);

    failUpsert = false;
    await flakyClient.upsertRecords("tenant-alpha", "group-a", [
      { kind: "e", uuid: compactUuid, values: makeBasisVector(1) },
    ]);
    expect(await mock.getByIds([currentId])).toHaveLength(1);
    expect(await mock.getByIds([legacyId])).toEqual([]);
  });

  it("preserves legacy alias vectors whose tenant_id, kind, or group_id metadata mismatches", async () => {
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const legacyId = await toVectorId("tenant-alpha", "e", canonicalUuid);

    const mismatchedMetadata: Array<Record<string, VectorizeVectorMetadata>> = [
      { tenant_id: "tenant-alpha", group_id: "group-other", kind: "entity", uuid: compactUuid },
      { tenant_id: "tenant-alpha", group_id: "group-a", kind: "fact", uuid: compactUuid },
      { tenant_id: "tenant-other", group_id: "group-a", kind: "entity", uuid: compactUuid },
    ];

    for (const metadata of mismatchedMetadata) {
      await mock.upsert([
        {
          id: legacyId,
          values: makeBasisVector(0),
          metadata,
        },
      ]);

      await client.upsertRecords("tenant-alpha", "group-a", [
        { kind: "e", uuid: compactUuid, values: makeBasisVector(1) },
      ]);

      expect(await mock.getByIds([legacyId])).toHaveLength(1);
    }
  });

  it("cleans owned legacy aliases in deleteByRecords, preserves mismatched metadata, and dedupes IDs", async () => {
    const compactUuid = "550e8400e29b41d4a716446655440000";
    const canonicalUuid = "550e8400-e29b-41d4-a716-446655440000";
    const compactCurrentId = await toVectorId("tenant-alpha", "e", compactUuid);
    const legacyId = await toVectorId("tenant-alpha", "e", canonicalUuid);

    // Owned legacy alias is removed when deleting compactUuid
    await mock.upsert([
      {
        id: compactCurrentId,
        values: makeBasisVector(0),
        metadata: {
          tenant_id: "tenant-alpha",
          group_id: "group-a",
          kind: "entity",
          uuid: compactUuid,
        },
      },
      {
        id: legacyId,
        values: makeBasisVector(1),
        metadata: {
          tenant_id: "tenant-alpha",
          group_id: "group-b",
          kind: "entity",
          uuid: compactUuid,
        },
      },
    ]);

    await client.deleteByRecords("tenant-alpha", [{ kind: "e", uuid: compactUuid }]);
    expect(await mock.getByIds([compactCurrentId, legacyId])).toEqual([]);

    // Mismatched owner/kind/tenant vectors at legacyId are preserved
    for (const metadata of [
      { tenant_id: "tenant-alpha", group_id: "group-a", kind: "entity", uuid: canonicalUuid },
      { tenant_id: "tenant-alpha", group_id: "group-a", kind: "fact", uuid: compactUuid },
      { tenant_id: "tenant-other", group_id: "group-a", kind: "entity", uuid: compactUuid },
    ]) {
      await mock.upsert([{ id: legacyId, values: makeBasisVector(2), metadata }]);
      await client.deleteByRecords("tenant-alpha", [{ kind: "e", uuid: compactUuid }]);
      expect(await mock.getByIds([legacyId])).toHaveLength(1);
    }

    // Deleting [compactUuid, canonicalUuid] skips getByIds for canonicalId and deduplicates deleteByIds
    const getByIdsBatches: string[][] = [];
    const deleteByIdsBatches: string[][] = [];
    const spyingIndex: VectorizeIndex = {
      describe: () => mock.describe(),
      query: (v, o) => mock.query(v, o),
      insert: (v) => mock.insert(v),
      upsert: (v) => mock.upsert(v),
      getByIds: async (ids) => {
        getByIdsBatches.push([...ids]);
        return mock.getByIds(ids);
      },
      deleteByIds: async (ids) => {
        deleteByIdsBatches.push([...ids]);
        return mock.deleteByIds(ids);
      },
    };
    const spyClient = new TenantVectorizeClient(spyingIndex);

    await spyClient.deleteByRecords("tenant-alpha", [
      { kind: "e", uuid: compactUuid },
      { kind: "e", uuid: canonicalUuid },
    ]);
    expect(getByIdsBatches).toEqual([]);
    expect(deleteByIdsBatches).toEqual([[compactCurrentId, legacyId]]);
  });

  it("chunks legacy alias getByIds lookups into batches of at most 50 IDs", async () => {
    const getByIdsBatches: number[] = [];
    const spyingIndex: VectorizeIndex = {
      describe: () => mock.describe(),
      query: (v, o) => mock.query(v, o),
      insert: (v) => mock.insert(v),
      upsert: (v) => mock.upsert(v),
      deleteByIds: (ids) => mock.deleteByIds(ids),
      getByIds: async (ids) => {
        getByIdsBatches.push(ids.length);
        return mock.getByIds(ids);
      },
    };
    const spyClient = new TenantVectorizeClient(spyingIndex);
    const records = Array.from({ length: 60 }, (_, idx) => ({
      kind: "e" as const,
      uuid: idx.toString(16).padStart(32, "0"),
      values: makeBasisVector(idx % VECTOR_DIMENSIONS),
    }));

    await spyClient.upsertRecords("tenant-alpha", "group-a", records);
    expect(getByIdsBatches).toEqual([50, 10]);
  });

  it("chunks upsertRecords and deleteByIds into <= 1000-item batches and deletes by record", async () => {
    const deleteBatches: number[] = [];
    const upsertBatches: number[] = [];
    const spyingIndex: VectorizeIndex = {
      describe: () => mock.describe(),
      query: (v, o) => mock.query(v, o),
      insert: (v) => mock.insert(v),
      getByIds: (ids) => mock.getByIds(ids),
      upsert: async (vectors) => {
        upsertBatches.push(vectors.length);
        return mock.upsert(vectors);
      },
      deleteByIds: async (ids) => {
        deleteBatches.push(ids.length);
        return mock.deleteByIds(ids);
      },
    };

    const batchClient = new TenantVectorizeClient(spyingIndex);
    const records = Array.from({ length: 2050 }, (_, idx) => ({
      kind: "e" as const,
      uuid: `legacy-node-id-${"x".repeat(40)}-${idx}`,
      values: makeBasisVector(idx % VECTOR_DIMENSIONS),
    }));

    const upserted = await batchClient.upsertRecords("tenant-batch", "main", records);
    expect(upsertBatches).toEqual([1000, 1000, 50]);
    expect(upserted.count).toBe(2050);
    expect((await batchClient.describe()).vectorCount).toBe(2050);

    const deleted = await batchClient.deleteByRecords("tenant-batch", records.slice(0, 1250));
    expect(deleteBatches).toEqual([1000, 250]);
    expect(deleted.count).toBe(1250);
    expect((await batchClient.describe()).vectorCount).toBe(800);

    const extraIds = Array.from({ length: 1005 }, (_, i) => `nonexistent-${i}`);
    const extraDelete = await batchClient.deleteByIds(extraIds);
    expect(deleteBatches).toEqual([1000, 250, 1000, 5]);
    expect(extraDelete.count).toBe(0);
  });
});

describe("src/vector/mock: resolveVectorizeBinding (pure)", () => {
  it("uses mock directly when useMock is true or binding is missing with fallbackMock", async () => {
    const mock = new MockVectorize();
    const resolved = resolveVectorizeBinding({ useMock: true, fallbackMock: mock });
    expect(resolved).toBe(mock);

    const noBinding = resolveVectorizeBinding({ fallbackMock: mock });
    expect(noBinding).toBe(mock);

    expect(() => resolveVectorizeBinding({})).toThrow(/not configured/);
  });

  it("handles Vectorize v2 { mutationId } responses without mutation.ids on upsert and delete", async () => {
    const v2Stub = {
      async upsert() {
        return { mutationId: "mut-upsert-1" };
      },
      async deleteByIds() {
        return { mutationId: "mut-delete-1" };
      },
      async query() {
        return { matches: [], count: 0 };
      },
      async getByIds() {
        return [];
      },
      async describe() {
        return { vectorCount: 0, dimensions: 768 };
      },
    } as unknown as VectorizeIndex;

    const client = new TenantVectorizeClient(v2Stub);
    const upserted = await client.upsertRecords("tenant-v2", "main", [
      { kind: "e", uuid: "11111111-1111-1111-1111-111111111111", values: makeBasisVector(0) },
    ]);
    expect(upserted.count).toBe(1);
    expect(upserted.ids).toHaveLength(1);

    const deleted = await client.deleteByIds(upserted.ids);
    expect(deleted.count).toBe(1);
    expect(deleted.ids).toEqual(upserted.ids);
  });
});
