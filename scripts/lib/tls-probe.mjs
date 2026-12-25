import process from "node:process";
import tls from "node:tls";

export const DEFAULT_EXPECTED_TLS_GROUP = "X25519MLKEM768";
const DEFAULT_TIMEOUT_MS = 10_000;

export function parseCliArgs(argv, env = process.env) {
  let url = env.WORKER_URL ?? "";
  let expectedGroup = DEFAULT_EXPECTED_TLS_GROUP;
  let reportOnly = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--report-only") {
      reportOnly = true;
    } else if (arg === "--url") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--url requires an argument");
      }
      url = next;
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else if (arg === "--expected-group") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--expected-group requires an argument");
      }
      expectedGroup = next;
    } else if (arg.startsWith("--expected-group=")) {
      expectedGroup = arg.slice("--expected-group=".length);
    } else if (arg === "--timeout-ms") {
      const next = argv[++i];
      const parsed = Number(next);
      if (!next || !Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`--timeout-ms must be a positive integer (got: ${next ?? ""})`);
      }
      timeoutMs = parsed;
    } else if (arg.startsWith("--timeout-ms=")) {
      const raw = arg.slice("--timeout-ms=".length);
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`--timeout-ms must be a positive integer (got: ${raw})`);
      }
      timeoutMs = parsed;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!url) {
      url = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (help) {
    return { url, expectedGroup, reportOnly, timeoutMs, help: true };
  }

  if (!url) {
    throw new Error("Target URL is required (via --url, positional arg, or WORKER_URL)");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Target URL must use https:// (got: ${url})`);
  }

  if (!expectedGroup.trim()) {
    throw new Error("--expected-group must be a non-empty string");
  }

  return {
    url: parsedUrl.toString(),
    expectedGroup: expectedGroup.trim(),
    reportOnly,
    timeoutMs,
    help: false,
  };
}

export function evaluateTlsHandshake(info, options = {}) {
  const expectedGroup = options.expectedGroup ?? DEFAULT_EXPECTED_TLS_GROUP;
  const protocol = typeof info?.protocol === "string" ? info.protocol : null;
  const group =
    info?.ephemeralKeyInfo && typeof info.ephemeralKeyInfo.name === "string"
      ? info.ephemeralKeyInfo.name
      : null;
  const cipher = typeof info?.cipher?.name === "string" ? info.cipher.name : null;

  if (protocol !== "TLSv1.3") {
    return {
      ok: false,
      protocol,
      group,
      cipher,
      reason: `Expected TLSv1.3, negotiated ${protocol ?? "none"}`,
    };
  }
  if (group !== expectedGroup) {
    return {
      ok: false,
      protocol,
      group,
      cipher,
      reason: `Expected TLS group ${expectedGroup}, negotiated ${group ?? "none"}`,
    };
  }
  return { ok: true, protocol, group, cipher };
}

export function probeTlsPqc({
  url,
  expectedGroup = DEFAULT_EXPECTED_TLS_GROUP,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  connectImpl = tls.connect,
}) {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:") {
    return Promise.resolve({
      ok: false,
      host: parsedUrl.hostname,
      port: Number(parsedUrl.port || 443),
      protocol: null,
      group: null,
      cipher: null,
      reason: `Target URL must use https:// (got: ${url})`,
    });
  }

  const host = parsedUrl.hostname;
  const port = Number(parsedUrl.port || 443);

  return new Promise((resolve) => {
    let settled = false;
    let socket;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (socket && typeof socket.destroy === "function") {
        socket.destroy();
      }
      resolve({ host, port, ...result });
    };

    try {
      socket = connectImpl(
        {
          host,
          port,
          servername: host,
          minVersion: "TLSv1.3",
          rejectUnauthorized: true,
        },
        () => {
          const evaluated = evaluateTlsHandshake(
            {
              protocol: socket.getProtocol?.() ?? null,
              ephemeralKeyInfo: socket.getEphemeralKeyInfo?.() ?? null,
              cipher: socket.getCipher?.() ?? null,
            },
            { expectedGroup },
          );
          finish(evaluated);
        },
      );

      if (typeof socket.setTimeout === "function") {
        socket.setTimeout(timeoutMs, () => {
          finish({
            ok: false,
            protocol: null,
            group: null,
            cipher: null,
            reason: `TLS handshake timed out after ${timeoutMs}ms`,
          });
        });
      }

      if (typeof socket.once === "function") {
        socket.once("error", (err) => {
          finish({
            ok: false,
            protocol: null,
            group: null,
            cipher: null,
            reason: `TLS connection error: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
      }
    } catch (err) {
      finish({
        ok: false,
        protocol: null,
        group: null,
        cipher: null,
        reason: `TLS connection error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}
