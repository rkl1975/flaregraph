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
    const { nextAllowScripts, changedPackages } = syncAllowScripts(pkg.allowScripts, lockfile);
    if (changedPackages.length > 0) {
      const summary = changedPackages.map((c) => `${c.name}: ${c.from} -> ${c.to}`).join(", ");
      if (!opts.syncAllowScripts) {
        process.stderr.write(
          `\nERROR: allowScripts pins need review before running lifecycle scripts (${summary}).\n` +
            "Review the updated packages, then re-run with --apply --sync-allow-scripts to update pins and rebuild.\n",
        );
        process.exit(1);
      }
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
      syncedAllowScripts = true;
    }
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
