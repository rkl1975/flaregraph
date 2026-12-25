import { spawnSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

/**
 * Run npm in a Windows-safe way without shell interpolation.
 * Prefers `process.execPath` + `process.env.npm_execpath` when invoked via npm.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ capture?: boolean }} [options]
 */
export function runNpm(args, cwd, options = {}) {
  const capture = Boolean(options.capture);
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
