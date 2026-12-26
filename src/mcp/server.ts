import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation";
import type { Hono } from "hono";
import type { AuthContext } from "../auth/types";
import type { HonoAppEnv } from "../middleware/auth";
import {
  BODY_LIMIT_64KB,
  createJsonBodyLimit,
  createServiceRouter,
  type DepsFactory,
  getAuthContext,
  getContextRequestId,
  handleRouteError,
} from "../routes/_shared";
import type { ServiceRuntimeDeps } from "../services/graphiti";
import { type RegisterGraphitiToolsOptions, registerGraphitiTools } from "./tools";

export interface McpRoutesOptions {
  depsFactory?: DepsFactory;
}

export const MAX_MCP_BATCH_SIZE = 5;

/**
 * Worker-safe JSON Schema validator provider implementing the MCP SDK's
 * `jsonSchemaValidator` interface without `eval` / `new Function` (avoiding
 * Ajv codegen and optional `@cfworker/json-schema` peer dependency issues).
 * Tool inputs are validated strictly by Zod inside `McpServer`.
 */
const workerSafeJsonSchemaValidator: jsonSchemaValidator = {
  getValidator<T>(_schema: JsonSchemaType): JsonSchemaValidator<T> {
    return (input: unknown) => ({
      valid: true,
      data: input as T,
      errorMessage: undefined,
    });
  },
};

export function createMcpServer(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  options?: RegisterGraphitiToolsOptions,
): McpServer {
  const server = new McpServer(
    {
      name: "flaregraph",
      version: "0.1.0",
    },
    {
      jsonSchemaValidator: workerSafeJsonSchemaValidator,
    },
  );
  registerGraphitiTools(server, deps, auth, options);
  return server;
}

export function createMcpRoutes(options?: McpRoutesOptions): Hono<HonoAppEnv> {
  const { router, getDeps } = createServiceRouter(options?.depsFactory);
  const mcpBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  router.post("/mcp", mcpBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      const auth = getAuthContext(c);
      deps = getDeps(c);

      const requestId = getContextRequestId(c);
      const rawBody = await c.req.raw.text();
      if (rawBody.trimStart().startsWith("[")) {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          // Let MCP transport report standard JSON-RPC parse error below.
        }
        if (Array.isArray(parsedBody) && parsedBody.length > MAX_MCP_BATCH_SIZE) {
          return c.json(
            {
              error: "batch_limit_exceeded",
              message: `MCP JSON-RPC batch must not exceed ${MAX_MCP_BATCH_SIZE} requests`,
            },
            400,
          );
        }
      }

      const clonedRequest = new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: c.req.raw.headers,
        body: rawBody,
      });

      const server = createMcpServer(deps, auth, { requestId });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: BODY_LIMIT_64KB,
      });

      await server.connect(transport);
      try {
        return await transport.handleRequest(clonedRequest);
      } finally {
        await server.close();
      }
    } catch (err) {
      return handleRouteError(c, err, deps?.logger);
    }
  });

  const methodNotAllowed = (c: {
    header: (name: string, value: string) => void;
    json: (data: unknown, status: 405) => Response;
  }) => {
    c.header("Allow", "POST");
    return c.json(
      {
        error: "method_not_allowed",
        message: "Method not allowed. Use POST /mcp for stateless Streamable HTTP requests.",
      },
      405,
    );
  };

  router.get("/mcp", (c) => methodNotAllowed(c));
  router.delete("/mcp", (c) => methodNotAllowed(c));

  return router;
}
