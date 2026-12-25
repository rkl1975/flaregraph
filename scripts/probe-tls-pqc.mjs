#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { isSupportedNodeVersion, MIN_NODE_VERSION } from "./lib/node-version.mjs";
import { DEFAULT_EXPECTED_TLS_GROUP, parseCliArgs, probeTlsPqc } from "./lib/tls-probe.mjs";

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/probe-tls-pqc.mjs --url <https://...> [options]",
      "",
      "Options:",
      "  --url <url>               Target HTTPS URL (or WORKER_URL env var)",
      `  --expected-group <name>   Expected TLS key-exchange group (default: ${DEFAULT_EXPECTED_TLS_GROUP})`,
      "  --timeout-ms <ms>         Handshake timeout in ms (default: 10000)",
      "  --report-only             Print WARN and exit 0 on mismatch",
      "  -h, --help                Show this help message",
      "",
    ].join("\n"),
  );
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2), process.env);
  if (args.help) {
    printUsage();
    return;
  }

  if (!isSupportedNodeVersion(process.versions.node)) {
    process.stderr.write(
      `FAIL: Node.js ${process.versions.node} is too old (>= ${MIN_NODE_VERSION.join(".")} required for OpenSSL 3.5+ hybrid PQC TLSGroup introspection)\n`,
    );
    process.exitCode = 1;
    return;
  }

  const result = await probeTlsPqc({
    url: args.url,
    expectedGroup: args.expectedGroup,
    timeoutMs: args.timeoutMs,
  });

  if (result.ok) {
    process.stdout.write(
      `PASS: ${result.host}:${result.port} negotiated ${result.protocol} with ${result.group} (${result.cipher ?? "unknown"})\n`,
    );
    return;
  }

  const message = `${result.host}:${result.port} ${result.reason ?? "TLS probe failed"}\n`;
  if (args.reportOnly) {
    process.stderr.write(`WARN: ${message}`);
    return;
  }
  process.stderr.write(`FAIL: ${message}`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
