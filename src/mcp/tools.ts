import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import { AIProviderError } from "../ai/provider";
import { type AuthContext, AuthError } from "../auth/keys";
import { redactText, type StructuredLogger } from "../observability/logger";
import {
  AddMemorySchema,
  AddTripletSchema,
  BuildCommunitiesSchema,
  ClearGraphSchema,
  DeleteEdgeSchema,
  DeleteEpisodeSchema,
  GetEdgeSchema,
  GetEpisodeEntitiesSchema,
  GetEpisodesSchema,
  GetStatusSchema,
  ListGroupsSchema,
  RegisterGroupSchema,
  SearchFactsSchema,
  SearchNodesSchema,
  SummarizeSagaSchema,
} from "../schemas/graphiti";
import {
  addMemoryService,
  addTripletService,
  buildCommunitiesService,
  clearGraphService,
  deleteEdgeService,
  deleteEpisodeService,
  getEdgeService,
  getEpisodeEntitiesService,
  getEpisodesService,
  getStatusService,
  listGroupsService,
  registerGroupService,
  ServiceError,
  type ServiceRuntimeDeps,
  searchFactsService,
  searchNodesService,
  summarizeSagaService,
} from "../services/graphiti";

export const GRAPHITI_MCP_TOOL_NAMES = [
  "add_memory",
  "search_memory_facts",
  "search_nodes",
  "add_triplet",
  "get_episodes",
  "delete_episode",
  "get_entity_edge",
  "delete_entity_edge",
  "get_episode_entities",
  "build_communities",
  "summarize_saga",
  "clear_graph",
  "get_status",
  "register_group",
  "list_groups",
] as const;

export type GraphitiMcpToolName = (typeof GRAPHITI_MCP_TOOL_NAMES)[number];

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

function toolSuccessResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function toolErrorResult(err: unknown, logger?: StructuredLogger): CallToolResult {
  if (err instanceof AuthError) {
    const payload: Record<string, unknown> = {
      error: err.code,
      message: redactText(err.message),
      status: err.status,
    };
    if (err.code === "confirm_token_required") {
      payload.hint = "Call with dry_run=true first";
    }
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload) }],
    };
  }

  if (err instanceof ServiceError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: err.code,
            message: redactText(err.message),
            status: err.status,
          }),
        },
      ],
    };
  }

  if (err instanceof AIProviderError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: err.code,
            provider: err.provider,
            message: redactText(err.message),
          }),
        },
      ],
    };
  }

  if (err instanceof ZodError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "validation_error",
            message: "Request validation failed",
            issues: err.issues.map((issue) => ({
              path: issue.path.join("."),
              message: redactText(issue.message),
              code: issue.code,
            })),
          }),
        },
      ],
    };
  }

  logger?.error("Unhandled MCP tool error", { error: err });
  const message =
    err instanceof Error && err.message.trim().length > 0
      ? redactText(err.message)
      : "Internal server error";

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "internal_error",
          message,
        }),
      },
    ],
  };
}

async function runTool(
  logger: StructuredLogger,
  fn: () => Promise<unknown>,
): Promise<CallToolResult> {
  try {
    const result = await fn();
    return toolSuccessResult(result);
  } catch (err) {
    return toolErrorResult(err, logger);
  }
}

export function registerGraphitiTools(
  server: McpServer,
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
): void {
  server.registerTool(
    "add_memory",
    {
      description:
        "Queue an episode into the asynchronous AddEpisodeWorkflow for entity/fact extraction and temporal graph persistence.",
      inputSchema: AddMemorySchema,
      annotations: WRITE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => addMemoryService(deps, auth, args)),
  );

  server.registerTool(
    "search_memory_facts",
    {
      description:
        "Hybrid semantic + BM25 + graph traversal search over bi-temporal facts (edges) scoped to the authenticated tenant and allowed groups.",
      inputSchema: SearchFactsSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => searchFactsService(deps, auth, args)),
  );

  server.registerTool(
    "search_nodes",
    {
      description:
        "Hybrid semantic + BM25 + graph traversal search over entity nodes scoped to the authenticated tenant and allowed groups.",
      inputSchema: SearchNodesSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => searchNodesService(deps, auth, args)),
  );

  server.registerTool(
    "add_triplet",
    {
      description:
        "Synchronously persist a source entity, target entity, and connecting bi-temporal fact edge without LLM extraction.",
      inputSchema: AddTripletSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => addTripletService(deps, auth, args)),
  );

  server.registerTool(
    "get_episodes",
    {
      description:
        "List recent episodes for the tenant, optionally filtered by group_id and capped by last_n.",
      inputSchema: GetEpisodesSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => getEpisodesService(deps, auth, args)),
  );

  server.registerTool(
    "delete_episode",
    {
      description:
        "Two-phase destructive episode delete with cascade impact preview (dry_run=true -> confirm_token).",
      inputSchema: DeleteEpisodeSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => deleteEpisodeService(deps, auth, args)),
  );

  server.registerTool(
    "get_entity_edge",
    {
      description: "Fetch a single entity edge (fact) by UUID with tenant and group enforcement.",
      inputSchema: GetEdgeSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => getEdgeService(deps, auth, args)),
  );

  server.registerTool(
    "delete_entity_edge",
    {
      description:
        "Two-phase destructive entity edge delete (dry_run=true -> confirm_token), removing Vectorize vectors before D1 deletion.",
      inputSchema: DeleteEdgeSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => deleteEdgeService(deps, auth, args)),
  );

  server.registerTool(
    "get_episode_entities",
    {
      description:
        "List entities mentioned in a specific episode UUID with tenant and group enforcement.",
      inputSchema: GetEpisodeEntitiesSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => getEpisodeEntitiesService(deps, auth, args)),
  );

  server.registerTool(
    "build_communities",
    {
      description:
        "Queue the on-demand BuildCommunitiesWorkflow to cluster and summarize entity communities for a group.",
      inputSchema: BuildCommunitiesSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => buildCommunitiesService(deps, auth, args)),
  );

  server.registerTool(
    "summarize_saga",
    {
      description: "Synthesize and persist an updated chronological narrative summary for a saga.",
      inputSchema: SummarizeSagaSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => summarizeSagaService(deps, auth, args)),
  );

  server.registerTool(
    "clear_graph",
    {
      description:
        "Two-phase destructive graph clear for a tenant or scoped group_id(s) (requires admin scope and dry_run=true -> confirm_token).",
      inputSchema: ClearGraphSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => clearGraphService(deps, auth, args)),
  );

  server.registerTool(
    "get_status",
    {
      description:
        "Return tenant graph counts, registered groups, active AI providers, capacity warning, and admin-only vector count.",
      inputSchema: GetStatusSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => getStatusService(deps, auth, args)),
  );

  server.registerTool(
    "register_group",
    {
      description:
        "Register a canonical group_id for a project or namespace. Once a tenant has registered groups, writes to unregistered group_ids are rejected with the valid list.",
      inputSchema: RegisterGroupSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => registerGroupService(deps, auth, args)),
  );

  server.registerTool(
    "list_groups",
    {
      description: "List all registered group_ids for the authenticated tenant and allowed groups.",
      inputSchema: ListGroupsSchema,
      annotations: READ_ANNOTATIONS,
    },
    (args) => runTool(deps.logger, () => listGroupsService(deps, auth, args)),
  );
}
