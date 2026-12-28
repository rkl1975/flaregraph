import { describe, expect, it } from "vitest";
import {
  CreateKeySchema,
  CreateTenantSchema,
  ImportEdgeRecordSchema,
  ImportEntityRecordSchema,
  ImportEpisodeRecordSchema,
  ImportRecordsSchema,
  MAX_IMPORT_EDGE_EPISODE_REFS,
  MAX_IMPORT_TOTAL_EDGE_EPISODE_REFS,
} from "../../src/schemas/admin";
import {
  AddMemorySchema,
  SearchFactsSchema,
  SearchNodesSchema,
  TripletEdgeSchema,
  TripletEntitySchema,
} from "../../src/schemas/core";
import { GroupIdSchema, MAX_EPISODE_BODY_CHARS } from "../../src/schemas/primitives";
import { ClearGraphSchema, SummarizeSagaSchema } from "../../src/schemas/synthesis";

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

  it("reuses add_memory bounds and source enum for import episodes and caps edge episode refs (SEC-007)", () => {
    const base = {
      uuid: "ep-1",
      name: "Episode",
      content: "Body",
      reference_time: "2026-01-01T00:00:00Z",
    };
    const parsed = ImportEpisodeRecordSchema.parse(base);
    expect(parsed.source).toBe("text");
    expect(parsed.reference_time).toBe("2026-01-01T00:00:00.000Z");
    expect(ImportEpisodeRecordSchema.parse({ ...base, content: " raw\r\n" }).content).toBe(
      " raw\r\n",
    );

    const rejects: Array<Record<string, unknown>> = [
      { source: "html" },
      { name: "n".repeat(513) },
      { content: "" },
      { content: "   " },
      { content: "c".repeat(MAX_EPISODE_BODY_CHARS + 1) },
      { source_description: "d".repeat(513) },
      { saga: "s".repeat(513) },
      { saga: "  " },
      { saga_previous_episode_uuid: "p".repeat(129) },
    ];
    for (const override of rejects) {
      expect(ImportEpisodeRecordSchema.safeParse({ ...base, ...override }).success).toBe(false);
    }
    expect(
      ImportEpisodeRecordSchema.safeParse({
        ...base,
        content: "c".repeat(MAX_EPISODE_BODY_CHARS),
        source_description: null,
        saga: "s".repeat(512),
        saga_previous_episode_uuid: null,
      }).success,
    ).toBe(true);

    const edge = {
      uuid: "e1",
      source_node_uuid: "u1",
      target_node_uuid: "u2",
      name: "R",
      fact: "f",
    };
    const refs = (count: number, width: number) =>
      Array.from({ length: count }, (_, i) => String(i).padStart(width, "0"));
    expect(
      ImportEdgeRecordSchema.safeParse({ ...edge, episodes: refs(MAX_IMPORT_EDGE_EPISODE_REFS, 8) })
        .success,
    ).toBe(true);
    expect(
      ImportEdgeRecordSchema.safeParse({
        ...edge,
        episodes: refs(MAX_IMPORT_EDGE_EPISODE_REFS + 1, 8),
      }).success,
    ).toBe(false);
    expect(ImportEdgeRecordSchema.safeParse({ ...edge, episodes: refs(150, 128) }).success).toBe(
      false,
    );
  });

  it("caps total edge episode references per import batch (SEC-007)", () => {
    const edges = (perEdge: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        uuid: `e${i}`,
        source_node_uuid: "u1",
        target_node_uuid: "u2",
        name: "R",
        fact: "f",
        episodes: Array.from({ length: perEdge }, (_, j) => `ep-${j}`),
      }));
    const perEdge = MAX_IMPORT_EDGE_EPISODE_REFS;
    const atCap = MAX_IMPORT_TOTAL_EDGE_EPISODE_REFS / perEdge;
    expect(ImportRecordsSchema.safeParse({ edges: edges(perEdge, atCap) }).success).toBe(true);
    expect(ImportRecordsSchema.safeParse({ edges: edges(perEdge, atCap + 1) }).success).toBe(false);
  });

  it("bounds summarize_saga saga_name consistently with saga creation (SEC-012)", () => {
    expect(SummarizeSagaSchema.safeParse({ saga_name: "s".repeat(512) }).success).toBe(true);
    expect(SummarizeSagaSchema.safeParse({ saga_name: "s".repeat(513) }).success).toBe(false);
  });
});
