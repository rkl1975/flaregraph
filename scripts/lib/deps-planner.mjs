/**
 * Parse CLI arguments into an options object.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    apply: false,
    major: false,
    skipVerify: false,
    syncAllowScripts: false,
    reviewedPins: [],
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
    } else if (arg === "--sync-allow-scripts") {
      opts.syncAllowScripts = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (!arg.startsWith("-") && opts.syncAllowScripts && arg.lastIndexOf("@") > 0) {
      opts.reviewedPins.push(arg);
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
 * Scan every `lockfile.packages` entry (including nested node_modules copies)
 * for `hasInstallScript: true` and compare against pinned `allowScripts` entries.
 * Returns `{ nextAllowScripts, changedPackages, unpinnedPackages }`.
 * @param {Record<string, boolean> | undefined} allowScripts
 * @param {Record<string, unknown>} lockfile
 */
export function syncAllowScripts(allowScripts, lockfile) {
  if (!allowScripts || typeof allowScripts !== "object") {
    return { nextAllowScripts: allowScripts, changedPackages: [], unpinnedPackages: [] };
  }
  const packages =
    lockfile && typeof lockfile.packages === "object" && lockfile.packages !== null
      ? lockfile.packages
      : {};

  const nextAllowScripts = {};
  const changedPackages = [];
  const unpinnedPackages = [];
  const seenPins = new Set();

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
      const nextKey = `${name}@${installedVersion}`;
      nextAllowScripts[nextKey] = allowed;
      if (allowed === true) {
        seenPins.add(nextKey);
        changedPackages.push({ name, from: version, to: installedVersion });
      }
    } else {
      nextAllowScripts[key] = allowed;
      if (allowed === true) {
        seenPins.add(key);
      }
    }
  }

  for (const [pkgPath, entry] of Object.entries(packages)) {
    if (!pkgPath || !entry || typeof entry !== "object") continue;
    if (entry.hasInstallScript !== true) continue;
    const version = typeof entry.version === "string" ? entry.version : null;
    if (!version) continue;
    const nmIdx = pkgPath.lastIndexOf("node_modules/");
    if (nmIdx < 0) continue;
    const name = pkgPath.slice(nmIdx + "node_modules/".length);
    const pin = `${name}@${version}`;
    if (allowScripts[pin] === true || nextAllowScripts[pin] === true || seenPins.has(pin)) {
      continue;
    }
    unpinnedPackages.push({ name, path: pkgPath, version });
  }

  return { nextAllowScripts, changedPackages, unpinnedPackages };
}
