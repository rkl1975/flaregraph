import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { isSupportedNodeVersion, parseNodeVersion } from "../../scripts/lib/node-version.mjs";
import {
  DEFAULT_EXPECTED_TLS_GROUP,
  evaluateTlsHandshake,
  type ProbeTlsConnectFn,
  parseCliArgs,
  probeTlsPqc,
} from "../../scripts/lib/tls-probe.mjs";

function makeFakeConnect(behavior: {
  protocol?: string | null;
  group?: string | null;
  cipher?: string | null;
  error?: Error;
  timeout?: boolean;
}): { connectImpl: ProbeTlsConnectFn; destroyed: () => boolean } {
  let wasDestroyed = false;

  const connectImpl: ProbeTlsConnectFn = (_options, onConnect) => {
    const emitter = new EventEmitter();
    let timeoutCb: (() => void) | undefined;
    const socket = {
      getProtocol: () => behavior.protocol ?? null,
      getEphemeralKeyInfo: () =>
        behavior.group ? { type: "TLSGroup", name: behavior.group } : null,
      getCipher: () => (behavior.cipher ? { name: behavior.cipher } : null),
      setTimeout: (_ms: number, cb: () => void) => {
        timeoutCb = cb;
      },
      once: (event: string, listener: (...args: unknown[]) => void) => {
        emitter.once(event, listener);
      },
      destroy: () => {
        wasDestroyed = true;
      },
    };

    queueMicrotask(() => {
      if (behavior.error) {
        emitter.emit("error", behavior.error);
      } else if (behavior.timeout) {
        timeoutCb?.();
      } else {
        onConnect();
      }
    });

    return socket;
  };

  return { connectImpl, destroyed: () => wasDestroyed };
}

describe("scripts/lib/tls-probe.mjs & node-version.mjs", () => {
  it("parses and enforces the Node >= 24.19.0 floor", () => {
    expect(parseNodeVersion("v24.19.0")).toEqual([24, 19, 0]);
    expect(parseNodeVersion("26.15.1-rc.1")).toEqual([26, 15, 1]);
    expect(parseNodeVersion("invalid")).toBeNull();

    expect(isSupportedNodeVersion("22.24.0")).toBe(false);
    expect(isSupportedNodeVersion("v24.18.9")).toBe(false);
    expect(isSupportedNodeVersion("24.19.0")).toBe(true);
    expect(isSupportedNodeVersion("v24.24.0")).toBe(true);
    expect(isSupportedNodeVersion("26.15.1")).toBe(true);
    expect(isSupportedNodeVersion("bad")).toBe(false);
  });

  it("parses CLI args and rejects missing or non-HTTPS URLs", () => {
    expect(parseCliArgs(["--url", "https://example.com"])).toEqual({
      url: "https://example.com/",
      expectedGroup: DEFAULT_EXPECTED_TLS_GROUP,
      reportOnly: false,
      timeoutMs: 10_000,
      help: false,
    });
    expect(
      parseCliArgs(["--expected-group=SecP256r1MLKEM768", "--report-only", "--timeout-ms=5000"], {
        WORKER_URL: "https://worker.example.com",
      }),
    ).toEqual({
      url: "https://worker.example.com/",
      expectedGroup: "SecP256r1MLKEM768",
      reportOnly: true,
      timeoutMs: 5000,
      help: false,
    });
    expect(parseCliArgs(["-h"]).help).toBe(true);

    expect(() => parseCliArgs([])).toThrow(/Target URL is required/);
    expect(() => parseCliArgs(["--url", "http://example.com"])).toThrow(/https:\/\//);
    expect(() => parseCliArgs(["--url", "https://example.com", "--timeout-ms", "0"])).toThrow(
      /positive integer/,
    );
    expect(() => parseCliArgs(["--bogus"])).toThrow(/Unknown option/);
  });

  it("evaluates TLS protocol and ephemeral key-exchange group strictly", () => {
    expect(
      evaluateTlsHandshake({
        protocol: "TLSv1.3",
        ephemeralKeyInfo: { type: "TLSGroup", name: "X25519MLKEM768" },
        cipher: { name: "TLS_AES_256_GCM_SHA384" },
      }),
    ).toEqual({
      ok: true,
      protocol: "TLSv1.3",
      group: "X25519MLKEM768",
      cipher: "TLS_AES_256_GCM_SHA384",
    });

    expect(
      evaluateTlsHandshake({
        protocol: "TLSv1.2",
        ephemeralKeyInfo: { name: "X25519MLKEM768" },
        cipher: null,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("TLSv1.3") });

    expect(
      evaluateTlsHandshake({
        protocol: "TLSv1.3",
        ephemeralKeyInfo: { type: "ECDH", name: "X25519" },
        cipher: { name: "TLS_AES_256_GCM_SHA384" },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("X25519MLKEM768") });
  });

  it("handles mocked pass, mismatch, timeout, and connection error cleanly", async () => {
    const pass = makeFakeConnect({
      protocol: "TLSv1.3",
      group: "X25519MLKEM768",
      cipher: "TLS_AES_256_GCM_SHA384",
    });
    expect(
      await probeTlsPqc({ url: "https://example.com", connectImpl: pass.connectImpl }),
    ).toMatchObject({ ok: true, host: "example.com", port: 443, group: "X25519MLKEM768" });
    expect(pass.destroyed()).toBe(true);

    const mismatch = makeFakeConnect({
      protocol: "TLSv1.3",
      group: "X25519",
      cipher: "TLS_AES_256_GCM_SHA384",
    });
    expect(
      await probeTlsPqc({ url: "https://example.com", connectImpl: mismatch.connectImpl }),
    ).toMatchObject({ ok: false, group: "X25519" });
    expect(mismatch.destroyed()).toBe(true);

    const timedOut = makeFakeConnect({ timeout: true });
    expect(
      await probeTlsPqc({
        url: "https://example.com",
        timeoutMs: 25,
        connectImpl: timedOut.connectImpl,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("timed out") });
    expect(timedOut.destroyed()).toBe(true);

    const errored = makeFakeConnect({ error: new Error("ECONNRESET") });
    expect(
      await probeTlsPqc({ url: "https://example.com", connectImpl: errored.connectImpl }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("ECONNRESET") });
    expect(errored.destroyed()).toBe(true);
  });
});
