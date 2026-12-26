import { describe, expect, it } from "vitest";
import {
  CreateKeySchema,
  CreateTenantSchema,
  ImportEdgeRecordSchema,
  ImportEntityRecordSchema,
} from "../../src/schemas/admin";
import {
  AddMemorySchema,
  SearchFactsSchema,
  SearchNodesSchema,
  TripletEdgeSchema,
  TripletEntitySchema,
} from "../../src/schemas/core";
import { GroupIdSchema, MAX_EPISODE_BODY_CHARS } from "../../src/schemas/primitives";
import { ClearGraphSchema } from "../../src/schemas/synthesis";

describe("src/schemas: payload and hint bounds", () => {
  it("canonicalizes group_id by trimming and lowercasing and rejects non-slug values", () => {
    expect(GroupIdSchema.parse("  Graphiti-CF  ")).toBe("graphiti-cf");
    expect(GroupIdSchema.parse("_Smoke_Test.1")).toBe("_smoke_test.1");

    expect(GroupIdSchema.safeParse("has spaces").success).toBe(false);
    expect(GroupIdSchema.safeParse("bad/slash").success).toBe(false);
    expect(GroupIdSchema.safeParse("-leading-dash").success).toBe(false);
    expect(GroupIdSchema.safeParse("a".repeat(65)).success).toBe(false);
  });

  it("restricts add_memory source to text, json, or message", () => {
    expect(AddMemorySchema.parse({ name: "Valid", episode_body: "Hello" }).source).toBe("text");
    expect(
      AddMemorySchema.parse({ name: "Valid", episode_body: '{"a":1}', source: "json" }).source,
    ).toBe("json");
    expect(
      AddMemorySchema.parse({ name: "Valid", episode_body: "User: hi", source: "message" }).source,
    ).toBe("message");
    expect(
      AddMemorySchema.safeParse({ name: "Invalid", episode_body: "Hello", source: "random" })
        .success,
    ).toBe(false);
  });

  it("accepts RFC 2822 timestamps with comments via Date.parse", () => {
    expect(
      AddMemorySchema.safeParse({
        name: "RFC2822",
        episode_body: "Safe body",
        reference_time: "Mon, 01 Jan 2026 00:00:00 GMT (comment)",
      }).success,
    ).toBe(true);
  });

  it("enforces episode_body 32KB cap and bounded entity_types hints", () => {
    expect(
      AddMemorySchema.safeParse({
        name: "Huge episode",
        episode_body: "x".repeat(MAX_EPISODE_BODY_CHARS + 1),
      }).success,
    ).toBe(false);

    const tooManyTypes: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      tooManyTypes[`Type${i}`] = "desc";
    }
    expect(
      AddMemorySchema.safeParse({
        name: "Too many types",
        episode_body: "hello",
        entity_types: tooManyTypes,
      }).success,
    ).toBe(false);
  });

  it('rejects reserved sentinel tenant_id "__platform__" in CreateTenantSchema', () => {
    expect(CreateTenantSchema.safeParse({ id: "__platform__", name: "Reserved" }).success).toBe(
      false,
    );
    expect(CreateTenantSchema.safeParse({ id: "tenant-ok", name: "Valid Tenant" }).success).toBe(
      true,
    );
  });

  it("enforces query/name/saga/year/triplet/import caps and strict schemas (SEC-001, SEC-004, SEC-006, SEC-007, SEC-011, SEC-018)", () => {
    expect(SearchFactsSchema.safeParse({ query: "a".repeat(2001) }).success).toBe(false);
    expect(SearchNodesSchema.safeParse({ query: "a".repeat(2001) }).success).toBe(false);
    expect(SearchFactsSchema.safeParse({ query: "a".repeat(2000) }).success).toBe(true);

    expect(AddMemorySchema.safeParse({ name: "n".repeat(513), episode_body: "ok" }).success).toBe(
      false,
    );
    expect(
      AddMemorySchema.safeParse({ name: "ok", saga: "s".repeat(513), episode_body: "ok" }).success,
    ).toBe(false);

    expect(
      AddMemorySchema.safeParse({
        name: "far future",
        episode_body: "ok",
        reference_time: "9999-12-31T00:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      AddMemorySchema.safeParse({
        name: "max allowed year",
        episode_body: "ok",
        reference_time: "2100-12-31T00:00:00Z",
      }).success,
    ).toBe(true);

    expect(TripletEntitySchema.safeParse({ name: "a".repeat(513) }).success).toBe(false);
    expect(TripletEntitySchema.safeParse({ name: "a", labels: Array(21).fill("L") }).success).toBe(
      false,
    );
    expect(TripletEntitySchema.safeParse({ name: "a", summary: "s".repeat(8193) }).success).toBe(
      false,
    );
    expect(TripletEdgeSchema.safeParse({ name: "R", fact: "f".repeat(8193) }).success).toBe(false);

    expect(ImportEntityRecordSchema.safeParse({ uuid: "u1", name: "a".repeat(513) }).success).toBe(
      false,
    );
    expect(
      ImportEdgeRecordSchema.safeParse({
        uuid: "e1",
        source_node_uuid: "u1",
        target_node_uuid: "u2",
        name: "R",
        fact: "f".repeat(8193),
      }).success,
    ).toBe(false);

    expect(CreateKeySchema.safeParse({ scopes: ["read"], allowedGroupIds: ["g1"] }).success).toBe(
      false,
    );
    expect(
      CreateKeySchema.safeParse({ scopes: ["read"], expiresAt: 1_900_000_000_000 }).success,
    ).toBe(false);
    expect(ClearGraphSchema.safeParse({ groupId: "g1" }).success).toBe(false);
    expect(ClearGraphSchema.safeParse({ group_id: "g1", dry_run: true }).success).toBe(true);

    // Triplet and import attributes caps (SEC-007 / SEC-018)
    const bigAttrs = { blob: "x".repeat(8200) };
    expect(TripletEntitySchema.safeParse({ name: "A", attributes: bigAttrs }).success).toBe(false);
    expect(
      TripletEdgeSchema.safeParse({ name: "R", fact: "f", attributes: bigAttrs }).success,
    ).toBe(false);
    expect(
      ImportEntityRecordSchema.safeParse({ uuid: "u1", name: "A", attributes: bigAttrs }).success,
    ).toBe(false);
    expect(
      ImportEdgeRecordSchema.safeParse({
        uuid: "e1",
        source_node_uuid: "u1",
        target_node_uuid: "u2",
        name: "R",
        fact: "f",
        attributes: bigAttrs,
      }).success,
    ).toBe(false);
    expect(
      TripletEntitySchema.safeParse({ name: "A", attributes: { nested: { ok: true } } }).success,
    ).toBe(true);
  });
});
