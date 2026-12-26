import { afterEach, describe, expect, it, vi } from "vitest";
import { AIProviderError } from "../../src/ai/errors";
import { assertSafeExternalUrl, buildAllowedAiHosts, safeFetch } from "../../src/ai/ssrf";
import {
  limitResponseBody,
  ResponseBodyTooLargeError,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
} from "../../src/lib/http";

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
    const publicIpv4CompatHosts = buildAllowedAiHosts({ ALLOWED_AI_HOSTS: "[::808:808]" });
    expect(
      assertSafeExternalUrl("https://[::8.8.8.8]/v1/embeddings", publicIpv4CompatHosts).hostname,
    ).toBe("[::808:808]");
  });

  it("blocks http://, credentials, non-443 ports, local names, private/reserved IPv4, IPv6, and non-allowlisted hosts", () => {
    const baseHosts = buildAllowedAiHosts({});
    // Even if someone tried putting private hosts into ALLOWED_AI_HOSTS, local/private checks still block them
    const poisonedHosts = buildAllowedAiHosts({
      ALLOWED_AI_HOSTS:
        "localhost,sub.localhost,svc.local,meta.internal,127.0.0.1,169.254.169.254,10.0.0.1,192.168.1.1,172.16.0.1,100.64.0.1,0.0.0.0,[::1],[::],[fe80::1],[fc00::1],[fd00::1],[::ffff:127.0.0.1],[::ffff:7f00:1],[::127.0.0.1],[::10.0.0.1],[::169.254.169.254],[::192.168.1.1],[::172.16.0.1],[::0.0.0.5],[::224.0.0.1],[64:ff9b::127.0.0.1],[64:ff9b::8.8.8.8],[ff00::1],[ff02::1]",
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
      "https://[::127.0.0.1]/v1/chat/completions",
      "https://[::10.0.0.1]/v1/chat/completions",
      "https://[::169.254.169.254]/v1/chat/completions",
      "https://[::192.168.1.1]/v1/chat/completions",
      "https://[::172.16.0.1]/v1/chat/completions",
      "https://[::0.0.0.5]/v1/chat/completions",
      "https://[::224.0.0.1]/v1/chat/completions",
      "https://[64:ff9b::127.0.0.1]/v1/chat/completions",
      "https://[64:ff9b::8.8.8.8]/v1/chat/completions",
      "https://[ff00::1]/v1/chat/completions",
      "https://[ff02::1]/v1/chat/completions",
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
        if (
          badUrl.includes("[::127.") ||
          badUrl.includes("[::10.") ||
          badUrl.includes("[64:ff9b::") ||
          badUrl.includes("[ff0")
        ) {
          expect((err as AIProviderError).message).toContain(
            "Blocked private/reserved IPv6 address",
          );
        }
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

  it("wraps fetch transport errors in redacted AIProviderError and rethrows AIProviderError as-is", async () => {
    const hosts = buildAllowedAiHosts({});
    const syntheticBearer = ["supersecret", "bearer", "value"].join("-");
    const originalErr = new TypeError(`connect failed Bearer ${syntheticBearer}`);
    const failingFetch = vi.fn<typeof fetch>(async () => {
      throw originalErr;
    });

    let caught: unknown;
    try {
      await safeFetch(
        "https://api.openai.com/v1/embeddings",
        { method: "POST" },
        hosts,
        failingFetch,
        "openai",
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AIProviderError);
    expect(caught).toMatchObject({
      code: "provider_request_failed",
      provider: "openai",
    });
    expect((caught as AIProviderError).cause).toBe(originalErr);
    expect((caught as AIProviderError).message).not.toContain(syntheticBearer);
    expect((caught as AIProviderError).message).toContain("[REDACTED]");

    const providerErr = new AIProviderError("ssrf_blocked", "openai", "already classified");
    const classifiedFetch = vi.fn<typeof fetch>(async () => {
      throw providerErr;
    });
    await expect(
      safeFetch(
        "https://api.openai.com/v1/embeddings",
        { method: "POST" },
        hosts,
        classifiedFetch,
        "openai",
      ),
    ).rejects.toBe(providerErr);
  });

  it("enforces request timeout and combines caller AbortSignal in safeFetch", async () => {
    const hosts = buildAllowedAiHosts({});
    const hangingFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("Expected AbortSignal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason ?? new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(signal.reason ?? new Error("aborted"));
        });
      });
    });

    await expect(
      safeFetch(
        "https://api.openai.com/v1/embeddings",
        { method: "POST" },
        hosts,
        hangingFetch,
        "openai",
        25,
      ),
    ).rejects.toMatchObject({
      code: "provider_request_failed",
      provider: "openai",
    });

    const callerController = new AbortController();
    callerController.abort(new Error("caller_cancelled"));
    await expect(
      safeFetch(
        "https://api.openai.com/v1/embeddings",
        { method: "POST", signal: callerController.signal },
        hosts,
        hangingFetch,
        "openai",
        5000,
      ),
    ).rejects.toMatchObject({
      code: "provider_request_failed",
      provider: "openai",
      message: expect.stringContaining("caller_cancelled"),
    });
  });

  it("enforces streaming and Content-Length response body byte caps in src/lib/http", async () => {
    const okRes = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    expect(await readResponseJsonWithLimit<{ ok: boolean }>(okRes, 1024)).toEqual({ ok: true });

    const headerTooLarge = new Response("small", {
      status: 200,
      headers: { "Content-Length": "99999" },
    });
    await expect(readResponseTextWithLimit(headerTooLarge, 64)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );

    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(40)));
        controller.enqueue(new TextEncoder().encode("b".repeat(40)));
        controller.close();
      },
    });
    await expect(
      readResponseTextWithLimit(new Response(chunkedStream, { status: 200 }), 64),
    ).rejects.toBeInstanceOf(ResponseBodyTooLargeError);

    const cappedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(40)));
        controller.enqueue(new TextEncoder().encode("y".repeat(40)));
        controller.close();
      },
    });
    const wrapped = limitResponseBody(new Response(cappedStream, { status: 200 }), 64);
    await expect(wrapped.text()).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
  });
});
