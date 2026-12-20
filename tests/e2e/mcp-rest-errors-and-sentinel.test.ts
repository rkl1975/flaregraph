import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AIProviderError } from "../../src/ai/provider";
import { AuthError } from "../../src/auth/scopes";
import { createApp } from "../../src/index";
import { GRAPHITI_MCP_TOOL_NAMES, type GraphitiMcpToolName } from "../../src/mcp/tools";
import { redactText } from "../../src/observability/logger";
import { ServiceError as DirectServiceError, toErrorEnvelope } from "../../src/services/errors";
import { ServiceError as ReexportedServiceError } from "../../src/services/graphiti";
import type { AppEnv } from "../../src/types/env";
import {
  createTestHarness,
  type JsonRpcResponse,
  MCP_ACCEPT_HEADER,
  type McpToolResponsePayload,
  type TestHarness,
} from "../helpers/app";
import { DEFAULT_TEST_NOW_MS, ensureTestMigrations, resetAllTables } from "../helpers/db";
import {
  baseEnv,
  bootstrapTenantAndKeys,
  callMcpTool,
  createE2EMockAIProviders,
  restRequest,
} from "./_parity-helpers";

describe("src/mcp + src/routes: End-to-End Miniflare Worker MCP & REST Parity (Errors & Sentinel)", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    harness = createTestHarness({
      baseEnv,
      nowMs: DEFAULT_TEST_NOW_MS,
      ai: createE2EMockAIProviders(),
    });
  });

  it("9: enforces REST vs MCP error parity across validation, AIProviderError, SQLITE_CONSTRAINT, SyntaxError, raw ZodError, unhandled Error, allowlisted details, and redactor coverage", async () => {
    const { readKey, writeKey } = await bootstrapTenantAndKeys(harness, "tenant-err-parity");

    // 9a. Single ServiceError class identity across services/errors.ts and services/graphiti.ts
    expect(ReexportedServiceError).toBe(DirectServiceError);

    // 9b. ServiceError / AuthError details allowlist drops arbitrary keys and keeps only safe keys per code
    const unknownGroupEnv = toErrorEnvelope(
      new DirectServiceError(400, "unknown_group", "Unregistered group", {
        valid_groups: ["g1"],
        secret_leak: "SECRET_SENTINEL",
        hint: "not-allowed-on-unknown-group",
      }),
    );
    expect(unknownGroupEnv).toEqual({
      status: 400,
      body: {
        error: "unknown_group",
        message: "Unregistered group",
        valid_groups: ["g1"],
      },
    });
    expect(JSON.stringify(unknownGroupEnv)).not.toContain("SECRET_SENTINEL");

    const confirmReqEnv = toErrorEnvelope(
      new AuthError(403, "confirm_token_required", "confirm_token is required"),
    );
    expect(confirmReqEnv).toEqual({
      status: 403,
      body: {
        error: "confirm_token_required",
        message: "confirm_token is required",
        hint: "Call with dry_run=true first",
      },
    });

    const providerServiceEnv = toErrorEnvelope(
      new DirectServiceError(503, "provider_misconfigured", "Missing key", {
        provider: "openai",
        raw_secret: "SECRET_SENTINEL",
      }),
    );
    expect(providerServiceEnv).toEqual({
      status: 503,
      body: {
        error: "provider_misconfigured",
        message: "Missing key",
        provider: "openai",
      },
    });

    // 9c. Redactor covers fg_, fgct_, gcf_, gcfct_, AIza..., sk-..., and Bearer
    const synFg = ["fg", "0123456789abcdef", "A".repeat(32)].join("_");
    const synGcf = ["gcf", "abcdef0123456789", "B".repeat(32)].join("_");
    const synFgct = ["fgct", "C".repeat(24)].join("_");
    const synGcfct = ["gcfct", "D".repeat(24)].join("_");
    const synAiza = `AIza${"E".repeat(35)}`;
    const synSk = `sk-${"proj-"}${"F".repeat(28)}`;
    const synBearer = `Bearer ${"tok_G".repeat(6)}`;
    const redactedSample = redactText(
      [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, synBearer].join(" | "),
    );
    for (const secret of [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, "tok_G"]) {
      expect(redactedSample).not.toContain(secret);
    }
    expect(redactedSample).toContain("fg_[REDACTED]");
    expect(redactedSample).toContain("gcf_[REDACTED]");
    expect(redactedSample).toContain("fgct_[REDACTED]");
    expect(redactedSample).toContain("gcfct_[REDACTED]");
    expect(redactedSample).toContain("AIza[REDACTED]");
    expect(redactedSample).toContain("sk-[REDACTED]");
    expect(redactedSample).toContain("Bearer [REDACTED]");

    // 9d. Malformed client input -> 400 validation_error with ONLY { path, code, message } issues
    const badSearchPayload = { query: "", max_facts: 999 };
    const restValidation = await restRequest<{
      error: string;
      message: string;
      issues: Array<Record<string, unknown>>;
    }>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      body: badSearchPayload,
    });
    const mcpValidation = await callMcpTool<{
      error: string;
      message: string;
      issues: Array<Record<string, unknown>>;
      status: number;
    }>(harness, readKey, "search_memory_facts", badSearchPayload);

    expect(restValidation.res.status).toBe(400);
    expect(mcpValidation.raw.isError).toBe(true);
    expect(mcpValidation.data.status).toBe(400);
    expect(restValidation.data.error).toBe("validation_error");
    expect(restValidation.data.message).toBe("Request validation failed");
    expect(restValidation.data.issues.length).toBeGreaterThanOrEqual(2);
    for (const issue of [...restValidation.data.issues, ...mcpValidation.data.issues]) {
      expect(Object.keys(issue).sort()).toEqual(["code", "message", "path"]);
      expect("received" in issue).toBe(false);
      expect("input" in issue).toBe(false);
    }
    expect({
      error: mcpValidation.data.error,
      message: mcpValidation.data.message,
      issues: mcpValidation.data.issues,
    }).toEqual(restValidation.data);

    // 9e. Invalid JSON body at readJsonBody boundary -> 400 invalid_json
    const badJsonRes = await harness.app.fetch(
      new Request("https://graphiti.test/v1/search/facts", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readKey}`,
          "Content-Type": "application/json",
        },
        body: "{not-valid-json",
      }),
      harness.env,
    );
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.json()).toEqual({
      error: "invalid_json",
      message: "Request body must be valid JSON",
    });

    // 9f. AIProviderError: provider_request_failed (502 sanitized) + 403/503/502 codes on REST & MCP
    const aiCases: Array<{
      code:
        | "provider_request_failed"
        | "unsupported_provider"
        | "ssrf_blocked"
        | "ssrf_redirect_blocked"
        | "provider_misconfigured"
        | "malformed_structured_output"
        | "invalid_decision_output"
        | "invalid_embedding_dimensions";
      expectedStatus: number;
      provider: string;
      rawMessage: string;
      expectedMessage: string;
    }> = [
      {
        code: "provider_request_failed",
        expectedStatus: 502,
        provider: "openai",
        rawMessage: "Upstream 500 SECRET_SENTINEL failure",
        expectedMessage: "Upstream AI provider request failed",
      },
      {
        code: "unsupported_provider",
        expectedStatus: 400,
        provider: "unknown-ai",
        rawMessage: "Unsupported embedding provider 'unknown-ai'",
        expectedMessage: "Unsupported embedding provider 'unknown-ai'",
      },
      {
        code: "ssrf_blocked",
        expectedStatus: 403,
        provider: "openai-compat",
        rawMessage: "Blocked private IPv4 target",
        expectedMessage: "Blocked private IPv4 target",
      },
      {
        code: "ssrf_redirect_blocked",
        expectedStatus: 403,
        provider: "openai-compat",
        rawMessage: "Blocked unsafe redirect target",
        expectedMessage: "Blocked unsafe redirect target",
      },
      {
        code: "provider_misconfigured",
        expectedStatus: 503,
        provider: "gemini",
        rawMessage: "GEMINI_API_KEY is required",
        expectedMessage: "GEMINI_API_KEY is required",
      },
      {
        code: "malformed_structured_output",
        expectedStatus: 502,
        provider: "gemini",
        rawMessage: "Model output failed schema check",
        expectedMessage: "Model output failed schema check",
      },
      {
        code: "invalid_decision_output",
        expectedStatus: 502,
        provider: "workers-ai",
        rawMessage: "Decision output was malformed",
        expectedMessage: "Decision output was malformed",
      },
      {
        code: "invalid_embedding_dimensions",
        expectedStatus: 502,
        provider: "openai",
        rawMessage: "Expected 768 dimensions",
        expectedMessage: "Expected 768 dimensions",
      },
    ];

    for (const tc of aiCases) {
      harness.setAiOverrides({
        embedding: {
          providerName: tc.provider,
          model: "test-embed",
          async embed() {
            throw new AIProviderError(tc.code, tc.provider, tc.rawMessage);
          },
        },
      });

      const restAi = await restRequest<Record<string, unknown>>(harness, "/v1/search/facts", {
        method: "POST",
        token: readKey,
        body: { query: "Alice" },
      });
      const mcpAi = await callMcpTool<Record<string, unknown>>(
        harness,
        readKey,
        "search_memory_facts",
        { query: "Alice" },
      );

      expect(restAi.res.status).toBe(tc.expectedStatus);
      expect(restAi.data).toEqual({
        error: tc.code,
        provider: tc.provider,
        message: tc.expectedMessage,
      });
      expect(mcpAi.raw.isError).toBe(true);
      expect(mcpAi.data).toEqual({
        error: tc.code,
        provider: tc.provider,
        message: tc.expectedMessage,
        status: tc.expectedStatus,
      });
      expect(JSON.stringify(restAi.data)).not.toContain("SECRET_SENTINEL");
      expect(JSON.stringify(mcpAi.data)).not.toContain("SECRET_SENTINEL");
    }

    // 9g. Raw untagged internal ZodError -> 500 internal_error + request_id on BOTH REST & MCP
    harness.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "mock-768",
        async embed() {
          z.object({ internal_field: z.string() }).parse({ internal_field: 42 });
          return [];
        },
      },
    });
    const restRawZod = await restRequest<Record<string, unknown>>(harness, "/v1/search/facts", {
      method: "POST",
      token: readKey,
      headers: { "X-Request-Id": "req-raw-zod-rest" },
      body: { query: "Alice" },
    });
    const mcpRawZod = await callMcpTool<Record<string, unknown>>(
      harness,
      readKey,
      "search_memory_facts",
      { query: "Alice" },
      1,
      { "X-Request-Id": "req-raw-zod-mcp" },
    );
    expect(restRawZod.res.status).toBe(500);
    expect(restRawZod.res.headers.get("X-Request-Id")).toBe("req-raw-zod-rest");
    expect(restRawZod.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-raw-zod-rest",
    });
    expect(mcpRawZod.raw.isError).toBe(true);
    expect(mcpRawZod.res.headers.get("X-Request-Id")).toBe("req-raw-zod-mcp");
    expect(mcpRawZod.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-raw-zod-mcp",
      status: 500,
    });

    // 9h. Internal upstream SyntaxError (outside readJsonBody) -> 500 internal_error (NOT 400 invalid_json)
    harness.setAiOverrides({
      embedding: {
        providerName: "mock",
        model: "mock-768",
        async embed() {
          throw new SyntaxError("Unexpected token SECRET_SENTINEL in upstream payload");
        },
      },
    });
    const restInternalSyntax = await restRequest<Record<string, unknown>>(
      harness,
      "/v1/search/facts",
      {
        method: "POST",
        token: readKey,
        headers: { "X-Request-Id": "req-syntax-rest" },
        body: { query: "Alice" },
      },
    );
    const mcpInternalSyntax = await callMcpTool<Record<string, unknown>>(
      harness,
      readKey,
      "search_memory_facts",
      { query: "Alice" },
      1,
      { "X-Request-Id": "req-syntax-mcp" },
    );
    expect(restInternalSyntax.res.status).toBe(500);
    expect(restInternalSyntax.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-syntax-rest",
    });
    expect(mcpInternalSyntax.raw.isError).toBe(true);
    expect(mcpInternalSyntax.data).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-syntax-mcp",
      status: 500,
    });
    expect(JSON.stringify(restInternalSyntax.data)).not.toContain("SECRET_SENTINEL");
    expect(JSON.stringify(mcpInternalSyntax.data)).not.toContain("SECRET_SENTINEL");

    // 9i. SQLITE_CONSTRAINT -> 400 constraint_violation with fixed sanitized message on BOTH REST & MCP
    const constraintDb = {
      prepare() {
        throw new Error(
          "D1_ERROR: UNIQUE constraint failed: episodes.tenant_id, episodes.uuid (SECRET_SENTINEL)",
        );
      },
      batch() {
        throw new Error("SQLITE_CONSTRAINT: FOREIGN KEY constraint failed: edges.source_node_uuid");
      },
    } as unknown as D1Database;
    const constraintApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => ({
        db: constraintDb,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      }),
    });

    const restConstraintRes = await constraintApp.fetch(
      new Request("https://graphiti.test/v1/episodes", {
        method: "GET",
        headers: { Authorization: `Bearer ${writeKey}` },
      }),
      harness.env,
    );
    expect(restConstraintRes.status).toBe(400);
    const restConstraintBody = (await restConstraintRes.json()) as Record<string, unknown>;
    expect(restConstraintBody).toEqual({
      error: "constraint_violation",
      message: "Database constraint violation",
    });
    expect(JSON.stringify(restConstraintBody)).not.toContain("episodes");
    expect(JSON.stringify(restConstraintBody)).not.toContain("SECRET_SENTINEL");

    const mcpConstraintRes = await constraintApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writeKey}`,
          Accept: MCP_ACCEPT_HEADER,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_episodes", arguments: {} },
        }),
      }),
      harness.env,
    );
    expect(mcpConstraintRes.status).toBe(200);
    const mcpConstraintRpc =
      (await mcpConstraintRes.json()) as JsonRpcResponse<McpToolResponsePayload>;
    expect(mcpConstraintRpc.result.isError).toBe(true);
    const mcpConstraintText = mcpConstraintRpc.result.content[0]?.text ?? "";
    expect(JSON.parse(mcpConstraintText)).toEqual({
      error: "constraint_violation",
      message: "Database constraint violation",
      status: 400,
    });
    expect(mcpConstraintText).not.toContain("episodes");
    expect(mcpConstraintText).not.toContain("SECRET_SENTINEL");
  });

  it("10: SECRET_SENTINEL leak sweep across ALL 15 MCP tools, ALL REST routes, and app.onError", async () => {
    const { adminKey } = await bootstrapTenantAndKeys(harness, "tenant-sentinel");
    const bootstrapToken = baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "";
    const SENTINEL = "SECRET_SENTINEL";

    const throwingDb = {
      prepare() {
        throw new Error(SENTINEL);
      },
      batch() {
        throw new Error(SENTINEL);
      },
      exec() {
        throw new Error(SENTINEL);
      },
    } as unknown as D1Database;

    const throwingWorkflow = {
      async create() {
        throw new Error(SENTINEL);
      },
      async get() {
        throw new Error(SENTINEL);
      },
    } as unknown as Workflow;

    const sentinelEnv: AppEnv = {
      ...harness.env,
      FEATURE_BULK_REEMBED: "true",
      ADD_EPISODE_WORKFLOW: throwingWorkflow,
      BUILD_COMMUNITIES_WORKFLOW: throwingWorkflow,
      REEMBED_GRAPH_WORKFLOW: throwingWorkflow,
    };

    const sentinelApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => ({
        db: throwingDb,
        vectorize: harness.vectorClient,
        ai: harness.ai,
        env: sentinelEnv,
        nowMs: () => DEFAULT_TEST_NOW_MS,
      }),
    });

    // 10a. Sweep ALL 15 MCP tools
    const mcpToolPayloads: Record<GraphitiMcpToolName, Record<string, unknown>> = {
      add_memory: { name: "ep", episode_body: "body" },
      search_memory_facts: { query: "alice" },
      search_nodes: { query: "alice" },
      add_triplet: {
        source_entity: { name: "A" },
        target_entity: { name: "B" },
        edge: { name: "REL", fact: "A rel B" },
      },
      get_episodes: {},
      delete_episode: { uuid: "11111111-1111-4111-8111-111111111111", dry_run: true },
      get_entity_edge: { uuid: "22222222-2222-4222-8222-222222222222" },
      delete_entity_edge: { uuid: "22222222-2222-4222-8222-222222222222", dry_run: true },
      get_episode_entities: { uuid: "11111111-1111-4111-8111-111111111111" },
      build_communities: { group_id: "main", dry_run: true },
      summarize_saga: { saga_name: "career" },
      clear_graph: { dry_run: true },
      get_status: {},
      register_group: { group_id: "main" },
      list_groups: {},
    };

    const sweptTools: string[] = [];
    for (const toolName of GRAPHITI_MCP_TOOL_NAMES) {
      const reqId = `req-mcp-${toolName}`;
      const res = await sentinelApp.fetch(
        new Request("https://graphiti.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminKey}`,
            Accept: MCP_ACCEPT_HEADER,
            "Content-Type": "application/json",
            "X-Request-Id": reqId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: mcpToolPayloads[toolName] },
          }),
        }),
        sentinelEnv,
      );
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain(SENTINEL);
      const rpc = JSON.parse(rawText) as JsonRpcResponse<McpToolResponsePayload>;
      expect(rpc.result.isError).toBe(true);
      const payload = JSON.parse(rpc.result.content[0]?.text ?? "{}") as Record<string, unknown>;
      expect(payload).toEqual({
        error: "internal_error",
        message: "Internal server error",
        request_id: reqId,
        status: 500,
      });
      sweptTools.push(toolName);
    }
    expect(sweptTools.sort()).toEqual([...GRAPHITI_MCP_TOOL_NAMES].sort());

    // 10b. Sweep ALL 24 REST routes
    const restCases: Array<{
      name: string;
      method: string;
      path: string;
      token: string;
      body?: unknown;
    }> = [
      { name: "status", method: "GET", path: "/v1/status", token: adminKey },
      { name: "list-groups", method: "GET", path: "/v1/groups", token: adminKey },
      {
        name: "register-group",
        method: "POST",
        path: "/v1/groups",
        token: adminKey,
        body: { group_id: "main" },
      },
      {
        name: "add-episode",
        method: "POST",
        path: "/v1/episodes",
        token: adminKey,
        body: { name: "ep", episode_body: "body" },
      },
      {
        name: "add-episode-batch",
        method: "POST",
        path: "/v1/episodes/batch",
        token: adminKey,
        body: { episodes: [{ name: "ep", episode_body: "body" }] },
      },
      { name: "list-episodes", method: "GET", path: "/v1/episodes", token: adminKey },
      {
        name: "episode-entities",
        method: "GET",
        path: "/v1/episodes/11111111-1111-4111-8111-111111111111/entities",
        token: adminKey,
      },
      {
        name: "delete-episode",
        method: "DELETE",
        path: "/v1/episodes/11111111-1111-4111-8111-111111111111?dry_run=true",
        token: adminKey,
      },
      {
        name: "add-triplet",
        method: "POST",
        path: "/v1/triplets",
        token: adminKey,
        body: {
          source_entity: { name: "A" },
          target_entity: { name: "B" },
          edge: { name: "REL", fact: "A rel B" },
        },
      },
      {
        name: "search-facts",
        method: "POST",
        path: "/v1/search/facts",
        token: adminKey,
        body: { query: "alice" },
      },
      {
        name: "search-nodes",
        method: "POST",
        path: "/v1/search/nodes",
        token: adminKey,
        body: { query: "alice" },
      },
      {
        name: "get-edge",
        method: "GET",
        path: "/v1/edges/22222222-2222-4222-8222-222222222222",
        token: adminKey,
      },
      {
        name: "delete-edge",
        method: "DELETE",
        path: "/v1/edges/22222222-2222-4222-8222-222222222222?dry_run=true",
        token: adminKey,
      },
      {
        name: "build-communities",
        method: "POST",
        path: "/v1/communities/build",
        token: adminKey,
        body: { group_id: "main", dry_run: true },
      },
      { name: "list-communities", method: "GET", path: "/v1/communities", token: adminKey },
      {
        name: "summarize-saga",
        method: "POST",
        path: "/v1/sagas/career/summarize",
        token: adminKey,
        body: { group_id: "main" },
      },
      {
        name: "clear-graph",
        method: "POST",
        path: "/v1/graph/clear",
        token: adminKey,
        body: { dry_run: true },
      },
      {
        name: "admin-create-tenant",
        method: "POST",
        path: "/v1/admin/tenants",
        token: bootstrapToken,
        body: { id: "t-new", name: "New Tenant" },
      },
      {
        name: "admin-create-key",
        method: "POST",
        path: "/v1/admin/keys",
        token: adminKey,
        body: { scopes: ["read"] },
      },
      {
        name: "admin-revoke-key",
        method: "POST",
        path: "/v1/admin/keys/0123456789abcdef/revoke",
        token: adminKey,
        body: { dry_run: true },
      },
      { name: "admin-dlq", method: "GET", path: "/v1/admin/dlq", token: adminKey },
      {
        name: "admin-dlq-replay",
        method: "POST",
        path: "/v1/admin/dlq/dlq-1/replay",
        token: adminKey,
      },
      {
        name: "admin-import",
        method: "POST",
        path: "/v1/admin/import",
        token: adminKey,
        body: { episodes: [] },
      },
      {
        name: "admin-reembed",
        method: "POST",
        path: "/v1/admin/reembed",
        token: adminKey,
        body: { group_id: "main", dry_run: true },
      },
    ];

    for (const rc of restCases) {
      const reqId = `req-rest-${rc.name}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${rc.token}`,
        "X-Request-Id": reqId,
      };
      if (rc.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      const res = await sentinelApp.fetch(
        new Request(`https://graphiti.test${rc.path}`, {
          method: rc.method,
          headers,
          ...(rc.body !== undefined ? { body: JSON.stringify(rc.body) } : {}),
        }),
        sentinelEnv,
      );
      expect(res.status, `route ${rc.name} should return 500`).toBe(500);
      const rawText = await res.text();
      expect(rawText, `route ${rc.name} leaked sentinel`).not.toContain(SENTINEL);
      expect(JSON.parse(rawText)).toEqual({
        error: "internal_error",
        message: "Internal server error",
        request_id: reqId,
      });
    }

    // 10c. app.onError delegates to handleRouteError even when depsFactory throws directly
    const throwingFactoryApp = createApp({
      authOptions: { nowMs: () => DEFAULT_TEST_NOW_MS },
      depsFactory: () => {
        throw new Error(SENTINEL);
      },
    });
    const onErrorRes = await throwingFactoryApp.fetch(
      new Request("https://graphiti.test/v1/status", {
        headers: {
          Authorization: `Bearer ${adminKey}`,
          "X-Request-Id": "req-on-error",
        },
      }),
      harness.env,
    );
    expect(onErrorRes.status).toBe(500);
    const onErrorText = await onErrorRes.text();
    expect(onErrorText).not.toContain(SENTINEL);
    expect(JSON.parse(onErrorText)).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-on-error",
    });

    const mcpOnErrorRes = await throwingFactoryApp.fetch(
      new Request("https://graphiti.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Request-Id": "req-mcp-on-error",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_status", arguments: {} },
        }),
      }),
      harness.env,
    );
    expect(mcpOnErrorRes.status).toBe(500);
    const mcpOnErrorText = await mcpOnErrorRes.text();
    expect(mcpOnErrorText).not.toContain(SENTINEL);
    expect(JSON.parse(mcpOnErrorText)).toEqual({
      error: "internal_error",
      message: "Internal server error",
      request_id: "req-mcp-on-error",
    });
  });
});
