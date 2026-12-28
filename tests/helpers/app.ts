import { env as workerEnv } from "cloudflare:workers";
import type { Hono } from "hono";
import type { AIProviderBundle } from "../../src/ai/provider";
import { createApp } from "../../src/index";
import type { HonoAppEnv } from "../../src/middleware/auth";
import type { AppEnv, RateLimitBinding } from "../../src/types/env";
import { TenantVectorizeClient } from "../../src/vector/client";
import { createMockAIProviders, createTestAIProviders, type TestAIProvidersOptions } from "./ai";
import { DEFAULT_TEST_NOW_MS } from "./constants";
import { MockVectorize } from "./mock-vectorize";
import { createStubWorkflowBindings, type StubWorkflowBindings } from "./workflows";

const DEFAULT_TEST_BASE_URL = "https://flaregraph.test";
export const MCP_ACCEPT_HEADER = "application/json, text/event-stream";

export interface CreateTestHarnessOptions {
  baseEnv?: AppEnv;
  envOverrides?: Partial<AppEnv>;
  vectorize?: MockVectorize;
  ai?: AIProviderBundle | TestAIProvidersOptions;
  workflows?: StubWorkflowBindings;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TestHarness {
  app: Hono<HonoAppEnv>;
  env: AppEnv;
  vectorize: MockVectorize;
  vectorClient: TenantVectorizeClient;
  ai: AIProviderBundle;
  workflows: StubWorkflowBindings;
  nowMs: () => number;
  setNowMs: (next: number) => void;
  setAiOverrides: (overrides: Partial<AIProviderBundle>) => void;
}

/**
 * Always-allow Workers Rate Limiting fake so suites issuing many requests are not
 * throttled; rate-limit suites override `ANON_RATE_LIMITER` / `TENANT_RATE_LIMITER`.
 */
export function createPermissiveRateLimiter(): RateLimitBinding {
  return { limit: async () => ({ success: true }) };
}

function isAIProviderBundle(
  value: AIProviderBundle | TestAIProvidersOptions | undefined,
): value is AIProviderBundle {
  return (
    value !== undefined &&
    "embedding" in value &&
    "extraction" in value &&
    "decision" in value &&
    typeof (value as AIProviderBundle).embedding?.embed === "function" &&
    typeof (value as AIProviderBundle).extraction?.extractStructured === "function" &&
    typeof (value as AIProviderBundle).decision?.decideYesNo === "function"
  );
}

/**
 * Creates a fully wired Workers/Miniflare test harness with Hono `app`,
 * in-memory `MockVectorize`, deterministic AI providers, stubbed workflows,
 * and controllable clock.
 */
export function createTestHarness(opts: CreateTestHarnessOptions = {}): TestHarness {
  const baseEnv = opts.baseEnv ?? (workerEnv as unknown as AppEnv);
  let currentNowMs = opts.nowMs ?? DEFAULT_TEST_NOW_MS;

  const vectorize =
    opts.vectorize ??
    new MockVectorize({
      indexedMetadataKeys: ["tenant_id", "group_id", "kind"],
    });
  const vectorClient = new TenantVectorizeClient(vectorize);

  let ai: AIProviderBundle = isAIProviderBundle(opts.ai) ? opts.ai : createTestAIProviders(opts.ai);

  const workflows = opts.workflows ?? createStubWorkflowBindings();

  const testEnv: AppEnv = {
    ...baseEnv,
    ANON_RATE_LIMITER: createPermissiveRateLimiter(),
    TENANT_RATE_LIMITER: createPermissiveRateLimiter(),
    ...workflows.envBindings,
    ...opts.envOverrides,
  };

  const app = createApp({
    authOptions: {
      fetchImpl: opts.fetchImpl,
      nowMs: () => currentNowMs,
    },
    depsFactory: (runtimeEnv) => ({
      db: runtimeEnv.DB,
      vectorize: vectorClient,
      ai,
      nowMs: () => currentNowMs,
    }),
  });

  return {
    app,
    env: testEnv,
    vectorize,
    vectorClient,
    get ai() {
      return ai;
    },
    workflows,
    nowMs: () => currentNowMs,
    setNowMs: (next: number) => {
      currentNowMs = next;
    },
    setAiOverrides: (overrides: Partial<AIProviderBundle>) => {
      ai = createMockAIProviders({
        embedding: overrides.embedding ?? ai.embedding,
        extraction: overrides.extraction ?? ai.extraction,
        decision: overrides.decision ?? ai.decision,
      });
    },
  };
}

export interface RestRequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  baseUrl?: string;
}

