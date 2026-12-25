import { describe, expect, it } from "vitest";
import { CreateTenantSchema } from "../../src/schemas/admin";
import { AddMemorySchema } from "../../src/schemas/core";
import { GroupIdSchema, MAX_EPISODE_BODY_CHARS } from "../../src/schemas/primitives";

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
});
