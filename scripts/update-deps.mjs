#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs, planUpdates, syncAllowScripts } from "./lib/deps-planner.mjs";
import { runNpm } from "./lib/node-cli.mjs";

const USAGE = `Usage: node scripts/update-deps.mjs [options]

Checks outdated direct dependencies in package.json and optionally applies updates.
By default, runs in dry-run mode and targets minor + patch updates only.

Options:
  --apply               Update package.json, refresh package-lock.json (--ignore-scripts), and verify
  --major               Include major version bumps (default: minor + patch only)
  --sync-allow-scripts  Explicitly update changed allowScripts pins and run npm rebuild after review
  --skip-verify         Skip post-update verification checks (only used with --apply)
  --json                Print dry-run update plan as JSON
  -h, --help            Show this help message
`;

function fetchOutdated(cwd) {
  const res = runNpm(["outdated", "--json"], cwd, { capture: true });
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

  if (opts.syncAllowScripts) {
    if (!fs.existsSync(lockPath)) {
      process.stderr.write("ERROR: package-lock.json is required for --sync-allow-scripts.\n");
      process.exit(1);
    }
    const lockfile = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    const { nextAllowScripts, changedPackages, unpinnedPackages } = syncAllowScripts(
      pkg.allowScripts,
      lockfile,
    );
    const pendingPins = [
      ...changedPackages.map((c) => `${c.name}@${c.to}`),
      ...unpinnedPackages.map((u) => `${u.name}@${u.version}`),
    ];
    const uniquePending = Array.from(new Set(pendingPins)).sort();
    const reviewedSet = new Set(opts.reviewedPins);
    if (opts.reviewedPins.length === 0) {
      process.stderr.write(
        "ERROR: --sync-allow-scripts requires explicit reviewed <name>@<version> pins " +
          `(pending: ${uniquePending.join(", ") || "none"}).\n`,
      );
      process.exit(1);
    }
    const pendingSet = new Set(uniquePending);
    const missing = uniquePending.filter((pin) => !reviewedSet.has(pin));
    const unexpected = opts.reviewedPins.filter((pin) => !pendingSet.has(pin));
    if (missing.length > 0 || unexpected.length > 0) {
      process.stderr.write(
        `ERROR: Reviewed allowScripts pins do not match package-lock.json ` +
          `(missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}).\n`,
      );
      process.exit(1);
    }
    const updatedAllowScripts = { ...(nextAllowScripts ?? {}) };
    for (const u of unpinnedPackages) {
      updatedAllowScripts[`${u.name}@${u.version}`] = true;
    }
    pkg.allowScripts = updatedAllowScripts;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
    const names = Array.from(
      new Set([...changedPackages.map((c) => c.name), ...unpinnedPackages.map((u) => u.name)]),
    );
    process.stdout.write(`\n==> Synced allowScripts (${uniquePending.join(", ")})\n`);
    process.stdout.write(`==> npm rebuild ${names.join(" ")}\n`);
    const rebuildRes = runNpm(["rebuild", ...names], rootDir);
    if (rebuildRes.status !== 0) {
      process.exit(rebuildRes.status ?? 1);
    }
    if (opts.skipVerify) {
      process.stdout.write("\nSkipped verification (--skip-verify).\n");
      process.exit(0);
    }
    for (const cmdArgs of [
      ["run", "typecheck"],
      ["run", "lint"],
      ["run", "types:check"],
      ["run", "invariants"],
      ["run", "invariants:test"],
      ["run", "test:unit"],
      ["run", "check:licenses"],
      ["audit", "--audit-level=high"],
    ]) {
      process.stdout.write(`\n==> npm ${cmdArgs.join(" ")}\n`);
      const res = runNpm(cmdArgs, rootDir);
      if (res.status !== 0) {
        process.exit(res.status ?? 1);
      }
    }
    process.stdout.write("\nAllowScripts sync and verification complete.\n");
    process.exit(0);
  }

  const outdated = fetchOutdated(rootDir);
  const plan = planUpdates(pkg, outdated, { includeMajor: opts.major });

  if (opts.json && !opts.apply) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    process.exit(0);
  }

  process.stdout.write(formatReport(plan, opts));

  if (!opts.apply) {
    process.exit(0);
  }

  const hasEligible = plan.eligible.length > 0;
  if (hasEligible) {
    for (const item of plan.eligible) {
      pkg[item.section][item.name] = item.nextRange;
    }
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");

    process.stdout.write("\n==> npm install --ignore-scripts\n");
    const installRes = runNpm(["install", "--ignore-scripts"], rootDir);
    if (installRes.status !== 0) {
      process.exit(installRes.status ?? 1);
    }
  }

  let syncedAllowScripts = false;
  if (pkg.allowScripts && fs.existsSync(lockPath)) {
    const lockfile = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    const { changedPackages, unpinnedPackages } = syncAllowScripts(pkg.allowScripts, lockfile);
    if (changedPackages.length > 0 || unpinnedPackages.length > 0) {
      const pendingPins = Array.from(
        new Set([
          ...changedPackages.map((c) => `${c.name}@${c.to}`),
          ...unpinnedPackages.map((u) => `${u.name}@${u.version}`),
        ]),
      ).sort();
      const summary = [
        ...changedPackages.map((c) => `${c.name}: ${c.from} -> ${c.to}`),
        ...unpinnedPackages.map((u) => `${u.path}: ${u.name}@${u.version} (unpinned)`),
      ].join(", ");
      process.stderr.write(
        `\nERROR: allowScripts pins need review before running lifecycle scripts (${summary}).\n` +
          `Review the updated packages, then re-run: node scripts/update-deps.mjs --apply --sync-allow-scripts ${pendingPins.join(" ")}\n`,
      );
      process.exit(1);
    }
    syncedAllowScripts = false;
  }

  if (!hasEligible && !syncedAllowScripts) {
    process.exit(0);
  }

  if (opts.skipVerify) {
    process.stdout.write("\nSkipped verification (--skip-verify).\n");
    process.exit(0);
  }

  const verifyCommands = [
    ["run", "typecheck"],
    ["run", "lint"],
    ["run", "types:check"],
    ["run", "invariants"],
    ["run", "invariants:test"],
    ["run", "test:unit"],
    ["run", "check:licenses"],
    ["audit", "--audit-level=high"],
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
