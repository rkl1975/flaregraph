import { lookup } from "node:dns/promises";
import { redactText } from "../observability/redact";
import type { AppEnv } from "../types/env";
import { AIProviderError } from "./errors";

export const DEFAULT_ALLOWED_AI_HOSTS = [
  "generativelanguage.googleapis.com",
  "api.openai.com",
  "api.typesafe.ai",
] as const;

export const DEFAULT_AI_FETCH_TIMEOUT_MS = 30_000;

export function buildAllowedAiHosts(
  env: Pick<Partial<AppEnv>, "ALLOWED_AI_HOSTS"> | { ALLOWED_AI_HOSTS?: string },
): Set<string> {
  const hosts = new Set<string>(DEFAULT_ALLOWED_AI_HOSTS);
  const rawList = env.ALLOWED_AI_HOSTS ?? "";
  for (const part of rawList.split(",")) {
    const normalized = part.trim().toLowerCase().replace(/\.$/, "");
    if (normalized.length > 0) {
      hosts.add(normalized);
    }
  }
  return hosts;
}

function parseIPv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  const [o0, o1, o2, o3] = octets;
  if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) {
    return null;
  }
  return [o0, o1, o2, o3];
}

function isBlockedIPv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIPv6Hextets(rawInner: string): number[] | null {
  const zoneIdx = rawInner.indexOf("%");
  const addr = zoneIdx >= 0 ? rawInner.slice(0, zoneIdx) : rawInner;
  if (!addr) {
    return null;
  }

  let working = addr;
  let trailingHextets: number[] = [];

  if (working.includes(".")) {
    const lastColon = working.lastIndexOf(":");
    if (lastColon < 0) {
      return null;
    }
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIPv4Octets(ipv4Part);
    if (!octets) {
      return null;
    }
    trailingHextets = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    working = addr.slice(0, lastColon);
    if (working.endsWith(":")) {
      // e.g., "::127.0.0.1" -> working was ":"
      working = `${working}:`;
    }
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") {
      return [];
    }
    const groups = segment.split(":");
    const result: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
        return null;
      }
      result.push(Number.parseInt(g, 16));
    }
    return result;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0] ?? "");
    const right = parseSegment(doubleColonParts[1] ?? "");
    if (!left || !right) {
      return null;
    }
    const missing = 8 - (left.length + right.length + trailingHextets.length);
    if (missing < 0) {
      return null;
    }
    return [...left, ...new Array<number>(missing).fill(0), ...right, ...trailingHextets];
  }

  const full = parseSegment(working);
  if (!full) {
    return null;
  }
  const combined = [...full, ...trailingHextets];
  return combined.length === 8 ? combined : null;
}

function isBlockedIPv6(innerHost: string): boolean {
  const hextets = parseIPv6Hextets(innerHost);
  if (!hextets) {
    return true;
  }

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  if (
    h0 === undefined ||
    h1 === undefined ||
    h2 === undefined ||
    h3 === undefined ||
    h4 === undefined ||
    h5 === undefined ||
    h6 === undefined ||
    h7 === undefined
  ) {
    return true;
  }

  // :: (unspecified)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 0
  ) {
    return true;
  }

  // ::1 (loopback)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 1
  ) {
    return true;
  }

  // fc00::/7 (Unique Local Addresses: fc00:: - fdff::)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-Local Addresses: fe80:: - febf::)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 addresses, dotted or hex)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return true;
  }

  // ::/96 (IPv4-compatible IPv6 addresses with private/reserved IPv4 tail)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    const octets: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    ];
    if (isBlockedIPv4(octets)) {
      return true;
    }
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function assertSafeExternalUrl(
  rawUrl: string,
  allowlistedHosts: Set<string>,
  provider = "ssrf",
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AIProviderError("ssrf_blocked", provider, "Invalid external AI URL");
  }

  if (parsed.protocol !== "https:") {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `Blocked non-HTTPS protocol '${parsed.protocol}'`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      "Blocked URL containing embedded credentials",
    );
  }

  if (parsed.port !== "" && parsed.port !== "443") {
    throw new AIProviderError("ssrf_blocked", provider, `Blocked non-443 port '${parsed.port}'`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    throw new AIProviderError("ssrf_blocked", provider, "Blocked URL with empty hostname");
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `Blocked local/internal hostname '${hostname}'`,
    );
  }

  const ipv4Octets = parseIPv4Octets(hostname);
  if (ipv4Octets && isBlockedIPv4(ipv4Octets)) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `Blocked private/reserved IPv4 address '${hostname}'`,
    );
  }

  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const inner = hostname.slice(1, -1);
    if (isBlockedIPv6(inner)) {
      throw new AIProviderError(
        "ssrf_blocked",
        provider,
        `Blocked private/reserved IPv6 address '${hostname}'`,
      );
    }
  }

  const normalizedAllowlist = new Set<string>();
  for (const allowed of allowlistedHosts) {
    normalizedAllowlist.add(allowed.trim().toLowerCase().replace(/\.$/, ""));
  }

  if (!normalizedAllowlist.has(hostname)) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `Host '${hostname}' is not in ALLOWED_AI_HOSTS`,
    );
  }

  return parsed;
}