/**
 * Issues a REST request against a Hono `app` using `app.fetch` and parses any JSON body.
 */
export async function restRequest<T = Record<string, unknown>>(
  app: Hono<HonoAppEnv>,
  env: AppEnv,
  path: string,
  options: RestRequestOptions = {},
): Promise<{ res: Response; data: T }> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (typeof options.body === "string") {
      body = options.body;
    } else {
      body = JSON.stringify(options.body);
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
    }
  }

  const baseUrl = options.baseUrl ?? DEFAULT_TEST_BASE_URL;
  const url =
    path.startsWith("http://") || path.startsWith("https://") ? path : `${baseUrl}${path}`;

  const method = options.method ?? "GET";
  const res = await app.fetch(
    new Request(url, {
      method,
      headers,
      body,
    }),
    env,
    {} as ExecutionContext,
  );

  const text = await res.text();
  if (text.length === 0) {
    throw new Error(
      `Expected JSON response from ${method} ${path} (status ${res.status}), but received empty body`,
    );
  }
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch (err) {
    throw new Error(
      `Failed to parse JSON response from ${method} ${path} (status ${res.status}): ${err instanceof Error ? err.message : String(err)}\nBody: ${text.slice(0, 300)}`,
    );
  }

  return { res, data };
}

export interface JsonRpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result: T;
  error?: JsonRpcErrorPayload;
}

export interface McpToolResponsePayload {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

export interface PostMcpRpcOptions {
  token: string;
  accept?: string | null;
  headers?: Record<string, string>;
  baseUrl?: string;
}

/**
 * Sends a raw JSON-RPC 2.0 POST request to `/mcp`.
 */
export async function postMcpRpc<T = unknown>(
  app: Hono<HonoAppEnv>,
  env: AppEnv,
  body: Record<string, unknown>,
  options: PostMcpRpcOptions,
): Promise<{ res: Response; json: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    "Content-Type": "application/json",
    ...(options.headers ?? {}),
  };

  const accept = options.accept === undefined ? MCP_ACCEPT_HEADER : options.accept;
  if (accept !== null) {
    headers.Accept = accept;
  }

  const baseUrl = options.baseUrl ?? DEFAULT_TEST_BASE_URL;
  const res = await app.fetch(
    new Request(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    env,
    {} as ExecutionContext,
  );

  const text = await res.text();
  let json: JsonRpcResponse<T>;
  try {
    json = JSON.parse(text) as JsonRpcResponse<T>;
  } catch (err) {
    throw new Error(
      `Failed to parse JSON-RPC response from POST /mcp (status ${res.status}): ${err instanceof Error ? err.message : String(err)}\nBody: ${text.slice(0, 300)}`,
    );
  }
  return { res, json };
}

export interface CallMcpToolOptions {
  token: string;
  id?: number | string;
  accept?: string | null;
  headers?: Record<string, string>;
  baseUrl?: string;
}

/**
 * Invokes an MCP tool via `POST /mcp` (`tools/call`) and parses its JSON text payload.
 */
export async function callMcpTool<T = Record<string, unknown>>(
  app: Hono<HonoAppEnv>,
  env: AppEnv,
  name: string,
  args: Record<string, unknown> = {},
  options: CallMcpToolOptions,
): Promise<{ res: Response; raw: McpToolResponsePayload; data: T }> {
  const { res, json } = await postMcpRpc<McpToolResponsePayload>(
    app,
    env,
    {
      jsonrpc: "2.0",
      id: options.id ?? 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    },
    {
      token: options.token,
      accept: options.accept,
      headers: options.headers,
      baseUrl: options.baseUrl,
    },
  );

  if (json.error !== undefined) {
    throw new Error(
      `MCP tool "${name}" returned JSON-RPC error (status ${res.status}, code ${json.error.code}): ${json.error.message}`,
    );
  }
  if (!json.result) {
    throw new Error(`MCP tool "${name}" returned no result payload (status ${res.status})`);
  }

  const raw: McpToolResponsePayload = json.result;
  const text = raw.content?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`MCP tool "${name}" returned no text content (status ${res.status})`);
  }
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch (err) {
    throw new Error(
      `MCP tool "${name}" returned non-JSON text payload (status ${res.status}): ${err instanceof Error ? err.message : String(err)}\nText: ${text.slice(0, 300)}`,
    );
  }

  return { res, raw, data };
}
