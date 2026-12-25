export const MIN_NODE_VERSION: readonly [number, number, number];

export function parseNodeVersion(version: string): [number, number, number] | null;
export function isSupportedNodeVersion(version: string): boolean;