/** Resolves a hostname to its A/AAAA address literals. */
export type HostResolver = (hostname: string) => Promise<string[]>;

/** Platform DNS lookup (`node:dns/promises` under `nodejs_compat` in Workers, native in Node). */
const resolveHostAddresses: HostResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

function isBlockedResolvedAddress(address: string): boolean {
  if (address.includes(":")) {
    return isBlockedIPv6(address);
  }
  const octets = parseIPv4Octets(address);
  return octets === null || isBlockedIPv4(octets);
}

function isIpLiteralHostname(hostname: string): boolean {
  return parseIPv4Octets(hostname) !== null || hostname.startsWith("[");
}

const DEFAULT_ALLOWED_AI_HOST_SET: ReadonlySet<string> = new Set(DEFAULT_ALLOWED_AI_HOSTS);

/**
 * Rejects operator-allowlisted custom AI hosts whose DNS resolves to private or
 * reserved addresses, failing closed when resolution fails (SEC-019). Built-in
 * provider hosts are trusted and IP literals are already validated by
 * `assertSafeExternalUrl`. Workers cannot pin the resolved IP for the subsequent
 * fetch, so custom hosts remain trusted infrastructure against DNS rebinding.
 */
async function assertResolvedHostSafe(
  hostname: string,
  resolveHost: HostResolver,
  provider = "ssrf",
): Promise<void> {
  if (DEFAULT_ALLOWED_AI_HOST_SET.has(hostname) || isIpLiteralHostname(hostname)) {
    return;
  }

  let addresses: string[];
  try {
    addresses = await resolveHost(hostname);
  } catch (err) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `DNS resolution failed for custom AI host '${hostname}'`,
      undefined,
      { cause: err },
    );
  }

  if (addresses.length === 0) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `DNS resolution returned no addresses for custom AI host '${hostname}'`,
    );
  }
  const blocked = addresses.find(isBlockedResolvedAddress);
  if (blocked !== undefined) {
    throw new AIProviderError(
      "ssrf_blocked",
      provider,
      `Custom AI host '${hostname}' resolved to private/reserved address '${blocked}'`,
    );
  }
}

/**
 * DNS validation of custom hosts runs with the platform resolver whenever the
 * platform `fetch` is used, or with `resolveHost` when one is injected. Injected
 * test `fetchImpl` mocks without a resolver never reach the network or DNS.
 */
export async function safeFetch(
  url: string | URL,
  init: RequestInit | undefined,
  allowlistedHosts: Set<string>,
  fetchImpl: typeof fetch = fetch,
  provider = "ssrf",
  timeoutMs = DEFAULT_AI_FETCH_TIMEOUT_MS,
  resolveHost?: HostResolver,
): Promise<Response> {
  const safeUrl = assertSafeExternalUrl(
    typeof url === "string" ? url : url.toString(),
    allowlistedHosts,
    provider,
  );
  const hostResolver =
    resolveHost ?? (fetchImpl === globalThis.fetch ? resolveHostAddresses : undefined);
  if (hostResolver) {
    await assertResolvedHostSafe(
      safeUrl.hostname.toLowerCase().replace(/\.$/, ""),
      hostResolver,
      provider,
    );
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(safeUrl.toString(), {
      ...init,
      redirect: "manual",
      signal,
    });
  } catch (err) {
    if (err instanceof AIProviderError) {
      throw err;
    }
    throw new AIProviderError(
      "provider_request_failed",
      provider,
      redactText(
        `External request to '${safeUrl.hostname}' failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
      undefined,
      { cause: err },
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw new AIProviderError(
      "ssrf_redirect_blocked",
      provider,
      `Blocked HTTP ${response.status} redirect from '${safeUrl.hostname}'`,
      response.status,
    );
  }

  return response;
}
