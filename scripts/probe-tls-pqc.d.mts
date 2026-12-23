export const MIN_NODE_VERSION: readonly [number, number, number];
export const DEFAULT_EXPECTED_TLS_GROUP: "X25519MLKEM768";

export interface ProbeTlsCliArgs {
  url: string;
  expectedGroup: string;
  reportOnly: boolean;
  timeoutMs: number;
  help: boolean;
}

export interface TlsHandshakeInfo {
  protocol: string | null;
  ephemeralKeyInfo: { type?: string; name?: string; size?: number } | null;
  cipher: { name?: string } | null;
}

export interface TlsHandshakeEvaluation {
  ok: boolean;
  protocol: string | null;
  group: string | null;
  cipher: string | null;
  reason?: string;
}

export interface TlsProbeResult extends TlsHandshakeEvaluation {
  host: string;
  port: number;
}

export interface ProbeTlsSocketLike {
  getProtocol?: () => string | null;
  getEphemeralKeyInfo?: () => { type?: string; name?: string; size?: number } | null;
  getCipher?: () => { name?: string } | null;
  setTimeout?: (timeoutMs: number, callback: () => void) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  destroy?: () => unknown;
}

export type ProbeTlsConnectFn = (
  options: {
    host: string;
    port: number;
    servername: string;
    minVersion: "TLSv1.3";
    rejectUnauthorized: true;
  },
  secureConnectListener: () => void,
) => ProbeTlsSocketLike;

export function parseNodeVersion(version: string): [number, number, number] | null;
export function isSupportedNodeVersion(version: string): boolean;
export function parseCliArgs(
  argv: string[],
  env?: Readonly<Record<string, string | undefined>>,
): ProbeTlsCliArgs;
export function evaluateTlsHandshake(
  info: TlsHandshakeInfo,
  options?: { expectedGroup?: string },
): TlsHandshakeEvaluation;
export function probeTlsPqc(options: {
  url: string;
  expectedGroup?: string;
  timeoutMs?: number;
  connectImpl?: ProbeTlsConnectFn;
}): Promise<TlsProbeResult>;
