export interface UpdateDepsOptions {
  apply: boolean;
  major: boolean;
  skipVerify: boolean;
  syncAllowScripts: boolean;
  reviewedPins: string[];
  json: boolean;
  help: boolean;
}

export interface UnpinnedInstallScript {
  name: string;
  path: string;
  version: string;
}

export interface SemverParts {
  major: number;
  minor: number;
  patch: number;
}

export type BumpKind = "major" | "minor" | "patch" | "none";

export interface OutdatedEntry {
  current?: string;
  wanted?: string;
  latest?: string;
}

export interface PlannedUpdate {
  name: string;
  section: "dependencies" | "devDependencies";
  current: string;
  target: string;
  bump: Exclude<BumpKind, "none">;
  declaredRange: string;
  nextRange: string;
}

export interface SkippedMajorUpdate {
  name: string;
  section: "dependencies" | "devDependencies";
  current: string;
  latest: string;
  bump: "major";
}

export interface UpdatePlan {
  eligible: PlannedUpdate[];
  skippedMajor: SkippedMajorUpdate[];
}

export interface AllowScriptsChange {
  name: string;
  from: string;
  to: string;
}

export function parseArgs(argv: string[]): UpdateDepsOptions;
export function parseSemver(raw: string | undefined): SemverParts | null;
export function classifyUpdate(fromVersion: string, toVersion: string): BumpKind;
export function extractRangePrefix(declaredRange: string): string;
export function planUpdates(
  pkg: Record<string, unknown>,
  outdated: Record<string, OutdatedEntry>,
  options?: { includeMajor?: boolean },
): UpdatePlan;
export function splitAllowScriptsKey(key: string): { name: string; version: string | null };
export function syncAllowScripts(
  allowScripts: Record<string, boolean> | undefined,
  lockfile: Record<string, unknown>,
): {
  nextAllowScripts: Record<string, boolean> | undefined;
  changedPackages: AllowScriptsChange[];
  unpinnedPackages: UnpinnedInstallScript[];
};
