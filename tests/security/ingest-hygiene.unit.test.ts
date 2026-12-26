import { describe, expect, it } from "vitest";
import {
  detectSecretInEpisodeFields,
  detectSecretInText,
  detectSecretInUnknownValue,
  normalizeEpisodeContent,
} from "../../src/security/ingest-hygiene";

describe("src/security/ingest-hygiene: normalizers and secret guardrail", () => {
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

  it("scans all episode string and type-hint fields via detectSecretInEpisodeFields", () => {
    const cleanBase = {
      groupId: "personal",
      uuid: "11111111-1111-4111-8111-111111111111",
      name: "Clean Episode",
      content: "Alice works on Cloudflare Workers.",
      sourceDescription: "sync notes",
      agentId: "agent-1",
      referenceTime: "2026-06-01T12:00:00.000Z",
      saga: "release-notes",
      sagaPreviousEpisodeUuid: "00000000-0000-4000-8000-000000000000",
      entityTypes: { Person: "Human individual", Active: true },
      edgeTypes: { WORKS_ON: "Contribution relationship", Weight: 1 },
    };

    expect(detectSecretInEpisodeFields(cleanBase)).toBeNull();

    const fgKey = `fg_0123456789abcdef_${"a".repeat(24)}`;
    const googleKey = `AIzaSy${"B".repeat(33)}`;
    const ghToken = `ghp_${"c".repeat(24)}`;
    const openaiKey = `sk-proj-${"d".repeat(24)}`;
    const rfc2822WithComment = `Mon, 01 Jan 2026 00:00:00 GMT (${googleKey})`;

    expect(detectSecretInEpisodeFields({ ...cleanBase, groupId: fgKey })).toEqual({
      category: "flaregraph_api_key",
    });
    expect(detectSecretInEpisodeFields({ ...cleanBase, uuid: ghToken })).toEqual({
      category: "github_token",
    });
    expect(detectSecretInEpisodeFields({ ...cleanBase, saga: openaiKey })).toEqual({
      category: "openai_api_key",
    });
    expect(
      detectSecretInEpisodeFields({ ...cleanBase, sagaPreviousEpisodeUuid: googleKey }),
    ).toEqual({
      category: "google_api_key",
    });
    expect(
      detectSecretInEpisodeFields({ ...cleanBase, referenceTime: rfc2822WithComment }),
    ).toEqual({
      category: "google_api_key",
    });
    expect(
      detectSecretInEpisodeFields({
        ...cleanBase,
        entityTypes: { [ghToken]: "label description" },
      }),
    ).toEqual({ category: "github_token" });
    expect(
      detectSecretInEpisodeFields({
        ...cleanBase,
        entityTypes: { SecretHolder: `uses ${openaiKey}` },
      }),
    ).toEqual({ category: "openai_api_key" });
    expect(
      detectSecretInEpisodeFields({
        ...cleanBase,
        entityTypes: { Nested: { inner: [`Bearer ${"Z".repeat(24)}`] } },
      }),
    ).toEqual({ category: "bearer_token" });
    expect(
      detectSecretInEpisodeFields({
        ...cleanBase,
        edgeTypes: { [fgKey]: "edge description" },
      }),
    ).toEqual({ category: "flaregraph_api_key" });
    expect(
      detectSecretInEpisodeFields({
        ...cleanBase,
        edgeTypes: { AUTH_WITH: `key ${googleKey}` },
      }),
    ).toEqual({ category: "google_api_key" });
  });

  it("catches JSON-escaped whitespace boundaries in source='json' and scans nested objects via detectSecretInUnknownValue (SEC-003, SEC-005)", () => {
    const fgKey = `fg_0123456789abcdef_${"a".repeat(24)}`;
    const googleKey = `AIzaSy${"B".repeat(33)}`;
    const ghToken = `ghp_${"c".repeat(24)}`;
    const openaiKey = `sk-proj-${"d".repeat(24)}`;
    const awsKey = `AKIA${"G".repeat(16)}`;
    const bearer = `Bearer ${"Z".repeat(24)}`;

    for (const esc of ["\\n", "\\t", "\\r", "\\b", "\\f", "\\u0020"]) {
      for (const [tok, category] of [
        [fgKey, "flaregraph_api_key"],
        [googleKey, "google_api_key"],
        [ghToken, "github_token"],
        [openaiKey, "openai_api_key"],
        [awsKey, "aws_access_key"],
        [bearer, "bearer_token"],
      ] as const) {
        const content = `{"note":"hello${esc}${tok}"}`;
        const hit = detectSecretInEpisodeFields({
          groupId: "personal",
          name: "JSON Secret",
          source: "json",
          content,
        });
        expect(hit, `missed ${category} after ${esc}`).toEqual({ category });
      }
    }

    expect(detectSecretInUnknownValue({ a: [{ [fgKey]: "v" }] })).toEqual({
      category: "flaregraph_api_key",
    });
    expect(detectSecretInUnknownValue({ clean: "safe text", count: 3 })).toBeNull();
  });
});
