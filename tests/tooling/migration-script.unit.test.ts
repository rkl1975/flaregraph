import { describe, expect, it } from "vitest";
import {
  buildImportBatches,
  CliValidationError,
  getCheckpointStatePath,
  type MigrationCheckpointState,
  normalizeExportedRecord,
  parseCliArgs,
  parseFalkorQueryRows,
  parseJsonlDataset,
  parseRetryAfterMs,
  type RawSourceExport,
  runMigration,
  serializeJsonlDataset,
} from "../../scripts/migrate-from-orbstack";
import { ImportRecordsSchema } from "../../src/schemas/graphiti";
import { createMemoryStorage } from "./fixtures";

describe("scripts/migrate-from-orbstack.ts: CLI, normalization, batching & checkpointing", () => {
  describe("parseCliArgs", () => {
    it("parses required and optional flags with defaults", () => {
      const opts = parseCliArgs(
        [
          "--source",
          "neo4j",
          "--uri",
          "bolt://localhost:7687",
          "--target",
          "https://graphiti.example.workers.dev/",
          "--api-key",
          "gcf_0123456789abcdef_secret",
        ],
        {},
      );

      expect(opts.source).toBe("neo4j");
      expect(opts.uri).toBe("bolt://localhost:7687");
      expect(opts.target).toBe("https://graphiti.example.workers.dev");
      expect(opts.apiKey).toBe("gcf_0123456789abcdef_secret");
      expect(opts.groupId).toBe("main");
      expect(opts.groupIdExplicit).toBe(false);
      expect(opts.checkpointPath).toBe("orbstack-export.jsonl");
      expect(opts.batchSize).toBe(50);
      expect(opts.delayMs).toBe(0);
      expect(opts.maxRetries).toBe(5);
      expect(opts.retryBaseMs).toBe(1000);
      expect(opts.dryRun).toBe(false);
      expect(opts.resume).toBe(false);
    });

    it("parses and validates --delay-ms, --max-retries, and --retry-base-ms", () => {
      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--dry-run",
        "--delay-ms",
        "250",
        "--max-retries=8",
        "--retry-base-ms",
        "2000",
      ]);

      expect(opts.delayMs).toBe(250);
      expect(opts.maxRetries).toBe(8);
      expect(opts.retryBaseMs).toBe(2000);

      for (const badArgs of [
        ["--delay-ms", "-1"],
        ["--delay-ms", "60001"],
        ["--delay-ms", "1.5"],
        ["--max-retries", "-1"],
        ["--max-retries", "21"],
        ["--max-retries", "abc"],
        ["--retry-base-ms", "-5"],
        ["--retry-base-ms", "60001"],
      ]) {
        expect(() =>
          parseCliArgs([
            "--source",
            "neo4j",
            "--uri",
            "bolt://localhost:7687",
            "--dry-run",
            ...badArgs,
          ]),
        ).toThrow(CliValidationError);
      }
    });

    it("supports inline = flags, env fallbacks, and dry-run without target/api-key", () => {
      const opts = parseCliArgs(
        [
          "--source=falkordb",
          "--uri=redis://127.0.0.1:6379",
          "--group-id=team-alpha",
          "--tenant-id=tenant-1",
          "--checkpoint=/tmp/export.jsonl",
          "--batch-size=25",
          "--dry-run",
        ],
        {
          GRAPHITI_CF_API_KEY: "gcf_env_key",
          CF_ACCESS_CLIENT_ID: "cf-id-123",
          CF_ACCESS_CLIENT_SECRET: "cf-secret-456",
        },
      );

      expect(opts.source).toBe("falkordb");
      expect(opts.groupId).toBe("team-alpha");
      expect(opts.groupIdExplicit).toBe(true);
      expect(opts.tenantId).toBe("tenant-1");
      expect(opts.checkpointPath).toBe("/tmp/export.jsonl");
      expect(opts.batchSize).toBe(25);
      expect(opts.dryRun).toBe(true);
      expect(opts.apiKey).toBe("gcf_env_key");
      expect(opts.cfAccessClientId).toBe("cf-id-123");
      expect(opts.cfAccessClientSecret).toBe("cf-secret-456");
    });

    it("allows --dry-run without --target or --api-key", () => {
      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--dry-run",
      ]);
      expect(opts.dryRun).toBe(true);
      expect(opts.target).toBeUndefined();
      expect(opts.apiKey).toBeUndefined();
    });

    it("validates batch-size <= 50 and >= 1", () => {
      for (const badSize of ["0", "-5", "51", "100", "abc", "12.5"]) {
        expect(() =>
          parseCliArgs([
            "--source",
            "neo4j",
            "--uri",
            "bolt://localhost:7687",
            "--batch-size",
            badSize,
            "--dry-run",
          ]),
        ).toThrow(CliValidationError);
      }

      const maxOpts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--batch-size",
        "50",
        "--dry-run",
      ]);
      expect(maxOpts.batchSize).toBe(50);
    });

    it("rejects invalid source, missing required flags, and oversized identifiers", () => {
      expect(() =>
        parseCliArgs(["--source", "postgres", "--uri", "postgres://db", "--dry-run"]),
      ).toThrow(CliValidationError);

      expect(() => parseCliArgs(["--source", "neo4j", "--uri", "bolt://localhost:7687"])).toThrow(
        CliValidationError,
      );

      expect(() =>
        parseCliArgs([
          "--source",
          "neo4j",
          "--uri",
          "bolt://localhost:7687",
          "--group-id",
          "g".repeat(65),
          "--dry-run",
        ]),
      ).toThrow(CliValidationError);
    });
  });

  describe("normalizeExportedRecord", () => {
    it("normalizes Neo4j nodes and relationships while preserving bi-temporal fields and group_id", () => {
      const episode = normalizeExportedRecord("episode", {
        labels: ["Episodic"],
        properties: {
          uuid: "ep-1",
          group_id: "grp-neo",
          name: "Kickoff note",
          source: "message",
          source_description: "Slack",
          content: "Alice works at Acme Corp.",
          reference_time: {
            year: { low: 2026, high: 0 },
            month: { low: 1, high: 0 },
            day: { low: 15, high: 0 },
            hour: { low: 10, high: 0 },
            minute: { low: 30, high: 0 },
            second: { low: 0, high: 0 },
            nanosecond: { low: 0, high: 0 },
            timeZoneOffsetSeconds: { low: 0, high: 0 },
          },
          created_at: "2026-01-15T10:30:05.000Z",
        },
      });

      expect(episode.kind).toBe("episode");
      if (episode.kind === "episode") {
        expect(episode.record.uuid).toBe("ep-1");
        expect(episode.record.group_id).toBe("grp-neo");
        expect(episode.record.reference_time).toBe("2026-01-15T10:30:00.000Z");
        expect(episode.record.created_at).toBe("2026-01-15T10:30:05.000Z");
      }

      const entity = normalizeExportedRecord("entity", {
        labels: ["Entity", "Person"],
        properties: {
          uuid: "ent-alice",
          group_id: "grp-neo",
          name: "Alice",
          summary: "Engineer at Acme",
          attributes: '{"role":"Staff Engineer"}',
          created_at: "2026-01-15T10:30:06.000Z",
          updated_at: "2026-01-15T10:30:06.000Z",
        },
      });

      expect(entity.kind).toBe("entity");
      if (entity.kind === "entity") {
        expect(entity.record.labels).toEqual(["Entity", "Person"]);
        expect(entity.record.attributes).toEqual({ role: "Staff Engineer" });
        expect(entity.record.created_at).toBe("2026-01-15T10:30:06.000Z");
      }

      const mention = normalizeExportedRecord("episode_entity", {
        episode_uuid: "ep-1",
        entity_uuid: "ent-alice",
        group_id: "grp-neo",
        created_at: "2026-01-15T10:30:07.000Z",
      });

      expect(mention).toEqual({
        kind: "episode_entity",
        record: {
          group_id: "grp-neo",
          episode_uuid: "ep-1",
          entity_uuid: "ent-alice",
          created_at: "2026-01-15T10:30:07.000Z",
        },
      });

      const edge = normalizeExportedRecord("edge", {
        source_node_uuid: "ent-alice",
        target_node_uuid: "ent-acme",
        properties: {
          uuid: "edge-1",
          group_id: "grp-neo",
          name: "WORKS_AT",
          fact: "Alice worked at Acme Corp",
          episodes: ["ep-1"],
          created_at: "2026-01-15T10:30:08.000Z",
          valid_at: "2025-05-01T00:00:00.000Z",
          invalid_at: "2026-02-01T00:00:00.000Z",
          expired_at: "2026-02-01T00:00:01.000Z",
        },
      });

      expect(edge.kind).toBe("edge");
      if (edge.kind === "edge") {
        expect(edge.record.uuid).toBe("edge-1");
        expect(edge.record.group_id).toBe("grp-neo");
        expect(edge.record.valid_at).toBe("2025-05-01T00:00:00.000Z");
        expect(edge.record.invalid_at).toBe("2026-02-01T00:00:00.000Z");
        expect(edge.record.expired_at).toBe("2026-02-01T00:00:01.000Z");
        expect(edge.record.created_at).toBe("2026-01-15T10:30:08.000Z");
      }
    });

    it("parses FalkorDB GRAPH.QUERY rows and preserves null temporal markers", () => {
      const falkorReply = [
        [
          "uuid",
          "group_id",
          "source_node_uuid",
          "target_node_uuid",
          "name",
          "fact",
          "episodes",
          "created_at",
          "valid_at",
          "invalid_at",
          "expired_at",
          "attributes",
        ],
        [
          [
            "edge-falkor-1",
            null,
            "ent-1",
            "ent-2",
            "LIVES_IN",
            "Bob lives in Austin",
            '["ep-f1"]',
            "2026-03-01T00:00:00.000Z",
            "2026-03-01T00:00:00.000Z",
            "",
            null,
            '{"confidence":0.95}',
          ],
        ],
        ["Cached execution: 0"],
      ];

      const rows = parseFalkorQueryRows(falkorReply);
      expect(rows).toHaveLength(1);

      const normalized = normalizeExportedRecord("edge", rows[0] ?? {}, {
        defaultGroupId: "falkor-default",
      });
      expect(normalized.kind).toBe("edge");
      if (normalized.kind === "edge") {
        expect(normalized.record.group_id).toBe("falkor-default");
        expect(normalized.record.episodes).toEqual(["ep-f1"]);
        expect(normalized.record.valid_at).toBe("2026-03-01T00:00:00.000Z");
        expect(normalized.record.invalid_at).toBeNull();
        expect(normalized.record.expired_at).toBeNull();
        expect(normalized.record.attributes).toEqual({ confidence: 0.95 });
      }
    });
  });

  describe("buildImportBatches (FK order & <= 50 cap)", () => {
    it("chunks records to <= batchSize (<= 50) in strict episodes -> entities -> episode_entities -> edges order", () => {
      const dataset = {
        episodes: Array.from({ length: 55 }, (_, i) => ({
          uuid: `ep-${i}`,
          group_id: "main",
          name: `Episode ${i}`,
          source: "text",
          content: `Body ${i}`,
          reference_time: "2026-05-01T00:00:00.000Z",
        })),
        entities: Array.from({ length: 53 }, (_, i) => ({
          uuid: `ent-${i}`,
          group_id: "main",
          name: `Entity ${i}`,
          labels: ["Entity"],
          summary: `Summary ${i}`,
        })),
        episode_entities: Array.from({ length: 60 }, (_, i) => ({
          group_id: "main",
          episode_uuid: `ep-${i % 55}`,
          entity_uuid: `ent-${i % 53}`,
        })),
        edges: Array.from({ length: 52 }, (_, i) => ({
          uuid: `edge-${i}`,
          group_id: "main",
          source_node_uuid: "ent-0",
          target_node_uuid: `ent-${(i % 52) + 1}`,
          name: "RELATES_TO",
          fact: `Fact ${i}`,
          episodes: [`ep-${i % 55}`],
          valid_at: "2026-05-01T00:00:00.000Z",
          invalid_at: null,
          expired_at: null,
        })),
      };

      const batches = buildImportBatches(dataset, { batchSize: 50, tenantId: "tenant-mig" });

      // 55 -> 2 batches, 53 -> 2 batches, 60 -> 2 batches, 52 -> 2 batches => 8 batches
      expect(batches.map((b) => b.kind)).toEqual([
        "episodes",
        "episodes",
        "entities",
        "entities",
        "episode_entities",
        "episode_entities",
        "edges",
        "edges",
      ]);

      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        expect(batch?.index).toBe(i);
        expect(batch?.recordCount).toBeLessThanOrEqual(50);
        const totalInPayload =
          (batch?.payload.episodes.length ?? 0) +
          (batch?.payload.entities.length ?? 0) +
          (batch?.payload.episode_entities.length ?? 0) +
          (batch?.payload.edges.length ?? 0);
        expect(totalInPayload).toBeLessThanOrEqual(50);
        expect(ImportRecordsSchema.safeParse(batch?.payload).success).toBe(true);
      }

      // Even if serialized/parsed out of order in JSONL, FK order is preserved
      const jsonl = serializeJsonlDataset(dataset);
      const shuffledLines = jsonl.trim().split("\n").reverse().join("\n");
      const reparsed = parseJsonlDataset(shuffledLines);
      const reparsedBatches = buildImportBatches(reparsed, { batchSize: 50 });
      expect(reparsedBatches.map((b) => b.kind)).toEqual([
        "episodes",
        "episodes",
        "entities",
        "entities",
        "episode_entities",
        "episode_entities",
        "edges",
        "edges",
      ]);
    });
  });

  describe("runMigration (--dry-run and --resume)", () => {
    function buildSampleRawExport(): RawSourceExport {
      return {
        episodes: [
          {
            uuid: "11111111-1111-4111-8111-111111111111",
            group_id: "g1",
            name: "Ep 1",
            source: "text",
            content: "Alice joined Acme",
            reference_time: "2026-04-01T00:00:00.000Z",
            created_at: "2026-04-01T00:00:01.000Z",
          },
        ],
        entities: [
          {
            uuid: "22222222-2222-4222-8222-222222222222",
            group_id: "g1",
            name: "Alice",
            labels: ["Person"],
            summary: "Engineer",
            created_at: "2026-04-01T00:00:02.000Z",
          },
          {
            uuid: "33333333-3333-4333-8333-333333333333",
            group_id: "g1",
            name: "Acme",
            labels: ["Organization"],
            summary: "Software company",
            created_at: "2026-04-01T00:00:03.000Z",
          },
        ],
        episode_entities: [
          {
            group_id: "g1",
            episode_uuid: "11111111-1111-4111-8111-111111111111",
            entity_uuid: "22222222-2222-4222-8222-222222222222",
            created_at: "2026-04-01T00:00:04.000Z",
          },
        ],
        edges: [
          {
            uuid: "44444444-4444-4444-8444-444444444444",
            group_id: "g1",
            source_node_uuid: "22222222-2222-4222-8222-222222222222",
            target_node_uuid: "33333333-3333-4333-8333-333333333333",
            name: "WORKS_AT",
            fact: "Alice works at Acme",
            episodes: ["11111111-1111-4111-8111-111111111111"],
            created_at: "2026-04-01T00:00:05.000Z",
            valid_at: "2026-04-01T00:00:00.000Z",
            invalid_at: null,
            expired_at: null,
          },
        ],
      };
    }

    it("--dry-run writes JSONL checkpoint and logs counts while making 0 HTTP calls", async () => {
      const { storage, files } = createMemoryStorage();
      const logs: string[] = [];
      let fetchCalls = 0;

      const options = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--group-id",
        "g1",
        "--checkpoint",
        "test-export.jsonl",
        "--dry-run",
      ]);

      const result = await runMigration(options, {
        storage,
        sourceFactory: async () => ({
          exportAll: async () => buildSampleRawExport(),
        }),
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response("unexpected", { status: 500 });
        }) as typeof fetch,
        log: (line) => logs.push(line),
      });

      expect(fetchCalls).toBe(0);
      expect(result.dryRun).toBe(true);
      expect(result.counts).toEqual({
        episodes: 1,
        entities: 2,
        episode_entities: 1,
        edges: 1,
      });
      expect(result.uploadedBatches).toBe(0);
      expect(files.has("test-export.jsonl")).toBe(true);
      expect(files.has(getCheckpointStatePath("test-export.jsonl"))).toBe(false);

      const loggedSummary = JSON.parse(logs[0] ?? "{}") as {
        dry_run: boolean;
        counts: Record<string, number>;
      };
      expect(loggedSummary.dry_run).toBe(true);
      expect(loggedSummary.counts).toEqual({
        episodes: 1,
        entities: 2,
        episode_entities: 1,
        edges: 1,
      });
    });

    it("--resume skips completed batches in <checkpoint>.state.json and uploads remaining batches in FK order", async () => {
      const { storage, files } = createMemoryStorage();
      const logs: string[] = [];
      const uploadedBatchKindsAttempt1: string[] = [];
      const seenHeaders: Array<Record<string, string>> = [];

      const baseArgs = [
        "--source",
        "falkordb",
        "--uri",
        "redis://localhost:6379",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "gcf_0123456789abcdef_secret",
        "--tenant-id",
        "tenant-1",
        "--group-id",
        "g1",
        "--checkpoint",
        "resume-test.jsonl",
        "--batch-size",
        "1",
        "--max-retries",
        "0",
      ];

      // Total batches with batch-size=1: 1 episode + 2 entities + 1 mention + 1 edge = 5 batches (indices 0..4)
      // Simulate failure on batch index 2 (second entity).
      let callCount1 = 0;
      await expect(
        runMigration(
          parseCliArgs(baseArgs, {
            CF_ACCESS_CLIENT_ID: "access-id",
            CF_ACCESS_CLIENT_SECRET: "access-secret",
          }),
          {
            storage,
            sourceFactory: async () => ({
              exportAll: async () => buildSampleRawExport(),
            }),
            fetchImpl: (async (_url, init) => {
              const headersObj = (init?.headers ?? {}) as Record<string, string>;
              seenHeaders.push(headersObj);
              const body = JSON.parse(String(init?.body ?? "{}")) as {
                episodes: unknown[];
                entities: unknown[];
                episode_entities: unknown[];
                edges: unknown[];
              };
              const kind =
                body.episodes.length > 0
                  ? "episodes"
                  : body.entities.length > 0
                    ? "entities"
                    : body.episode_entities.length > 0
                      ? "episode_entities"
                      : "edges";
              uploadedBatchKindsAttempt1.push(kind);
              callCount1 += 1;
              if (callCount1 === 3) {
                return new Response("upstream timeout", { status: 502 });
              }
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }) as typeof fetch,
            log: (line) => logs.push(line),
            nowIso: () => "2026-06-01T00:00:00.000Z",
          },
        ),
      ).rejects.toThrow(/Batch 2 \(entities, 1 records\) failed with HTTP 502/);

      expect(uploadedBatchKindsAttempt1).toEqual(["episodes", "entities", "entities"]);
      expect(seenHeaders[0]?.Authorization).toBe("Bearer gcf_0123456789abcdef_secret");
      expect(seenHeaders[0]?.["CF-Access-Client-Id"]).toBe("access-id");
      expect(seenHeaders[0]?.["CF-Access-Client-Secret"]).toBe("access-secret");

      const stateAfterFail = JSON.parse(
        files.get(getCheckpointStatePath("resume-test.jsonl")) ?? "{}",
      ) as MigrationCheckpointState;
      expect(stateAfterFail.completed_batch_indices).toEqual([0, 1]);
      expect(stateAfterFail.total_batches).toBe(5);

      // Now retry with --resume (no source/uri passed, and sourceFactory throws if called!)
      const uploadedBatchKindsAttempt2: string[] = [];
      const resumeOpts = parseCliArgs([
        "--resume",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "gcf_0123456789abcdef_secret",
        "--tenant-id",
        "tenant-1",
        "--group-id",
        "g1",
        "--checkpoint",
        "resume-test.jsonl",
        "--batch-size",
        "1",
      ]);

      const resumeResult = await runMigration(resumeOpts, {
        storage,
        sourceFactory: async () => {
          throw new Error("sourceFactory should not be called when resuming from existing JSONL");
        },
        fetchImpl: (async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            episodes: unknown[];
            entities: unknown[];
            episode_entities: unknown[];
            edges: unknown[];
          };
          const kind =
            body.episodes.length > 0
              ? "episodes"
              : body.entities.length > 0
                ? "entities"
                : body.episode_entities.length > 0
                  ? "episode_entities"
                  : "edges";
          uploadedBatchKindsAttempt2.push(kind);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
        log: (line) => logs.push(line),
        nowIso: () => "2026-06-01T00:01:00.000Z",
      });

      expect(uploadedBatchKindsAttempt2).toEqual(["entities", "episode_entities", "edges"]);
      expect(resumeResult.skippedBatches).toBe(2);
      expect(resumeResult.uploadedBatches).toBe(3);
      expect(resumeResult.uploadedRecords).toBe(3);

      const finalState = JSON.parse(
        files.get(getCheckpointStatePath("resume-test.jsonl")) ?? "{}",
      ) as MigrationCheckpointState;
      expect(finalState.completed_batch_indices).toEqual([0, 1, 2, 3, 4]);
    });

    it("rejects --resume when --batch-size differs from checkpoint state", async () => {
      const { storage } = createMemoryStorage({
        "mismatch.jsonl": "",
        "mismatch.jsonl.state.json": JSON.stringify({
          version: 1,
          checkpoint_path: "mismatch.jsonl",
          group_id: "main",
          batch_size: 10,
          total_batches: 0,
          completed_batch_indices: [],
          counts: { episodes: 0, entities: 0, episode_entities: 0, edges: 0 },
          updated_at: "2026-06-01T00:00:00.000Z",
        }),
      });

      const opts = parseCliArgs([
        "--resume",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "gcf_0123456789abcdef_secret",
        "--checkpoint",
        "mismatch.jsonl",
        "--batch-size",
        "20",
      ]);

      await expect(runMigration(opts, { storage })).rejects.toThrow(CliValidationError);
    });
  });

  describe("throttling, retry & backoff", () => {
    function buildTwoBatchRawExport(): RawSourceExport {
      return {
        episodes: [
          {
            uuid: "11111111-1111-4111-8111-111111111111",
            group_id: "g1",
            name: "Ep 1",
            source: "text",
            content: "Alice joined Acme",
            reference_time: "2026-04-01T00:00:00.000Z",
            created_at: "2026-04-01T00:00:01.000Z",
          },
        ],
        entities: [
          {
            uuid: "22222222-2222-4222-8222-222222222222",
            group_id: "g1",
            name: "Alice",
            labels: ["Person"],
            summary: "Engineer",
            created_at: "2026-04-01T00:00:02.000Z",
          },
        ],
        episode_entities: [],
        edges: [],
      };
    }

    it("parses numeric and HTTP-date Retry-After headers", () => {
      expect(parseRetryAfterMs("3", 1_000_000)).toBe(3000);
      expect(parseRetryAfterMs("120", 1_000_000)).toBe(60_000);
      expect(
        parseRetryAfterMs("Wed, 01 Apr 2026 00:00:05 GMT", Date.parse("2026-04-01T00:00:00.000Z")),
      ).toBe(5000);
      expect(parseRetryAfterMs("not-a-date", 1_000_000)).toBeNull();
      expect(parseRetryAfterMs(null, 1_000_000)).toBeNull();
    });

    it("retries HTTP 429 (honoring Retry-After) and HTTP 502 (exponential backoff)", async () => {
      const { storage, files } = createMemoryStorage();
      const sleeps: number[] = [];
      const warns: string[] = [];
      let call = 0;

      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "fg_key_secret",
        "--checkpoint",
        "retry-ok.jsonl",
        "--max-retries",
        "3",
        "--retry-base-ms",
        "500",
      ]);

      const result = await runMigration(opts, {
        storage,
        sourceFactory: async () => ({ exportAll: async () => buildTwoBatchRawExport() }),
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        warn: (line) => warns.push(line),
        fetchImpl: (async () => {
          call += 1;
          if (call === 1) {
            return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
          }
          if (call === 3) {
            return new Response(JSON.stringify({ error: "provider_request_failed" }), {
              status: 502,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
        log: () => {},
      });

      expect(result.uploadedBatches).toBe(2);
      expect(call).toBe(4);
      expect(sleeps).toEqual([3000, 500]);
      expect(warns.some((w) => w.includes("[retry] Batch 0") && w.includes("HTTP 429"))).toBe(true);
      expect(warns.some((w) => w.includes("[retry] Batch 1") && w.includes("HTTP 502"))).toBe(true);

      const finalState = JSON.parse(
        files.get(getCheckpointStatePath("retry-ok.jsonl")) ?? "{}",
      ) as MigrationCheckpointState;
      expect(finalState.completed_batch_indices).toEqual([0, 1]);
    });

    it("retries transient network errors and applies --delay-ms only between batches", async () => {
      const { storage } = createMemoryStorage();
      const sleeps: number[] = [];
      let call = 0;

      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "fg_key_secret",
        "--checkpoint",
        "delay-net.jsonl",
        "--delay-ms",
        "150",
        "--max-retries",
        "2",
        "--retry-base-ms",
        "200",
      ]);

      const result = await runMigration(opts, {
        storage,
        sourceFactory: async () => ({ exportAll: async () => buildTwoBatchRawExport() }),
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        warn: () => {},
        fetchImpl: (async () => {
          call += 1;
          if (call === 1) {
            throw new Error("socket hang up");
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
        log: () => {},
      });

      expect(result.uploadedBatches).toBe(2);
      // 1 retry sleep (200ms) for batch 0, then 1 inter-batch delay (150ms), and NO sleep after batch 1.
      expect(sleeps).toEqual([200, 150]);
    });

    it("does not retry non-retryable HTTP 400/403 errors", async () => {
      const { storage } = createMemoryStorage();
      const sleeps: number[] = [];
      let call = 0;

      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "fg_key_secret",
        "--checkpoint",
        "no-retry-403.jsonl",
        "--max-retries",
        "5",
      ]);

      await expect(
        runMigration(opts, {
          storage,
          sourceFactory: async () => ({ exportAll: async () => buildTwoBatchRawExport() }),
          sleepImpl: async (ms) => {
            sleeps.push(ms);
          },
          warn: () => {},
          fetchImpl: (async () => {
            call += 1;
            return new Response("forbidden", { status: 403 });
          }) as typeof fetch,
          log: () => {},
        }),
      ).rejects.toThrow(/Batch 0 \(episodes, 1 records\) failed with HTTP 403/);

      expect(call).toBe(1);
      expect(sleeps).toEqual([]);
    });

    it("throws after exhausting maxRetries while keeping completed prior batches in state", async () => {
      const { storage, files } = createMemoryStorage();
      const sleeps: number[] = [];
      let call = 0;

      const opts = parseCliArgs([
        "--source",
        "neo4j",
        "--uri",
        "bolt://localhost:7687",
        "--target",
        "https://graphiti.example.workers.dev",
        "--api-key",
        "fg_key_secret",
        "--checkpoint",
        "exhaust.jsonl",
        "--max-retries",
        "2",
        "--retry-base-ms",
        "100",
      ]);

      await expect(
        runMigration(opts, {
          storage,
          sourceFactory: async () => ({ exportAll: async () => buildTwoBatchRawExport() }),
          sleepImpl: async (ms) => {
            sleeps.push(ms);
          },
          warn: () => {},
          fetchImpl: (async () => {
            call += 1;
            if (call === 1) {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }
            return new Response("upstream throttled", { status: 502 });
          }) as typeof fetch,
          log: () => {},
        }),
      ).rejects.toThrow(/Batch 1 \(entities, 1 records\) failed with HTTP 502/);

      // 1 call for batch 0 + 3 attempts (initial + 2 retries) for batch 1
      expect(call).toBe(4);
      expect(sleeps).toEqual([100, 200]);

      const state = JSON.parse(
        files.get(getCheckpointStatePath("exhaust.jsonl")) ?? "{}",
      ) as MigrationCheckpointState;
      expect(state.completed_batch_indices).toEqual([0]);
    });
  });
});
