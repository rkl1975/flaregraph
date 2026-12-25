import { afterEach, describe, expect, it, vi } from "vitest";
import { AIProviderError } from "../../src/ai/provider";
import { assertSafeExternalUrl, buildAllowedAiHosts, safeFetch } from "../../src/ai/ssrf";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("src/ai/ssrf: SSRF guard", () => {
  it("builds default allowlist and merges ALLOWED_AI_HOSTS without auto-allowing OPENAI_COMPAT_BASE_URL", () => {
    const hosts = buildAllowedAiHosts({
      ALLOWED_AI_HOSTS: "openrouter.ai, api.groq.com , ",
    });

    expect(hosts.has("generativelanguage.googleapis.com")).toBe(true);
    expect(hosts.has("api.openai.com")).toBe(true);
    expect(hosts.has("api.typesafe.ai")).toBe(true);
    expect(hosts.has("openrouter.ai")).toBe(true);
    expect(hosts.has("api.groq.com")).toBe(true);
    expect(hosts.has("unlisted-compat.example.com")).toBe(false);
  });

  it("allows valid allowlisted https URLs (default port or :443)", () => {
    const hosts = buildAllowedAiHosts({});
    expect(assertSafeExternalUrl("https://api.openai.com/v1/embeddings", hosts).hostname).toBe(
      "api.openai.com",
    );
    expect(assertSafeExternalUrl("https://api.openai.com:443/v1/embeddings", hosts).hostname).toBe(
      "api.openai.com",
    );
  });

  it("blocks http://, credentials, non-443 ports, local names, private/reserved IPv4, IPv6, and non-allowlisted hosts", () => {
    const baseHosts = buildAllowedAiHosts({});
    // Even if someone tried putting private hosts into ALLOWED_AI_HOSTS, local/private checks still block them
    const poisonedHosts = buildAllowedAiHosts({
      ALLOWED_AI_HOSTS:
        "localhost,sub.localhost,svc.local,meta.internal,127.0.0.1,169.254.169.254,10.0.0.1,192.168.1.1,172.16.0.1,100.64.0.1,0.0.0.0,[::1],[::],[fe80::1],[fc00::1],[fd00::1],[::ffff:127.0.0.1],[::ffff:7f00:1]",
    });

    const blockedUrls = [
      "http://api.openai.com/v1/embeddings",
      "https://user:pass@api.openai.com/v1/embeddings",
      "https://api.openai.com:8443/v1/embeddings",
      "https://localhost/v1/chat/completions",
      "https://sub.localhost/v1/chat/completions",
      "https://svc.local/v1/chat/completions",
      "https://meta.internal/v1/chat/completions",
      "https://127.0.0.1/v1/chat/completions",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/v1/chat/completions",
      "https://192.168.1.1/v1/chat/completions",
      "https://172.16.0.1/v1/chat/completions",
      "https://100.64.0.1/v1/chat/completions",
      "https://0.0.0.0/v1/chat/completions",
      "https://[::1]/v1/chat/completions",
      "https://[::]/v1/chat/completions",
      "https://[fe80::1]/v1/chat/completions",
      "https://[fc00::1]/v1/chat/completions",
      "https://[fd00::1]/v1/chat/completions",
      "https://[::ffff:127.0.0.1]/v1/chat/completions",
      "https://[::ffff:7f00:1]/v1/chat/completions",
      "https://evil.example.com/v1/chat/completions",
    ];

    for (const badUrl of blockedUrls) {
      expect(() => assertSafeExternalUrl(badUrl, baseHosts)).toThrowError(AIProviderError);
      try {
        assertSafeExternalUrl(badUrl, poisonedHosts);
        throw new Error(`Expected ${badUrl} to be blocked`);
      } catch (err) {
        expect(err).toBeInstanceOf(AIProviderError);
        expect((err as AIProviderError).code).toBe("ssrf_blocked");
      }
    }
  });

  it("forces redirect: manual and rejects 3xx responses with ssrf_redirect_blocked", async () => {
    const hosts = buildAllowedAiHosts({});
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    });

    await expect(
      safeFetch("https://api.openai.com/v1/embeddings", { method: "POST" }, hosts, redirectFetch),
    ).rejects.toMatchObject({
      code: "ssrf_redirect_blocked",
      status: 302,
    });

    expect(redirectFetch).toHaveBeenCalledWith(
      "https://api.openai.com/v1/embeddings",
      expect.objectContaining({ redirect: "manual" }),
    );
  });
});
