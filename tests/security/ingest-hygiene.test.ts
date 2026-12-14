import { describe, expect, it } from "vitest";
import { resolveAIProviders } from "../../src/ai/provider";
import { AddMemorySchema, GroupIdSchema } from "../../src/schemas/graphiti";
import { detectSecretInText, normalizeEpisodeContent } from "../../src/security/ingest-hygiene";
import type { AppEnv } from "../../src/types/env";

describe("src/security/ingest-hygiene: normalizers and secret guardrail", () => {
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

  it("normalizes newlines and whitespace for text and canonicalizes valid JSON", () => {
    const textResult = normalizeEpisodeContent("  Line 1   \r\n\r\n\r\nLine 2  \r", "text");
    expect(textResult).toEqual({ ok: true, content: "Line 1\n\nLine 2" });

    const jsonResult = normalizeEpisodeContent('{\n  "b": 2,\n  "a": 1\n}', "json");
    expect(jsonResult).toEqual({ ok: true, content: '{"b":2,"a":1}' });

    const badJson = normalizeEpisodeContent("{not valid json", "json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.code).toBe("invalid_json_episode");
    }
  });

  it("detects common secret patterns and allows clean prose", () => {
    const samples: Array<[string, string]> = [
      [`Key is fg_0123456789abcdef_${"A".repeat(24)}`, "flaregraph_api_key"],
      [`Legacy key gcf_0123456789abcdef_${"A".repeat(24)}`, "legacy_graphiti_api_key"],
      [`Token fgct_${"B".repeat(16)}`, "confirm_token"],
      [`Legacy token gcfct_${"B".repeat(16)}`, "confirm_token"],
      [`Google AIza${"C".repeat(35)}`, "google_api_key"],
      [`Google longer AIzaSy${"C".repeat(35)}`, "google_api_key"],
      [`OpenAI sk-proj-${"D".repeat(28)}`, "openai_api_key"],
      [`GitHub ghp_${"E".repeat(24)}`, "github_token"],
      [`GitHub PAT github_pat_${"F".repeat(24)}`, "github_pat"],
      [`AWS AKIA${"G".repeat(16)}`, "aws_access_key"],
      ["-----BEGIN RSA PRIVATE KEY-----\nabc", "private_key"],
      [`Header: Bearer ${"H".repeat(28)}`, "bearer_token"],
    ];

    for (const [text, expectedCategory] of samples) {
      expect(detectSecretInText(text)).toEqual({ category: expectedCategory });
    }

    expect(
      detectSecretInText(
        "graphiti-cf uses Cloudflare Access service tokens and D1 SQLite for temporal memory.",
      ),
    ).toBeNull();
  });

  it("defaults embedding provider to gemini (gemini-embedding-001) when unset", () => {
    const env = {
      GEMINI_API_KEY: "test-key",
    } as unknown as AppEnv;

    const bundle = resolveAIProviders(env);
    expect(bundle.embedding.providerName).toBe("gemini");
    expect(bundle.embedding.model).toBe("gemini-embedding-001");
  });
});
