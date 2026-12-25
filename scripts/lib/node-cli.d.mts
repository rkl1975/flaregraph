import type { SpawnSyncReturns } from "node:child_process";

export interface RunNpmOptions {
  capture?: boolean;
}

export function runNpm(
  args: string[],
  cwd: string,
  options?: RunNpmOptions,
): SpawnSyncReturns<string>;
