import { describe, expect, it, vi } from "vitest";
import { type PostProviderJsonParams, postProviderJson } from "../../src/ai/http";

const HOST = "api.openai.com";
const SECRET = "test-configured-credential-value";

function call(response: Response, overrides: Partial<PostProviderJsonParams> = {}) {
  const fetchImpl = vi.fn(async () => response);
  const result = postProviderJson({
    url: `https://${HOST}/v1/test`,
    headers: { Authorization: `Bearer ${SECRET}` },
    body: { input: "hello" },
    providerName: "openai",
    label: "OpenAI test",
    secrets: [SECRET],
    maxResponseBytes: 64,
    invalidJsonCode: "malformed_structured_output",
    allowlistedHosts: new Set([HOST]),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...overrides,
  });
  return { fetchImpl, result };
}

describe("postProviderJson", () => {
  it("posts JSON with the caller's headers and returns the parsed response", async () => {
    const { fetchImpl, result } = call(new Response('{"ok":true}'));
    await expect(result).resolves.toEqual({ ok: true });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit];
    const headers = new Headers(init.headers);
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"input":"hello"}');
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  it("refuses a host outside the allowlist without calling fetch", async () => {
    const { fetchImpl, result } = call(new Response("{}"), { url: "https://evil.example/v1" });
    await expect(result).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("redacts configured secrets from upstream error bodies", async () => {
    const { result } = call(new Response(`bad key ${SECRET}`, { status: 401 }));
    const err = (await result.catch((e: unknown) => e)) as Error;
    expect(err).toMatchObject({ code: "provider_request_failed" });
    expect(err.message).toContain("OpenAI test failed (401): bad key");
    expect(err.message).not.toContain(SECRET);
  });

  it("replaces an oversized error body with a marker", async () => {
    const { result } = call(new Response("x".repeat(64 * 1024 + 1), { status: 500 }));
    await expect(result).rejects.toThrow(
      "OpenAI test failed (500): [response body exceeded limit]",
    );
  });

  it("uses the caller's error code for invalid JSON", async () => {
    const { result } = call(new Response("not json"));
    await expect(result).rejects.toMatchObject({
      code: "malformed_structured_output",
      message: expect.stringContaining("OpenAI test returned invalid JSON"),
    });
  });

  it("reports an oversized response as a request failure", async () => {
    const { result } = call(new Response(JSON.stringify("x".repeat(65))));
    await expect(result).rejects.toMatchObject({
      code: "provider_request_failed",
      message: expect.stringContaining("OpenAI test response exceeded size limit"),
    });
  });
});
