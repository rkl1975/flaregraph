import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { TenantVectorizeClient } from "../../src/vector/client";
import { makeApiKeyAuth } from "../helpers/auth";
import {
  getSharedMockVectorize,
  resetSharedMockVectorize,
  resolveVectorizeBinding,
} from "../helpers/mock-vectorize";
import { makeBasisVector } from "../helpers/vectors";

describe("src/vector/mock: resolveVectorizeBinding (Miniflare fallback)", () => {
  beforeEach(() => {
    resetSharedMockVectorize();
  });

  it("falls back to MockVectorize when Miniflare env.VECTORIZE throws local-dev stub error", async () => {
    const shared = getSharedMockVectorize();
    const resolved = resolveVectorizeBinding({
      binding: env.VECTORIZE,
      fallbackMock: shared,
    });
    const client = new TenantVectorizeClient(resolved);

    await client.upsertRecords("tenant-miniflare", "main", [
      { kind: "e", uuid: "11111111-1111-1111-1111-111111111111", values: makeBasisVector(3) },
    ]);

    const details = await client.describe();
    expect(details.vectorCount).toBe(1);
    expect(details.dimensions).toBe(768);

    const results = await client.queryScoped(
      makeApiKeyAuth({ tenantId: "tenant-miniflare", allowedGroupIds: null }),
      { vector: makeBasisVector(3), kind: "entity", topK: 5 },
    );
    expect(results.map((r) => r.uuid)).toEqual(["11111111-1111-1111-1111-111111111111"]);
  });
});
