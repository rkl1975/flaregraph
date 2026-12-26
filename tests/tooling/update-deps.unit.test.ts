import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyUpdate,
  extractRangePrefix,
  parseArgs,
  parseSemver,
  planUpdates,
  splitAllowScriptsKey,
  syncAllowScripts,
} from "../../scripts/lib/deps-planner.mjs";

describe("scripts/lib/deps-planner.mjs", () => {
  it("parses CLI flags and rejects unknown arguments", () => {
    expect(parseArgs([])).toEqual({
      apply: false,
      major: false,
      skipVerify: false,
      syncAllowScripts: false,
      reviewedPins: [],
      json: false,
      help: false,
    });
    expect(
      parseArgs([
        "--apply",
        "--major",
        "--skip-verify",
        "--sync-allow-scripts",
        "workerd@1.20261215.0",
        "--json",
      ]),
    ).toEqual({
      apply: true,
      major: true,
      skipVerify: true,
      syncAllowScripts: true,
      reviewedPins: ["workerd@1.20261215.0"],
      json: true,
      help: false,
    });
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });

  it("uses --ignore-scripts, gates allowScripts sync on explicit pins without re-installing, and audits all dependencies in update-deps.mjs", () => {
    const scriptSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../scripts/update-deps.mjs"),
      "utf-8",
    );
    expect(scriptSource).toContain('["install", "--ignore-scripts"]');
    expect(scriptSource).toContain("if (opts.syncAllowScripts)");
    expect(scriptSource).toContain("if (!hasEligible && !syncedAllowScripts)");
    expect(scriptSource).toContain('["audit", "--audit-level=high"]');
    expect(scriptSource).not.toContain("--omit=dev");
  });

  it("parses semver and classifies major, minor, patch, and none", () => {
    expect(parseSemver("^5.0.1")).toEqual({ major: 5, minor: 0, patch: 1 });
    expect(parseSemver("~1.2.3-beta.1")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("latest")).toBeNull();

    expect(classifyUpdate("4.13.23", "5.0.1")).toBe("major");
    expect(classifyUpdate("1.10.3", "1.11.3")).toBe("minor");
    expect(classifyUpdate("26.6.11", "26.6.12")).toBe("patch");
    expect(classifyUpdate("5.0.1", "5.0.1")).toBe("none");
  });

  it("extracts range prefix and defaults to ^", () => {
    expect(extractRangePrefix("^4.173.1")).toBe("^");
    expect(extractRangePrefix("~1.2.3")).toBe("~");
    expect(extractRangePrefix("1.2.3")).toBe("^");
  });

  it("plans minor/patch updates by default and skips major bumps unless --major is set", () => {
    const pkg = {
      dependencies: {
        hono: "^4.13.23",
        zod: "^4.6.7",
      },
      devDependencies: {
        wrangler: "^4.171.0",
        "@types/node": "~26.6.11",
      },
    };
    const outdated = {
      hono: { current: "4.13.23", wanted: "4.13.24", latest: "5.0.1" },
      wrangler: { current: "4.171.0", wanted: "4.173.1", latest: "4.173.1" },
      "@types/node": { current: "26.6.11", wanted: "26.6.12", latest: "26.6.12" },
      "transitive-pkg": { current: "1.0.0", wanted: "1.1.0", latest: "2.0.0" },
    };

    const defaultPlan = planUpdates(pkg, outdated, { includeMajor: false });
    expect(defaultPlan.eligible).toEqual([
      {
        name: "hono",
        section: "dependencies",
        current: "4.13.23",
        target: "4.13.24",
        bump: "patch",
        declaredRange: "^4.13.23",
        nextRange: "^4.13.24",
      },
      {
        name: "wrangler",
        section: "devDependencies",
        current: "4.171.0",
        target: "4.173.1",
        bump: "minor",
        declaredRange: "^4.171.0",
        nextRange: "^4.173.1",
      },
      {
        name: "@types/node",
        section: "devDependencies",
        current: "26.6.11",
        target: "26.6.12",
        bump: "patch",
        declaredRange: "~26.6.11",
        nextRange: "~26.6.12",
      },
    ]);
    expect(defaultPlan.skippedMajor).toEqual([
      {
        name: "hono",
        section: "dependencies",
        current: "4.13.23",
        latest: "5.0.1",
        bump: "major",
      },
    ]);

    const majorPlan = planUpdates(pkg, outdated, { includeMajor: true });
    expect(majorPlan.skippedMajor).toEqual([]);
    expect(majorPlan.eligible[0]).toMatchObject({
      name: "hono",
      target: "5.0.1",
      bump: "major",
      nextRange: "^5.0.1",
    });
  });

  it("syncs pinned allowScripts versions from package-lock.json and preserves scoped/unpinned keys", () => {
    expect(splitAllowScriptsKey("@scope/pkg@1.2.3")).toEqual({
      name: "@scope/pkg",
      version: "1.2.3",
    });
    expect(splitAllowScriptsKey("workerd@1.20261208.1")).toEqual({
      name: "workerd",
      version: "1.20261208.1",
    });
    expect(splitAllowScriptsKey("esbuild")).toEqual({
      name: "esbuild",
      version: null,
    });

    const allowScripts = {
      "esbuild@0.28.2": true,
      "fsevents@2.3.3": true,
      "workerd@1.20261208.1": true,
    };
    const lockfile = {
      packages: {
        "node_modules/esbuild": { version: "0.28.2" },
        "node_modules/fsevents": { version: "2.3.3" },
        "node_modules/workerd": { version: "1.20261215.0" },
      },
    };

    const result = syncAllowScripts(allowScripts, lockfile);
    expect(result.nextAllowScripts).toEqual({
      "esbuild@0.28.2": true,
      "fsevents@2.3.3": true,
      "workerd@1.20261215.0": true,
    });
    expect(result.changedPackages).toEqual([
      { name: "workerd", from: "1.20261208.1", to: "1.20261215.0" },
    ]);
    expect(result.unpinnedPackages).toEqual([]);

    // Nested hasInstallScript copy evading top-level lookup is caught (SEC-022)
    const nestedLock = {
      packages: {
        "node_modules/esbuild": { version: "0.28.2", hasInstallScript: true },
        "node_modules/vite/node_modules/esbuild": { version: "0.28.9", hasInstallScript: true },
      },
    };
    const nestedResult = syncAllowScripts(allowScripts, nestedLock);
    expect(nestedResult.unpinnedPackages).toEqual([
      {
        name: "esbuild",
        path: "node_modules/vite/node_modules/esbuild",
        version: "0.28.9",
      },
    ]);

    // Explicit false pin in allowScripts must still be reported as unpinned when lockfile has hasInstallScript: true (SEC-022)
    const deniedResult = syncAllowScripts(
      { "esbuild@0.28.2": false },
      { packages: { "node_modules/esbuild": { version: "0.28.2", hasInstallScript: true } } },
    );
    expect(deniedResult.unpinnedPackages).toEqual([
      { name: "esbuild", path: "node_modules/esbuild", version: "0.28.2" },
    ]);
  });
});
