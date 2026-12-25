export const MIN_NODE_VERSION = [24, 19, 0];

/**
 * Parse a Node.js version string (e.g. "v24.19.0" or "26.15.1-rc.1") into [major, minor, patch].
 * @param {string} version
 * @returns {[number, number, number] | null}
 */
export function parseNodeVersion(version) {
  if (typeof version !== "string") {
    return null;
  }
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Return true if the given Node.js version meets MIN_NODE_VERSION.
 * @param {string} version
 * @returns {boolean}
 */
export function isSupportedNodeVersion(version) {
  const parsed = parseNodeVersion(version);
  if (!parsed) {
    return false;
  }
  const [major, minor, patch] = parsed;
  const [minMajor, minMinor, minPatch] = MIN_NODE_VERSION;
  return (
    major > minMajor ||
    (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)))
  );
}
