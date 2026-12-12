import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation";
import { Hono } from "hono";
import type { AuthContext } from "../auth/scopes";
import type { HonoAppEnv } from "../middleware/auth";
import {
  BODY_LIMIT_64KB,
  createJsonBodyLimit,
  type DepsFactory,
  getAuthContext,
  getContextRequestId,
  handleRouteError,
  safeGetLoggerFromDepsFactory,
} from "../routes/_shared";
import { resolveServiceDeps, type ServiceRuntimeDeps } from "../services/graphiti";
import { type RegisterGraphitiToolsOptions, registerGraphitiTools } from "./tools";

export interface McpRoutesOptions {
  depsFactory?: DepsFactory;
}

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
  const router = new Hono<HonoAppEnv>();
  const mcpBodyLimit = createJsonBodyLimit(BODY_LIMIT_64KB);

  router.onError((err, c) => {
    const logger = safeGetLoggerFromDepsFactory(options?.depsFactory, c.env);
    return handleRouteError(c, err, logger);
  });

  router.post("/mcp", mcpBodyLimit, async (c) => {
    let deps: ServiceRuntimeDeps | undefined;
    try {
      const auth = getAuthContext(c);

      const overrides = options?.depsFactory?.(c.env);
      deps = resolveServiceDeps(c.env, overrides);

      const requestId = getContextRequestId(c);
      const server = createMcpServer(deps, auth, { requestId });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: BODY_LIMIT_64KB,
      });

      await server.connect(transport);
      try {
        return await transport.handleRequest(c.req.raw);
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
