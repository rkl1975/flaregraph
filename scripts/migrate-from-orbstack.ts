import {
  type ImportEdgeRecord,
  ImportEdgeRecordSchema,
  type ImportEntityRecord,
  ImportEntityRecordSchema,
  type ImportEpisodeEntityRecord,
  ImportEpisodeEntityRecordSchema,
  type ImportEpisodeRecord,
  ImportEpisodeRecordSchema,
  type ImportRecordsInput,
  ImportRecordsSchema,
  MAX_IDENTIFIER_UTF8_BYTES,
  MAX_IMPORT_RECORDS,
} from "../src/schemas/graphiti";

export type MigrationSource = "neo4j" | "falkordb";
export type RawRecordKind = "episode" | "entity" | "episode_entity" | "edge";
export type ImportBatchKind = "episodes" | "entities" | "episode_entities" | "edges";

export const DEFAULT_GROUP_ID = "main";
export const DEFAULT_CHECKPOINT_PATH = "orbstack-export.jsonl";
export const DEFAULT_BATCH_SIZE = MAX_IMPORT_RECORDS;
export const DEFAULT_FALKORDB_GRAPH = "graphiti";
export const DEFAULT_DELAY_MS = 0;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_RETRY_BASE_MS = 1000;

const MAX_DELAY_MS = 60_000;
const MAX_RETRIES_LIMIT = 20;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

const utf8Encoder = new TextEncoder();

export class CliValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliValidationError";
  }
}

export interface CliOptions {
  source?: MigrationSource;
  uri?: string;
  target?: string;
  apiKey?: string;
  tenantId?: string;
  groupId: string;
  groupIdExplicit: boolean;
  checkpointPath: string;
  dryRun: boolean;
  resume: boolean;
  batchSize: number;
  delayMs: number;
  maxRetries: number;
  retryBaseMs: number;
  username?: string;
  password?: string;
  database?: string;
  graphName: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  help: boolean;
}

export interface NormalizeRecordContext {
  defaultGroupId?: string;
  nowIso?: string;
}

export type ExportedJsonlLine =
  | { kind: "episode"; record: ImportEpisodeRecord }
  | { kind: "entity"; record: ImportEntityRecord }
  | { kind: "episode_entity"; record: ImportEpisodeEntityRecord }
  | { kind: "edge"; record: ImportEdgeRecord };

export interface ExportedDataset {
  episodes: ImportEpisodeRecord[];
  entities: ImportEntityRecord[];
  episode_entities: ImportEpisodeEntityRecord[];
  edges: ImportEdgeRecord[];
}

export interface RecordCounts {
  episodes: number;
  entities: number;
  episode_entities: number;
  edges: number;
}

export interface ImportBatch {
  index: number;
  kind: ImportBatchKind;
  payload: ImportRecordsInput;
  recordCount: number;
}

export interface MigrationCheckpointState {
  version: 1;
  checkpoint_path: string;
  target?: string;
  tenant_id?: string;
  group_id: string;
  batch_size: number;
  total_batches: number;
  completed_batch_indices: number[];
  counts: RecordCounts;
  updated_at: string;
}

export interface CliStorage {
  exists(filePath: string): Promise<boolean>;
  readText(filePath: string): Promise<string>;
  writeText(filePath: string, content: string): Promise<void>;
}

export interface RawSourceExport {
  episodes: Record<string, unknown>[];
  entities: Record<string, unknown>[];
  episode_entities: Record<string, unknown>[];
  edges: Record<string, unknown>[];
}

export interface SourceDriverAdapter {
  exportAll(options: { groupId: string; groupIdExplicit: boolean }): Promise<RawSourceExport>;
}

export interface RunMigrationDeps {
  storage?: CliStorage;
  sourceFactory?: (options: CliOptions) => Promise<SourceDriverAdapter>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  nowIso?: () => string;
}

export interface RunMigrationResult {
  dryRun: boolean;
  resumed: boolean;
  checkpointPath: string;
  statePath: string;
  counts: RecordCounts;
  totalBatches: number;
  skippedBatches: number;
  uploadedBatches: number;
  uploadedRecords: number;
}

export const CLI_USAGE = `Usage: npx tsx scripts/migrate-from-orbstack.ts [options]

Options:
  --source <neo4j|falkordb>     Source database type (required unless --resume with existing JSONL)
  --uri <bolt://...|redis://...> Source connection URI
  --target <https://worker-url> Target FlareGraph Worker base URL (required unless --dry-run)
  --api-key <fg_...>            Admin/bootstrap API key (or env FLAREGRAPH_API_KEY)
  --tenant-id <id>              Target tenant_id (optional; required when using bootstrap token)
  --group-id <group>            Graph group_id (default: "main")
  --checkpoint <path.jsonl>     Local JSONL checkpoint file (default: "orbstack-export.jsonl")
  --dry-run                     Export/read JSONL and print counts without calling /v1/admin/import
  --resume                      Resume from <checkpoint>.state.json, skipping completed batches
  --batch-size <1..50>          Records per import request (default: 50, max: 50)
  --delay-ms <0..60000>         Delay between batch uploads in ms (default: 0)
  --max-retries <0..20>         Retries per batch on HTTP 429/502/503/504 or network errors (default: 5)
  --retry-base-ms <0..60000>    Base exponential backoff delay in ms (default: 1000)
  --username <user>             Neo4j username (or env NEO4J_USER)
  --password <pass>             Neo4j password (or env NEO4J_PASSWORD)
  --database <db>               Neo4j database name (or env NEO4J_DATABASE)
  --graph <name>                FalkorDB graph key name (default: "graphiti" or env FALKORDB_GRAPH)
  --help, -h                    Show this help message
`;

function assertUtf8MaxLength(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new CliValidationError(`${fieldName} must be a non-empty string`);
  }
  if (utf8Encoder.encode(trimmed).byteLength > MAX_IDENTIFIER_UTF8_BYTES) {
    throw new CliValidationError(
      `${fieldName} must not exceed ${MAX_IDENTIFIER_UTF8_BYTES} UTF-8 bytes`,
    );
  }
  return trimmed;
}

function validateHttpUrl(rawUrl: string, flagName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CliValidationError(`${flagName} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliValidationError(`${flagName} must use http:// or https://`);
  }
  return rawUrl.replace(/\/+$/, "");
}

function readNextArgValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new CliValidationError(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseNonNegativeIntBound(rawValue: string, flag: string, maxAllowed: number): number {
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliValidationError(`${flag} must be an integer between 0 and ${maxAllowed}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > maxAllowed) {
    throw new CliValidationError(`${flag} must be between 0 and ${maxAllowed}, got ${rawValue}`);
  }
  return parsed;
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Math.min(MAX_DELAY_MS, Math.max(0, seconds * 1000));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.min(MAX_DELAY_MS, Math.max(0, targetMs - nowMs));
  }
  return null;
}

export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = {},
): CliOptions {
  let source: MigrationSource | undefined;
  let uri: string | undefined;
  let target: string | undefined;
  let apiKey = (env.FLAREGRAPH_API_KEY ?? env.GRAPHITI_CF_API_KEY)?.trim() || undefined;
  let tenantId: string | undefined;
  let groupId = DEFAULT_GROUP_ID;
  let groupIdExplicit = false;
  let checkpointPath = DEFAULT_CHECKPOINT_PATH;
  let dryRun = false;
  let resume = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  let delayMs = DEFAULT_DELAY_MS;
  let maxRetries = DEFAULT_MAX_RETRIES;
  let retryBaseMs = DEFAULT_RETRY_BASE_MS;
  let username = env.NEO4J_USER?.trim() || env.NEO4J_USERNAME?.trim() || undefined;
  let password = env.NEO4J_PASSWORD?.trim() || undefined;
  let database = env.NEO4J_DATABASE?.trim() || undefined;
  let graphName = env.FALKORDB_GRAPH?.trim() || DEFAULT_FALKORDB_GRAPH;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--resume") {
      resume = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new CliValidationError(`Unexpected positional argument: ${token}`);
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    switch (flag) {
      case "--source": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (value !== "neo4j" && value !== "falkordb") {
          throw new CliValidationError(`--source must be "neo4j" or "falkordb", got "${value}"`);
        }
        source = value;
        break;
      }
      case "--uri": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (value.trim().length === 0) {
          throw new CliValidationError("--uri must not be empty");
        }
        uri = value.trim();
        break;
      }
      case "--target": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        target = validateHttpUrl(value.trim(), "--target");
        break;
      }
      case "--api-key": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (value.trim().length === 0) {
          throw new CliValidationError("--api-key must not be empty");
        }
        apiKey = value.trim();
        break;
      }
      case "--tenant-id": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        tenantId = assertUtf8MaxLength(value, "--tenant-id");
        break;
      }
      case "--group-id": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        groupId = assertUtf8MaxLength(value, "--group-id");
        groupIdExplicit = true;
        break;
      }
      case "--checkpoint": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (value.trim().length === 0) {
          throw new CliValidationError("--checkpoint must not be empty");
        }
        checkpointPath = value.trim();
        break;
      }
      case "--batch-size": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (!/^\d+$/.test(value.trim())) {
          throw new CliValidationError(
            `--batch-size must be an integer between 1 and ${MAX_IMPORT_RECORDS}`,
          );
        }
        const parsed = Number.parseInt(value.trim(), 10);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_IMPORT_RECORDS) {
          throw new CliValidationError(
            `--batch-size must be between 1 and ${MAX_IMPORT_RECORDS}, got ${value}`,
          );
        }
        batchSize = parsed;
        break;
      }
      case "--delay-ms": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        delayMs = parseNonNegativeIntBound(value, flag, MAX_DELAY_MS);
        break;
      }
      case "--max-retries": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        maxRetries = parseNonNegativeIntBound(value, flag, MAX_RETRIES_LIMIT);
        break;
      }
      case "--retry-base-ms": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        retryBaseMs = parseNonNegativeIntBound(value, flag, MAX_DELAY_MS);
        break;
      }
      case "--username": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        username = value;
        break;
      }
      case "--password": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        password = value;
        break;
      }
      case "--database": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        database = value.trim() || undefined;
        break;
      }
      case "--graph": {
        const { value, nextIndex } = readNextArgValue(argv, i, flag, inlineValue);
        i = nextIndex;
        if (value.trim().length === 0) {
          throw new CliValidationError("--graph must not be empty");
        }
        graphName = value.trim();
        break;
      }
      default:
        throw new CliValidationError(`Unknown CLI option: ${flag}`);
    }
  }

  const cfAccessClientId = env.CF_ACCESS_CLIENT_ID?.trim() || undefined;
  const cfAccessClientSecret = env.CF_ACCESS_CLIENT_SECRET?.trim() || undefined;

  if (!help) {
    if (!resume) {
      if (!source) {
        throw new CliValidationError("--source is required (unless resuming from checkpoint)");
      }
      if (!uri) {
        throw new CliValidationError("--uri is required (unless resuming from checkpoint)");
      }
    }
    if (!dryRun) {
      if (!target) {
        throw new CliValidationError("--target is required unless --dry-run is set");
      }
      if (!apiKey) {
        throw new CliValidationError(
          "--api-key (or FLAREGRAPH_API_KEY env var) is required unless --dry-run is set",
        );
      }
    }
  }

  return {
    ...(source ? { source } : {}),
    ...(uri ? { uri } : {}),
    ...(target ? { target } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(tenantId ? { tenantId } : {}),
    groupId,
    groupIdExplicit,
    checkpointPath,
    dryRun,
    resume,
    batchSize,
    delayMs,
    maxRetries,
    retryBaseMs,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(database ? { database } : {}),
    graphName,
    ...(cfAccessClientId ? { cfAccessClientId } : {}),
    ...(cfAccessClientSecret ? { cfAccessClientSecret } : {}),
    help,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapRawRecord(raw: Record<string, unknown>): {
  props: Record<string, unknown>;
  nodeLabels: string[];
  elementId?: string;
} {
  const rawProps = isPlainObject(raw.properties) ? raw.properties : raw;
  const props: Record<string, unknown> = { ...rawProps };

  // Preserve top-level overrides (e.g. from Cypher RETURN r, src.uuid AS source_node_uuid)
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "properties" && k !== "labels" && props[k] === undefined && v !== undefined) {
      props[k] = v;
    }
  }

  const nodeLabels = Array.isArray(raw.labels)
    ? raw.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    : [];

  const elementId =
    typeof raw.elementId === "string" && raw.elementId.trim().length > 0
      ? raw.elementId.trim()
      : undefined;

  return { props, nodeLabels, elementId };
}

function coerceNeo4jInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (!isPlainObject(value)) {
    return undefined;
  }
  if (typeof value.toNumber === "function") {
    const num = (value.toNumber as () => unknown)();
    return typeof num === "number" && Number.isFinite(num) ? num : undefined;
  }
  if (typeof value.low === "number" && typeof value.high === "number") {
    return value.high * 2 ** 32 + (value.low >>> 0);
  }
  return undefined;
}

function padTwo(n: number): string {
  return String(n).padStart(2, "0");
}

function coerceTimestamp(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.toLowerCase() === "null") {
      return null;
    }
    const parsedMs = Date.parse(trimmed);
    if (!Number.isNaN(parsedMs)) {
      return trimmed;
    }
    if (/^\d+$/.test(trimmed)) {
      const epoch = Number.parseInt(trimmed, 10);
      return new Date(epoch).toISOString();
    }
    throw new CliValidationError(`Invalid ISO timestamp string: "${trimmed}"`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new CliValidationError(`Invalid numeric timestamp: ${String(value)}`);
    }
    return new Date(value).toISOString();
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new CliValidationError("Invalid Date timestamp");
    }
    return value.toISOString();
  }
  if (isPlainObject(value)) {
    if (typeof value.toStandardDate === "function") {
      const d = (value.toStandardDate as () => unknown)();
      if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
    }
    const year = coerceNeo4jInteger(value.year);
    const month = coerceNeo4jInteger(value.month);
    const day = coerceNeo4jInteger(value.day);
    if (year !== undefined && month !== undefined && day !== undefined) {
      const hour = coerceNeo4jInteger(value.hour) ?? 0;
      const minute = coerceNeo4jInteger(value.minute) ?? 0;
      const second = coerceNeo4jInteger(value.second) ?? 0;
      const nanosecond = coerceNeo4jInteger(value.nanosecond) ?? 0;
      const ms = Math.floor(nanosecond / 1_000_000);
      const isoBase = `${String(year).padStart(4, "0")}-${padTwo(month)}-${padTwo(day)}T${padTwo(hour)}:${padTwo(minute)}:${padTwo(second)}.${String(ms).padStart(3, "0")}`;
      const offsetSeconds = coerceNeo4jInteger(value.timeZoneOffsetSeconds) ?? 0;
      if (offsetSeconds === 0) {
        return `${isoBase}Z`;
      }
      const sign = offsetSeconds >= 0 ? "+" : "-";
      const absSec = Math.abs(offsetSeconds);
      const offH = padTwo(Math.floor(absSec / 3600));
      const offM = padTwo(Math.floor((absSec % 3600) / 60));
      return `${isoBase}${sign}${offH}:${offM}`;
    }
    if (typeof value.toString === "function") {
      const asStr = String(value.toString()).trim();
      if (asStr.length > 0 && asStr !== "[object Object]" && !Number.isNaN(Date.parse(asStr))) {
        return asStr;
      }
    }
  }
  throw new CliValidationError(`Unsupported timestamp value: ${String(value)}`);
}

function coerceOptionalTimestamp(value: unknown): string | undefined {
  const coerced = coerceTimestamp(value);
  return coerced === null ? undefined : coerced;
}

function coerceNullableTimestamp(value: unknown): string | null | undefined {
  return coerceTimestamp(value);
}

function coerceNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const intVal = coerceNeo4jInteger(value);
  if (intVal !== undefined) {
    return String(intVal);
  }
  return undefined;
}

function coerceNullableString(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  return String(value);
}

function coerceStringArray(value: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : String(item).trim()))
      .filter((item) => item.length > 0);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.toLowerCase() === "null") {
      return fallback;
    }
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed
            .map((item) => (typeof item === "string" ? item.trim() : String(item).trim()))
            .filter((item) => item.length > 0);
        }
      } catch {
        // Fall through to comma/single-item handling
      }
    }
    return [trimmed];
  }
  return fallback;
}

function coerceAttributes(value: unknown): Record<string, unknown> | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (isPlainObject(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.toLowerCase() === "null") {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null) {
        return null;
      }
      if (isPlainObject(parsed)) {
        return parsed;
      }
    } catch {
      return { raw: trimmed };
    }
  }
  return undefined;
}

export function normalizeExportedRecord(
  kind: RawRecordKind,
  rawInput: Record<string, unknown>,
  context: NormalizeRecordContext = {},
): ExportedJsonlLine {
  const defaultGroupId = context.defaultGroupId ?? DEFAULT_GROUP_ID;
  const fallbackNowIso = context.nowIso ?? new Date().toISOString();
  const { props, nodeLabels, elementId } = unwrapRawRecord(rawInput);

  const groupId = coerceNonEmptyString(props.group_id) ?? defaultGroupId;

  switch (kind) {
    case "episode": {
      const uuid = coerceNonEmptyString(props.uuid) ?? coerceNonEmptyString(props.id) ?? elementId;
      if (!uuid) {
        throw new CliValidationError("Exported episode record is missing uuid");
      }
      const createdAt = coerceOptionalTimestamp(props.created_at);
      const validAt = coerceOptionalTimestamp(props.valid_at);
      const referenceTime =
        coerceOptionalTimestamp(props.reference_time) ?? validAt ?? createdAt ?? fallbackNowIso;

      const content =
        typeof props.content === "string"
          ? props.content
          : typeof props.episode_body === "string"
            ? props.episode_body
            : "";

      const record = ImportEpisodeRecordSchema.parse({
        uuid,
        group_id: groupId,
        name: coerceNonEmptyString(props.name) ?? `episode-${uuid}`,
        source: coerceNonEmptyString(props.source) ?? "text",
        ...(props.source_description !== undefined
          ? { source_description: coerceNullableString(props.source_description) }
          : {}),
        content,
        ...(coerceNonEmptyString(props.content_sha256)
          ? { content_sha256: coerceNonEmptyString(props.content_sha256) }
          : {}),
        reference_time: referenceTime,
        ...(props.saga !== undefined ? { saga: coerceNullableString(props.saga) } : {}),
        ...(props.saga_previous_episode_uuid !== undefined
          ? {
              saga_previous_episode_uuid: coerceNullableString(props.saga_previous_episode_uuid),
            }
          : {}),
        ...(createdAt !== undefined ? { created_at: createdAt } : {}),
      });
      return { kind: "episode", record };
    }

    case "entity": {
      const uuid = coerceNonEmptyString(props.uuid) ?? coerceNonEmptyString(props.id) ?? elementId;
      if (!uuid) {
        throw new CliValidationError("Exported entity record is missing uuid");
      }
      const name = coerceNonEmptyString(props.name);
      if (!name) {
        throw new CliValidationError(`Exported entity '${uuid}' is missing name`);
      }

      const propLabels = coerceStringArray(props.labels, []);
      const combinedLabels = Array.from(new Set([...propLabels, ...nodeLabels]));
      const labels = combinedLabels.length > 0 ? combinedLabels : ["Entity"];

      const createdAt = coerceOptionalTimestamp(props.created_at);
      const updatedAt = coerceOptionalTimestamp(props.updated_at);
      const attributes = coerceAttributes(props.attributes);
      const normalizedName = coerceNonEmptyString(props.normalized_name);
      const textSha256 = coerceNonEmptyString(props.text_sha256);

      const record = ImportEntityRecordSchema.parse({
        uuid,
        group_id: groupId,
        name,
        ...(normalizedName ? { normalized_name: normalizedName } : {}),
        labels,
        summary: typeof props.summary === "string" ? props.summary : "",
        ...(textSha256 ? { text_sha256: textSha256 } : {}),
        ...(attributes !== undefined ? { attributes } : {}),
        ...(createdAt !== undefined ? { created_at: createdAt } : {}),
        ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
      });
      return { kind: "entity", record };
    }

    case "episode_entity": {
      const episodeUuid =
        coerceNonEmptyString(props.episode_uuid) ??
        coerceNonEmptyString(props.source_uuid) ??
        coerceNonEmptyString(props.start_uuid);
      const entityUuid =
        coerceNonEmptyString(props.entity_uuid) ??
        coerceNonEmptyString(props.target_uuid) ??
        coerceNonEmptyString(props.end_uuid);
      if (!episodeUuid || !entityUuid) {
        throw new CliValidationError(
          "Exported MENTIONS record must include episode_uuid and entity_uuid",
        );
      }
      const createdAt = coerceOptionalTimestamp(props.created_at);
      const record = ImportEpisodeEntityRecordSchema.parse({
        group_id: groupId,
        episode_uuid: episodeUuid,
        entity_uuid: entityUuid,
        ...(createdAt !== undefined ? { created_at: createdAt } : {}),
      });
      return { kind: "episode_entity", record };
    }

    case "edge": {
      const uuid = coerceNonEmptyString(props.uuid) ?? coerceNonEmptyString(props.id) ?? elementId;
      if (!uuid) {
        throw new CliValidationError("Exported edge record is missing uuid");
      }
      const sourceNodeUuid =
        coerceNonEmptyString(props.source_node_uuid) ??
        coerceNonEmptyString(props.source_uuid) ??
        coerceNonEmptyString(props.start_uuid);
      const targetNodeUuid =
        coerceNonEmptyString(props.target_node_uuid) ??
        coerceNonEmptyString(props.target_uuid) ??
        coerceNonEmptyString(props.end_uuid);
      if (!sourceNodeUuid || !targetNodeUuid) {
        throw new CliValidationError(
          `Exported edge '${uuid}' must include source_node_uuid and target_node_uuid`,
        );
      }

      const name = coerceNonEmptyString(props.name) ?? "RELATES_TO";
      const fact = coerceNonEmptyString(props.fact) ?? name;
      const episodes = coerceStringArray(props.episodes, []);
      const createdAt = coerceOptionalTimestamp(props.created_at);
      const validAt = coerceNullableTimestamp(props.valid_at);
      const invalidAt = coerceNullableTimestamp(props.invalid_at);
      const expiredAt = coerceNullableTimestamp(props.expired_at);
      const attributes = coerceAttributes(props.attributes);
      const textSha256 = coerceNonEmptyString(props.text_sha256);

      const record = ImportEdgeRecordSchema.parse({
        uuid,
        group_id: groupId,
        source_node_uuid: sourceNodeUuid,
        target_node_uuid: targetNodeUuid,
        name,
        fact,
        ...(textSha256 ? { text_sha256: textSha256 } : {}),
        episodes,
        ...(createdAt !== undefined ? { created_at: createdAt } : {}),
        ...(validAt !== undefined ? { valid_at: validAt } : {}),
        ...(invalidAt !== undefined ? { invalid_at: invalidAt } : {}),
        ...(expiredAt !== undefined ? { expired_at: expiredAt } : {}),
        ...(attributes !== undefined ? { attributes } : {}),
      });
      return { kind: "edge", record };
    }
  }
}

export function emptyExportedDataset(): ExportedDataset {
  return {
    episodes: [],
    entities: [],
    episode_entities: [],
    edges: [],
  };
}

export function deduplicateDataset(dataset: ExportedDataset): ExportedDataset {
  const episodesByUuid = new Map<string, ImportEpisodeRecord>();
  for (const ep of dataset.episodes) {
    episodesByUuid.set(ep.uuid, ep);
  }

  const entitiesByUuid = new Map<string, ImportEntityRecord>();
  for (const ent of dataset.entities) {
    entitiesByUuid.set(ent.uuid, ent);
  }

  const mentionsByPair = new Map<string, ImportEpisodeEntityRecord>();
  for (const ee of dataset.episode_entities) {
    mentionsByPair.set(`${ee.episode_uuid}\0${ee.entity_uuid}`, ee);
  }

  const edgesByUuid = new Map<string, ImportEdgeRecord>();
  for (const edge of dataset.edges) {
    edgesByUuid.set(edge.uuid, edge);
  }

  return {
    episodes: Array.from(episodesByUuid.values()),
    entities: Array.from(entitiesByUuid.values()),
    episode_entities: Array.from(mentionsByPair.values()),
    edges: Array.from(edgesByUuid.values()),
  };
}

export function normalizeRawSourceExport(
  rawExport: RawSourceExport,
  context: NormalizeRecordContext = {},
): ExportedDataset {
  const dataset = emptyExportedDataset();

  for (const raw of rawExport.episodes) {
    const line = normalizeExportedRecord("episode", raw, context);
    if (line.kind === "episode") {
      dataset.episodes.push(line.record);
    }
  }
  for (const raw of rawExport.entities) {
    const line = normalizeExportedRecord("entity", raw, context);
    if (line.kind === "entity") {
      dataset.entities.push(line.record);
    }
  }
  for (const raw of rawExport.episode_entities) {
    const line = normalizeExportedRecord("episode_entity", raw, context);
    if (line.kind === "episode_entity") {
      dataset.episode_entities.push(line.record);
    }
  }
  for (const raw of rawExport.edges) {
    const line = normalizeExportedRecord("edge", raw, context);
    if (line.kind === "edge") {
      dataset.edges.push(line.record);
    }
  }

  return deduplicateDataset(dataset);
}

export function serializeJsonlDataset(dataset: ExportedDataset): string {
  const deduped = deduplicateDataset(dataset);
  const lines: string[] = [];

  for (const record of deduped.episodes) {
    lines.push(JSON.stringify({ kind: "episode", record }));
  }
  for (const record of deduped.entities) {
    lines.push(JSON.stringify({ kind: "entity", record }));
  }
  for (const record of deduped.episode_entities) {
    lines.push(JSON.stringify({ kind: "episode_entity", record }));
  }
  for (const record of deduped.edges) {
    lines.push(JSON.stringify({ kind: "edge", record }));
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function parseJsonlDataset(jsonlContent: string): ExportedDataset {
  const dataset = emptyExportedDataset();
  const lines = jsonlContent.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new CliValidationError(
        `Invalid JSON on checkpoint line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (
      !isPlainObject(parsed) ||
      typeof parsed.kind !== "string" ||
      !isPlainObject(parsed.record)
    ) {
      throw new CliValidationError(`Checkpoint line ${i + 1} must be { kind, record }`);
    }

    switch (parsed.kind) {
      case "episode":
        dataset.episodes.push(ImportEpisodeRecordSchema.parse(parsed.record));
        break;
      case "entity":
        dataset.entities.push(ImportEntityRecordSchema.parse(parsed.record));
        break;
      case "episode_entity":
        dataset.episode_entities.push(ImportEpisodeEntityRecordSchema.parse(parsed.record));
        break;
      case "edge":
        dataset.edges.push(ImportEdgeRecordSchema.parse(parsed.record));
        break;
      default:
        throw new CliValidationError(
          `Unknown record kind "${parsed.kind}" on checkpoint line ${i + 1}`,
        );
    }
  }

  return deduplicateDataset(dataset);
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function buildImportBatches(
  dataset: ExportedDataset,
  options: { batchSize?: number; tenantId?: string } = {},
): ImportBatch[] {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_IMPORT_RECORDS) {
    throw new CliValidationError(
      `batchSize must be an integer between 1 and ${MAX_IMPORT_RECORDS}, got ${batchSize}`,
    );
  }

  const deduped = deduplicateDataset(dataset);
  const tenantId = options.tenantId;
  const batches: ImportBatch[] = [];

  const pushBatch = (kind: ImportBatchKind, payload: ImportRecordsInput, recordCount: number) => {
    const validated = ImportRecordsSchema.parse(payload);
    batches.push({
      index: batches.length,
      kind,
      payload: validated,
      recordCount,
    });
  };

  // Strict FK order: episodes -> entities -> episode_entities -> edges
  for (const chunk of chunkArray(deduped.episodes, batchSize)) {
    pushBatch(
      "episodes",
      {
        ...(tenantId ? { tenant_id: tenantId } : {}),
        episodes: chunk,
        entities: [],
        episode_entities: [],
        edges: [],
      },
      chunk.length,
    );
  }

  for (const chunk of chunkArray(deduped.entities, batchSize)) {
    pushBatch(
      "entities",
      {
        ...(tenantId ? { tenant_id: tenantId } : {}),
        episodes: [],
        entities: chunk,
        episode_entities: [],
        edges: [],
      },
      chunk.length,
    );
  }

  for (const chunk of chunkArray(deduped.episode_entities, batchSize)) {
    pushBatch(
      "episode_entities",
      {
        ...(tenantId ? { tenant_id: tenantId } : {}),
        episodes: [],
        entities: [],
        episode_entities: chunk,
        edges: [],
      },
      chunk.length,
    );
  }

  for (const chunk of chunkArray(deduped.edges, batchSize)) {
    pushBatch(
      "edges",
      {
        ...(tenantId ? { tenant_id: tenantId } : {}),
        episodes: [],
        entities: [],
        episode_entities: [],
        edges: chunk,
      },
      chunk.length,
    );
  }

  return batches;
}

export function getCheckpointStatePath(checkpointPath: string): string {
  return `${checkpointPath}.state.json`;
}

function parseCheckpointState(raw: string): MigrationCheckpointState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliValidationError(
      `Invalid checkpoint state JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    throw new CliValidationError("Unsupported or invalid checkpoint state format");
  }
  if (
    !Array.isArray(parsed.completed_batch_indices) ||
    typeof parsed.batch_size !== "number" ||
    typeof parsed.total_batches !== "number"
  ) {
    throw new CliValidationError("Malformed checkpoint state fields");
  }
  const completedIndices = parsed.completed_batch_indices.filter(
    (idx): idx is number => typeof idx === "number" && Number.isInteger(idx) && idx >= 0,
  );
  return {
    version: 1,
    checkpoint_path:
      typeof parsed.checkpoint_path === "string" ? parsed.checkpoint_path : DEFAULT_CHECKPOINT_PATH,
    ...(typeof parsed.target === "string" ? { target: parsed.target } : {}),
    ...(typeof parsed.tenant_id === "string" ? { tenant_id: parsed.tenant_id } : {}),
    group_id: typeof parsed.group_id === "string" ? parsed.group_id : DEFAULT_GROUP_ID,
    batch_size: parsed.batch_size,
    total_batches: parsed.total_batches,
    completed_batch_indices: Array.from(new Set(completedIndices)).sort((a, b) => a - b),
    counts: isPlainObject(parsed.counts)
      ? {
          episodes: Number(parsed.counts.episodes ?? 0),
          entities: Number(parsed.counts.entities ?? 0),
          episode_entities: Number(parsed.counts.episode_entities ?? 0),
          edges: Number(parsed.counts.edges ?? 0),
        }
      : { episodes: 0, entities: 0, episode_entities: 0, edges: 0 },
    updated_at:
      typeof parsed.updated_at === "string" ? parsed.updated_at : new Date().toISOString(),
  };
}

export async function createNodeCliStorage(): Promise<CliStorage> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");

  return {
    async exists(filePath: string): Promise<boolean> {
      try {
        await fs.access(filePath);
        return true;
      } catch {
        return false;
      }
    },
    async readText(filePath: string): Promise<string> {
      return fs.readFile(filePath, "utf8");
    },
    async writeText(filePath: string, content: string): Promise<void> {
      const dir = path.dirname(filePath);
      if (dir && dir !== ".") {
        await fs.mkdir(dir, { recursive: true });
      }
      await fs.writeFile(filePath, content, "utf8");
    },
  };
}

export async function createNeo4jSourceAdapter(options: CliOptions): Promise<SourceDriverAdapter> {
  if (!options.uri) {
    throw new CliValidationError("--uri is required for Neo4j export");
  }
  const neo4jModule = await import("neo4j-driver");
  const neo4j = neo4jModule.default;

  const authToken =
    options.username !== undefined && options.password !== undefined
      ? neo4j.auth.basic(options.username, options.password)
      : undefined;

  const driver = neo4j.driver(options.uri, authToken);

  return {
    async exportAll({ groupId, groupIdExplicit }): Promise<RawSourceExport> {
      const session = driver.session(options.database ? { database: options.database } : undefined);
      const groupParam = groupIdExplicit ? groupId : null;
      const defaultGroupParam = groupId;

      try {
        const episodesRes = await session.run(
          `MATCH (e:Episodic)
           WHERE ($groupId IS NULL AND (e.group_id = $defaultGroupId OR e.group_id IS NULL))
              OR ($groupId IS NOT NULL AND e.group_id = $groupId)
           RETURN e AS node
           ORDER BY e.created_at ASC, e.uuid ASC`,
          { groupId: groupParam, defaultGroupId: defaultGroupParam },
        );

        const entitiesRes = await session.run(
          `MATCH (n:Entity)
           WHERE ($groupId IS NULL AND (n.group_id = $defaultGroupId OR n.group_id IS NULL))
              OR ($groupId IS NOT NULL AND n.group_id = $groupId)
           RETURN n AS node
           ORDER BY n.created_at ASC, n.uuid ASC`,
          { groupId: groupParam, defaultGroupId: defaultGroupParam },
        );

        const mentionsRes = await session.run(
          `MATCH (ep:Episodic)-[m:MENTIONS]->(ent:Entity)
           WHERE ($groupId IS NULL AND (coalesce(m.group_id, ep.group_id, ent.group_id) = $defaultGroupId
                                        OR coalesce(m.group_id, ep.group_id, ent.group_id) IS NULL))
              OR ($groupId IS NOT NULL AND coalesce(m.group_id, ep.group_id, ent.group_id) = $groupId)
           RETURN m AS rel,
                  ep.uuid AS episode_uuid,
                  ent.uuid AS entity_uuid,
                  coalesce(m.group_id, ep.group_id, ent.group_id) AS resolved_group_id`,
          { groupId: groupParam, defaultGroupId: defaultGroupParam },
        );

        const edgesRes = await session.run(
          `MATCH (src:Entity)-[r:RELATES_TO]->(dst:Entity)
           WHERE ($groupId IS NULL AND (coalesce(r.group_id, src.group_id, dst.group_id) = $defaultGroupId
                                        OR coalesce(r.group_id, src.group_id, dst.group_id) IS NULL))
              OR ($groupId IS NOT NULL AND coalesce(r.group_id, src.group_id, dst.group_id) = $groupId)
           RETURN r AS rel,
                  src.uuid AS source_node_uuid,
                  dst.uuid AS target_node_uuid,
                  coalesce(r.group_id, src.group_id, dst.group_id) AS resolved_group_id`,
          { groupId: groupParam, defaultGroupId: defaultGroupParam },
        );

        const toRecord = (val: unknown): Record<string, unknown> => (isPlainObject(val) ? val : {});

        return {
          episodes: episodesRes.records.map((rec) => toRecord(rec.get("node"))),
          entities: entitiesRes.records.map((rec) => toRecord(rec.get("node"))),
          episode_entities: mentionsRes.records.map((rec) => {
            const rel = toRecord(rec.get("rel"));
            return {
              ...rel,
              episode_uuid: rec.get("episode_uuid"),
              entity_uuid: rec.get("entity_uuid"),
              group_id: rec.get("resolved_group_id"),
            };
          }),
          edges: edgesRes.records.map((rec) => {
            const rel = toRecord(rec.get("rel"));
            return {
              ...rel,
              source_node_uuid: rec.get("source_node_uuid"),
              target_node_uuid: rec.get("target_node_uuid"),
              group_id: rec.get("resolved_group_id"),
            };
          }),
        };
      } finally {
        await session.close();
        await driver.close();
      }
    },
  };
}

export function parseFalkorQueryRows(reply: unknown): Record<string, unknown>[] {
  if (!Array.isArray(reply) || reply.length < 2) {
    return [];
  }
  const headersRaw = reply[0];
  const rowsRaw = reply[1];
  if (!Array.isArray(headersRaw) || !Array.isArray(rowsRaw)) {
    return [];
  }

  const headers = headersRaw.map((h) => String(h));
  const out: Record<string, unknown>[] = [];

  for (const row of rowsRaw) {
    if (!Array.isArray(row)) {
      continue;
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      const header = headers[i];
      if (!header) {
        continue;
      }
      obj[header] = row[i];
    }
    out.push(obj);
  }
  return out;
}

function quoteCypherString(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return `'${escaped}'`;
}

export async function createFalkorDbSourceAdapter(
  options: CliOptions,
): Promise<SourceDriverAdapter> {
  if (!options.uri) {
    throw new CliValidationError("--uri is required for FalkorDB export");
  }
  const ioredisModule = await import("ioredis");
  const RedisCtor = ioredisModule.default;
  const redis = new RedisCtor(options.uri);

  return {
    async exportAll({ groupId, groupIdExplicit }): Promise<RawSourceExport> {
      const quotedGroup = quoteCypherString(groupId);
      const nodeFilter = (alias: string) =>
        groupIdExplicit
          ? `${alias}.group_id = ${quotedGroup}`
          : `(${alias}.group_id = ${quotedGroup} OR ${alias}.group_id IS NULL)`;
      const relFilter = (relAlias: string, srcAlias: string, dstAlias: string) =>
        groupIdExplicit
          ? `coalesce(${relAlias}.group_id, ${srcAlias}.group_id, ${dstAlias}.group_id) = ${quotedGroup}`
          : `(coalesce(${relAlias}.group_id, ${srcAlias}.group_id, ${dstAlias}.group_id) = ${quotedGroup} OR coalesce(${relAlias}.group_id, ${srcAlias}.group_id, ${dstAlias}.group_id) IS NULL)`;

      try {
        const episodesReply = await redis.call(
          "GRAPH.QUERY",
          options.graphName,
          `MATCH (e:Episodic)
           WHERE ${nodeFilter("e")}
           RETURN e.uuid AS uuid,
                  e.group_id AS group_id,
                  e.name AS name,
                  e.source AS source,
                  e.source_description AS source_description,
                  e.content AS content,
                  e.episode_body AS episode_body,
                  e.content_sha256 AS content_sha256,
                  e.reference_time AS reference_time,
                  e.valid_at AS valid_at,
                  e.saga AS saga,
                  e.saga_previous_episode_uuid AS saga_previous_episode_uuid,
                  e.created_at AS created_at
           ORDER BY e.created_at ASC, e.uuid ASC`,
        );

        const entitiesReply = await redis.call(
          "GRAPH.QUERY",
          options.graphName,
          `MATCH (n:Entity)
           WHERE ${nodeFilter("n")}
           RETURN n.uuid AS uuid,
                  n.group_id AS group_id,
                  n.name AS name,
                  n.normalized_name AS normalized_name,
                  labels(n) AS labels,
                  n.summary AS summary,
                  n.text_sha256 AS text_sha256,
                  n.attributes AS attributes,
                  n.created_at AS created_at,
                  n.updated_at AS updated_at
           ORDER BY n.created_at ASC, n.uuid ASC`,
        );

        const mentionsReply = await redis.call(
          "GRAPH.QUERY",
          options.graphName,
          `MATCH (ep:Episodic)-[m:MENTIONS]->(ent:Entity)
           WHERE ${relFilter("m", "ep", "ent")}
           RETURN coalesce(m.group_id, ep.group_id, ent.group_id) AS group_id,
                  ep.uuid AS episode_uuid,
                  ent.uuid AS entity_uuid,
                  m.created_at AS created_at`,
        );

        const edgesReply = await redis.call(
          "GRAPH.QUERY",
          options.graphName,
          `MATCH (src:Entity)-[r:RELATES_TO]->(dst:Entity)
           WHERE ${relFilter("r", "src", "dst")}
           RETURN r.uuid AS uuid,
                  coalesce(r.group_id, src.group_id, dst.group_id) AS group_id,
                  src.uuid AS source_node_uuid,
                  dst.uuid AS target_node_uuid,
                  r.name AS name,
                  r.fact AS fact,
                  r.text_sha256 AS text_sha256,
                  r.episodes AS episodes,
                  r.created_at AS created_at,
                  r.valid_at AS valid_at,
                  r.invalid_at AS invalid_at,
                  r.expired_at AS expired_at,
                  r.attributes AS attributes`,
        );

        return {
          episodes: parseFalkorQueryRows(episodesReply),
          entities: parseFalkorQueryRows(entitiesReply),
          episode_entities: parseFalkorQueryRows(mentionsReply),
          edges: parseFalkorQueryRows(edgesReply),
        };
      } finally {
        await redis.quit();
      }
    },
  };
}

async function defaultSourceFactory(options: CliOptions): Promise<SourceDriverAdapter> {
  if (options.source === "neo4j") {
    return createNeo4jSourceAdapter(options);
  }
  if (options.source === "falkordb") {
    return createFalkorDbSourceAdapter(options);
  }
  throw new CliValidationError("Invalid or missing --source (expected neo4j or falkordb)");
}

export async function runMigration(
  options: CliOptions,
  deps: RunMigrationDeps = {},
): Promise<RunMigrationResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const warn = deps.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const sleepImpl =
    deps.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const useRandomJitter = deps.sleepImpl === undefined;
  const nowIsoFn = deps.nowIso ?? (() => new Date().toISOString());
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

  if (options.help) {
    log(CLI_USAGE);
    return {
      dryRun: options.dryRun,
      resumed: options.resume,
      checkpointPath: options.checkpointPath,
      statePath: getCheckpointStatePath(options.checkpointPath),
      counts: { episodes: 0, entities: 0, episode_entities: 0, edges: 0 },
      totalBatches: 0,
      skippedBatches: 0,
      uploadedBatches: 0,
      uploadedRecords: 0,
    };
  }

  const storage = deps.storage ?? (await createNodeCliStorage());
  const statePath = getCheckpointStatePath(options.checkpointPath);
  const checkpointExists = await storage.exists(options.checkpointPath);

  let dataset: ExportedDataset;
  if (options.resume && checkpointExists) {
    const jsonlContent = await storage.readText(options.checkpointPath);
    dataset = parseJsonlDataset(jsonlContent);
  } else {
    if (!options.source || !options.uri) {
      throw new CliValidationError(
        "--source and --uri are required when checkpoint file does not exist",
      );
    }
    const sourceFactory = deps.sourceFactory ?? defaultSourceFactory;
    const adapter = await sourceFactory(options);
    const rawExport = await adapter.exportAll({
      groupId: options.groupId,
      groupIdExplicit: options.groupIdExplicit,
    });
    dataset = normalizeRawSourceExport(rawExport, {
      defaultGroupId: options.groupId,
      nowIso: nowIsoFn(),
    });
    await storage.writeText(options.checkpointPath, serializeJsonlDataset(dataset));
  }

  const counts: RecordCounts = {
    episodes: dataset.episodes.length,
    entities: dataset.entities.length,
    episode_entities: dataset.episode_entities.length,
    edges: dataset.edges.length,
  };

  const batches = buildImportBatches(dataset, {
    batchSize: options.batchSize,
    tenantId: options.tenantId,
  });

  if (options.dryRun) {
    log(
      JSON.stringify({
        dry_run: true,
        resumed: options.resume && checkpointExists,
        checkpoint: options.checkpointPath,
        group_id: options.groupId,
        batch_size: options.batchSize,
        total_batches: batches.length,
        counts,
      }),
    );
    return {
      dryRun: true,
      resumed: options.resume && checkpointExists,
      checkpointPath: options.checkpointPath,
      statePath,
      counts,
      totalBatches: batches.length,
      skippedBatches: 0,
      uploadedBatches: 0,
      uploadedRecords: 0,
    };
  }

  if (!options.target || !options.apiKey) {
    throw new CliValidationError("--target and --api-key are required for non-dry-run migration");
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const completedSet = new Set<number>();

  if (options.resume && (await storage.exists(statePath))) {
    const existingState = parseCheckpointState(await storage.readText(statePath));
    if (existingState.batch_size !== options.batchSize) {
      throw new CliValidationError(
        `Cannot --resume with --batch-size=${options.batchSize}; checkpoint state was created with batch_size=${existingState.batch_size}`,
      );
    }
    if (existingState.total_batches !== batches.length) {
      throw new CliValidationError(
        `Cannot --resume: checkpoint state expected ${existingState.total_batches} batches, but JSONL produced ${batches.length}`,
      );
    }
    for (const idx of existingState.completed_batch_indices) {
      completedSet.add(idx);
    }
  }

  const importUrl = `${options.target}/v1/admin/import`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${options.apiKey}`,
  };
  if (options.cfAccessClientId) {
    headers["CF-Access-Client-Id"] = options.cfAccessClientId;
  }
  if (options.cfAccessClientSecret) {
    headers["CF-Access-Client-Secret"] = options.cfAccessClientSecret;
  }

  let skippedBatches = 0;
  let uploadedBatches = 0;
  let uploadedRecords = 0;

  const persistState = async () => {
    const state: MigrationCheckpointState = {
      version: 1,
      checkpoint_path: options.checkpointPath,
      target: options.target,
      ...(options.tenantId ? { tenant_id: options.tenantId } : {}),
      group_id: options.groupId,
      batch_size: options.batchSize,
      total_batches: batches.length,
      completed_batch_indices: Array.from(completedSet).sort((a, b) => a - b),
      counts,
      updated_at: nowIsoFn(),
    };
    await storage.writeText(statePath, `${JSON.stringify(state, null, 2)}\n`);
  };

  const pendingBatchCount = batches.filter((b) => !completedSet.has(b.index)).length;
  let processedPending = 0;
  let lastLoggedKind: ImportBatchKind | undefined;

  for (const batch of batches) {
    if (completedSet.has(batch.index)) {
      skippedBatches += 1;
      continue;
    }

    const payloadJson = JSON.stringify(batch.payload);
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let res: Response | undefined;
      let networkErr: unknown;
      try {
        res = await fetchImpl(importUrl, {
          method: "POST",
          headers,
          body: payloadJson,
        });
      } catch (err) {
        networkErr = err;
      }

      if (res?.ok) {
        break;
      }

      const retryable =
        networkErr !== undefined || (res !== undefined && RETRYABLE_HTTP_STATUSES.has(res.status));
      if (retryable && attempt < maxRetries) {
        const retryAfterMs = res
          ? parseRetryAfterMs(res.headers?.get("retry-after") ?? null)
          : null;
        const backoffMs = Math.min(MAX_DELAY_MS, retryBaseMs * 2 ** attempt);
        const jitterMs =
          retryAfterMs === null && useRandomJitter ? Math.floor(Math.random() * 250) : 0;
        const waitMs = Math.min(MAX_DELAY_MS, (retryAfterMs ?? backoffMs) + jitterMs);
        const reason = networkErr
          ? networkErr instanceof Error
            ? networkErr.message
            : String(networkErr)
          : `HTTP ${res?.status ?? "unknown"}`;
        warn(
          `[retry] Batch ${batch.index} (${batch.kind}, ${batch.recordCount} records) hit ${reason}; retrying attempt ${attempt + 1}/${maxRetries} in ${waitMs}ms`,
        );
        await sleepImpl(waitMs);
        continue;
      }

      if (networkErr !== undefined) {
        const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
        throw new Error(
          `Batch ${batch.index} (${batch.kind}, ${batch.recordCount} records) failed with network error: ${msg}`,
        );
      }

      if (!res) {
        throw new Error(
          `Batch ${batch.index} (${batch.kind}, ${batch.recordCount} records) failed with empty response`,
        );
      }

      let bodyText = "";
      try {
        bodyText = (await res.text()).slice(0, 500);
      } catch {
        bodyText = "";
      }
      throw new Error(
        `Batch ${batch.index} (${batch.kind}, ${batch.recordCount} records) failed with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ""}`,
      );
    }

    completedSet.add(batch.index);
    uploadedBatches += 1;
    uploadedRecords += batch.recordCount;
    processedPending += 1;
    await persistState();

    const isLastPending = processedPending >= pendingBatchCount;
    const nextBatch = batches[batch.index + 1];
    const kindFinished = nextBatch === undefined || nextBatch.kind !== batch.kind;
    if (uploadedBatches % 25 === 0 || kindFinished || lastLoggedKind !== batch.kind) {
      lastLoggedKind = batch.kind;
      warn(
        `[progress] ${completedSet.size}/${batches.length} batches (${batch.kind}, ${uploadedRecords} records uploaded this run)`,
      );
    }

    if (delayMs > 0 && !isLastPending) {
      await sleepImpl(delayMs);
    }
  }

  if (batches.length === 0) {
    await persistState();
  }

  log(
    JSON.stringify({
      dry_run: false,
      resumed: options.resume,
      checkpoint: options.checkpointPath,
      state_file: statePath,
      total_batches: batches.length,
      skipped_batches: skippedBatches,
      uploaded_batches: uploadedBatches,
      uploaded_records: uploadedRecords,
      counts,
    }),
  );

  return {
    dryRun: false,
    resumed: options.resume,
    checkpointPath: options.checkpointPath,
    statePath,
    counts,
    totalBatches: batches.length,
    skippedBatches,
    uploadedBatches,
    uploadedRecords,
  };
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const options = parseCliArgs(argv, env);
  await runMigration(options);
}

const isCliEntrypoint =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  process.argv[1].endsWith("migrate-from-orbstack.ts");

if (isCliEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ error: message }));
    process.exitCode = 1;
  });
}
