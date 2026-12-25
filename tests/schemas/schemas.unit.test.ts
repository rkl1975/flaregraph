import { describe, expect, it } from "vitest";
import { AddMemorySchema } from "../../src/schemas/core";
import { MAX_EPISODE_BODY_CHARS } from "../../src/schemas/primitives";

describe("src/schemas: payload and hint bounds", () => {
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
});
