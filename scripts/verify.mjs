#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isSupportedNodeVersion } from "./probe-tls-pqc.mjs";

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(
    `Node.js ${process.versions.node} is too old (>= 24.19.0 required for OpenSSL 3.5+ hybrid PQC TLSGroup introspection).\n`,
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const isFast = args.includes("--fast");
const printPlan = args.includes("--print-plan");

let pkgPath = path.resolve(import.meta.dirname, "..", "package.json");
const pkgIdx = args.indexOf("--package-json");
if (pkgIdx !== -1 && args[pkgIdx + 1]) {
  pkgPath = path.resolve(args[pkgIdx + 1]);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts !== null ? pkg.scripts : {};

const staticSteps = ["typecheck", "lint", "types:check", "invariants", "invariants:test"];

const plan = isFast
  ? [...staticSteps, ...(Object.hasOwn(scripts, "test:unit") ? ["test:unit"] : [])]
  : [...staticSteps, "check:licenses", "test"];

if (printPlan) {
  process.stdout.write(`${JSON.stringify(plan)}\n`);
  process.exit(0);
}

const npmExecPath = process.env.npm_execpath;
const useNodeNpmCli =
  typeof npmExecPath === "string" && npmExecPath.length > 0 && fs.existsSync(npmExecPath);
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
const cwd = path.dirname(pkgPath);

for (const script of plan) {
  process.stdout.write(`\n==> npm run ${script}\n`);
  const res = useNodeNpmCli
    ? spawnSync(process.execPath, [npmExecPath, "run", script], {
        cwd,
        stdio: "inherit",
        shell: false,
      })
    : spawnSync(npmBin, ["run", script], {
        cwd,
        stdio: "inherit",
        shell: false,
      });
  if (res.error) {
    process.stderr.write(`Failed to execute npm run ${script}: ${res.error.message}\n`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
