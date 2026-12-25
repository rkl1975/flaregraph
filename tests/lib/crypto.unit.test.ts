import { describe, expect, it } from "vitest";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  hmacSha256Bytes,
  hmacSha256Hex,
  sha256Bytes,
  sha256Hex,
  timingSafeEqualBytes,
} from "../../src/lib/crypto";

describe("src/lib/crypto", () => {
  it("round-trips bytesToHex and hexToBytes and rejects invalid hex", () => {
    const sample = new Uint8Array([0x00, 0x0f, 0x1a, 0x7f, 0x80, 0xff]);
    const encoded = bytesToHex(sample);
    expect(encoded).toBe("000f1a7f80ff");

    const decoded: Uint8Array<ArrayBuffer> = hexToBytes(encoded.toUpperCase());
    expect(decoded.buffer).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(decoded)).toEqual(Array.from(sample));
    expect(hexToBytes("").byteLength).toBe(0);

    expect(() => hexToBytes("abc")).toThrow("Invalid hex string");
    expect(() => hexToBytes("zz")).toThrow("Invalid hex string");
  });

  it("round-trips bytesToBase64Url and base64UrlToBytes with strict validation", () => {
    for (const input of [
      new Uint8Array([0xfb, 0xff, 0xef]),
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([42]),
      new Uint8Array([10, 20]),
    ]) {
      const encoded = bytesToBase64Url(input);
      expect(encoded).not.toMatch(/[+/=]/);
      const decoded: Uint8Array<ArrayBuffer> = base64UrlToBytes(encoded);
      expect(decoded.buffer).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(decoded)).toEqual(Array.from(input));
    }

    expect(() => base64UrlToBytes("")).toThrow();
    expect(() => base64UrlToBytes("a")).toThrow();
    expect(() => base64UrlToBytes("abcde")).toThrow();
    expect(() => base64UrlToBytes("ab==")).toThrow();
    expect(() => base64UrlToBytes("ab+c")).toThrow();
    expect(() => base64UrlToBytes("ab/c")).toThrow();
    expect(() => base64UrlToBytes("ab c")).toThrow();
    expect(() => base64UrlToBytes("ab\nc")).toThrow();
    // Reject non-canonical trailing padding bits
    expect(() => base64UrlToBytes("AB")).toThrow("Non-canonical base64url string");
    expect(() => base64UrlToBytes("AR")).toThrow("Non-canonical base64url string");
    expect(() => base64UrlToBytes("AAB")).toThrow("Non-canonical base64url string");
    expect(Array.from(base64UrlToBytes("AA"))).toEqual([0]);
    expect(Array.from(base64UrlToBytes("AQ"))).toEqual([1]);
    expect(Array.from(base64UrlToBytes("AAA"))).toEqual([0, 0]);
  });

  it("returns Uint8Array<ArrayBuffer> usable with crypto.subtle.verify", async () => {
    const hmacInput = "unit-" + "test-hmac";
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(hmacInput),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    const payload = new TextEncoder().encode("flaregraph");
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, payload));
    const encodedSig = bytesToBase64Url(sig);
    const decodedSig: Uint8Array<ArrayBuffer> = base64UrlToBytes(encodedSig);

    const valid = await crypto.subtle.verify("HMAC", cryptoKey, decodedSig, payload);
    expect(valid).toBe(true);
  });

  it("computes deterministic SHA-256 digests", async () => {
    const digest: Uint8Array<ArrayBuffer> = await sha256Bytes("abc");
    expect(digest.buffer).toBeInstanceOf(ArrayBuffer);
    expect(digest.byteLength).toBe(32);

    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("computes deterministic HMAC-SHA256 digests and throws plain Error on empty secret", async () => {
    // RFC 4231 test case 2
    const hmacVal = "Je" + "fe";
    const mac: Uint8Array<ArrayBuffer> = await hmacSha256Bytes(
      hmacVal,
      "what do ya want for nothing?",
    );
    expect(mac.buffer).toBeInstanceOf(ArrayBuffer);
    expect(mac.byteLength).toBe(32);
    expect(await hmacSha256Hex(hmacVal, "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );

    await expect(hmacSha256Bytes("", "msg")).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.constructor === Error &&
        err.message === "HMAC secret is not configured"
      );
    });
    await expect(hmacSha256Hex("", "msg")).rejects.toThrow("HMAC secret is not configured");
  });

  it("compares byte arrays accurately with timingSafeEqualBytes", () => {
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});
