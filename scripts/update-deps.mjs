#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const USAGE = `Usage: node scripts/update-deps.mjs [options]

Checks outdated direct dependencies in package.json and optionally applies updates.
By default, runs in dry-run mode and targets minor + patch updates only.

Options:
  --apply         Update package.json, refresh package-lock.json, sync allowScripts, and verify
  --major         Include major version bumps (default: minor + patch only)
  --skip-verify   Skip post-update verification checks (only used with --apply)
  --json          Print dry-run update plan as JSON
  -h, --help      Show this help message
`;

/**
 * Parse CLI arguments into an options object.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    apply: false,
    major: false,
    skipVerify: false,
    json: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--major") {
      opts.major = true;
    } else if (arg === "--skip-verify") {
      opts.skipVerify = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

/**
 * Parse a semver string (e.g. "1.2.3" or "^1.2.3-beta.1") into numeric parts.
 * @param {string | undefined} raw
 */
export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^[~^=v]+/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Classify the semver bump kind from `fromVersion` to `toVersion`.
 * @param {string} fromVersion
 * @param {string} toVersion
 * @returns {"major" | "minor" | "patch" | "none"}
 */
export function classifyUpdate(fromVersion, toVersion) {
  const from = parseSemver(fromVersion);
  const to = parseSemver(toVersion);
  if (!from || !to) return fromVersion === toVersion ? "none" : "patch";
  if (to.major > from.major) return "major";
  if (to.major === from.major && to.minor > from.minor) return "minor";
  if (to.major === from.major && to.minor === from.minor && to.patch > from.patch) {
    return "patch";
  }
  return "none";
}

/**
 * Extract the range prefix (e.g. "^" or "~") from a declared package.json range.
 * Defaults to "^".
 * @param {string} declaredRange
 */
export function extractRangePrefix(declaredRange) {
  const match = /^([~^])/.exec(declaredRange.trim());
  return match ? match[1] : "^";
}

/**
 * Build the update plan from package.json and `npm outdated --json` output.
 * @param {Record<string, unknown>} pkg
 * @param {Record<string, { current?: string, wanted?: string, latest?: string }>} outdated
 * @param {{ includeMajor?: boolean }} [options]
 */
export function planUpdates(pkg, outdated, options = {}) {
  const includeMajor = Boolean(options.includeMajor);
  const sections = ["dependencies", "devDependencies"];
  const eligible = [];
  const skippedMajor = [];

  for (const section of sections) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") continue;

    for (const [name, declaredRange] of Object.entries(deps)) {
      if (typeof declaredRange !== "string") continue;
      const info = outdated[name];
      if (!info || typeof info !== "object") continue;

      const current = info.current ?? declaredRange.replace(/^[~^=v]+/, "");
      const wanted = info.wanted ?? current;
      const latest = info.latest ?? wanted;
      const prefix = extractRangePrefix(declaredRange);

      const wantedBump = classifyUpdate(current, wanted);
      const latestBump = classifyUpdate(current, latest);

      if (includeMajor) {
        if (latestBump !== "none") {
          eligible.push({
            name,
            section,
            current,
            target: latest,
            bump: latestBump,
            declaredRange,
            nextRange: `${prefix}${latest}`,
          });
        }
        continue;
      }

      if (wantedBump !== "none" && wantedBump !== "major") {
        eligible.push({
          name,
          section,
          current,
          target: wanted,
          bump: wantedBump,
          declaredRange,
          nextRange: `${prefix}${wanted}`,
        });
      }

      if (latestBump === "major") {
        skippedMajor.push({
          name,
          section,
          current,
          latest,
          bump: "major",
        });
      }
    }
  }

  return { eligible, skippedMajor };
}

/**
 * Split an allowScripts key like "@scope/pkg@1.2.3" or "workerd@1.20261208.1"
 * into `{ name, version }`. Unpinned keys return `{ name: key, version: null }`.
 * @param {string} key
 */
export function splitAllowScriptsKey(key) {
  const atIdx = key.lastIndexOf("@");
  if (atIdx <= 0) return { name: key, version: null };
  return {
    name: key.slice(0, atIdx),
    version: key.slice(atIdx + 1),
  };
}

/**
 * Sync pinned `allowScripts` entries in `pkg` against installed versions in `lockfile`.
 * Returns `{ nextAllowScripts, changedPackages }`.
 * @param {Record<string, boolean> | undefined} allowScripts
 * @param {Record<string, unknown>} lockfile
 */
export function syncAllowScripts(allowScripts, lockfile) {
  if (!allowScripts || typeof allowScripts !== "object") {
    return { nextAllowScripts: allowScripts, changedPackages: [] };
  }
  const packages =
    lockfile && typeof lockfile.packages === "object" && lockfile.packages !== null
      ? lockfile.packages
      : {};

  const nextAllowScripts = {};
  const changedPackages = [];

  for (const [key, allowed] of Object.entries(allowScripts)) {
    const { name, version } = splitAllowScriptsKey(key);
    if (!version) {
      nextAllowScripts[key] = allowed;
      continue;
    }

    const entry = packages[`node_modules/${name}`];
    const installedVersion =
      entry && typeof entry === "object" && typeof entry.version === "string"
        ? entry.version
        : null;

    if (installedVersion && installedVersion !== version) {
      nextAllowScripts[`${name}@${installedVersion}`] = allowed;
      if (allowed) {
        changedPackages.push({ name, from: version, to: installedVersion });
      }
    } else {
      nextAllowScripts[key] = allowed;
    }
  }

  return { nextAllowScripts, changedPackages };
}

function runNpm(args, cwd, capture = false) {
  const npmExecPath = process.env.npm_execpath;
  const useNodeNpmCli =
    typeof npmExecPath === "string" && npmExecPath.length > 0 && fs.existsSync(npmExecPath);
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const spawnOpts = {
    cwd,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf-8",
    shell: false,
  };
  return useNodeNpmCli
    ? spawnSync(process.execPath, [npmExecPath, ...args], spawnOpts)
    : spawnSync(npmBin, args, spawnOpts);
}

function fetchOutdated(cwd) {
  const res = runNpm(["outdated", "--json"], cwd, true);
  if (res.error) {
    throw new Error(`Failed to execute npm outdated: ${res.error.message}`);
  }
  if (res.status !== 0 && res.status !== 1) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`npm outdated failed (exit ${res.status}): ${detail}`);
  }
  const stdout = (res.stdout || "").trim();
  if (!stdout) return {};
  return JSON.parse(stdout);
}

function formatReport(plan, opts) {
  const lines = [];
  if (plan.eligible.length === 0) {
    lines.push(
      opts.major
        ? "All direct dependencies are up to date."
        : "No minor or patch updates available for direct dependencies.",
    );
  } else {
    lines.push(
      opts.apply
        ? `Applying ${plan.eligible.length} update(s):`
        : `Available updates (${plan.eligible.length}):`,
    );
    for (const item of plan.eligible) {
      const tag = item.section === "devDependencies" ? "dev" : "prod";
      lines.push(
        `  - ${item.name} [${tag}, ${item.bump}]: ${item.current} -> ${item.target} (${item.nextRange})`,
      );
    }
  }

  if (plan.skippedMajor.length > 0) {
    lines.push("");
    lines.push(`Skipped major updates (${plan.skippedMajor.length}) (pass --major to include):`);
    for (const item of plan.skippedMajor) {
      const tag = item.section === "devDependencies" ? "dev" : "prod";
      lines.push(`  - ${item.name} [${tag}, major]: ${item.current} -> ${item.latest}`);
    }
  }

  if (!opts.apply && plan.eligible.length > 0) {
    lines.push("");
    lines.push("Dry-run only. Re-run with --apply (or `npm run deps:update`) to apply and verify.");
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const rootDir = path.resolve(import.meta.dirname, "..");
  const pkgPath = path.join(rootDir, "package.json");
  const lockPath = path.join(rootDir, "package-lock.json");

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
  const outdated = fetchOutdated(rootDir);
  const plan = planUpdates(pkg, outdated, { includeMajor: opts.major });

  if (opts.json && !opts.apply) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    process.exit(0);
  }

  process.stdout.write(formatReport(plan, opts));

  if (!opts.apply || plan.eligible.length === 0) {
    process.exit(0);
  }

  for (const item of plan.eligible) {
    pkg[item.section][item.name] = item.nextRange;
  }
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");

  process.stdout.write("\n==> npm install\n");
  const installRes = runNpm(["install"], rootDir);
  if (installRes.status !== 0) {
    process.exit(installRes.status ?? 1);
  }

  if (pkg.allowScripts && fs.existsSync(lockPath)) {
    const lockfile = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    const { nextAllowScripts, changedPackages } = syncAllowScripts(pkg.allowScripts, lockfile);
    if (changedPackages.length > 0) {
      pkg.allowScripts = nextAllowScripts;
      fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
      const names = changedPackages.map((c) => c.name);
      process.stdout.write(
        `\n==> Synced allowScripts (${changedPackages.map((c) => `${c.name}@${c.to}`).join(", ")})\n`,
      );
      process.stdout.write(`==> npm rebuild ${names.join(" ")}\n`);
      const rebuildRes = runNpm(["rebuild", ...names], rootDir);
      if (rebuildRes.status !== 0) {
        process.exit(rebuildRes.status ?? 1);
      }
    }
  }

  if (opts.skipVerify) {
    process.stdout.write("\nSkipped verification (--skip-verify).\n");
    process.exit(0);
  }

  const verifyCommands = [
    ["run", "typecheck"],
    ["run", "lint"],
    ["run", "types:check"],
    ["run", "invariants:test"],
    ["run", "test:unit"],
    ["run", "check:licenses"],
    ["audit", "--omit=dev"],
  ];

  for (const cmdArgs of verifyCommands) {
    process.stdout.write(`\n==> npm ${cmdArgs.join(" ")}\n`);
    const res = runNpm(cmdArgs, rootDir);
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }

  process.stdout.write("\nDependency update and verification complete.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
