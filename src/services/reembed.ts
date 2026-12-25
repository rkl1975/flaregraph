import { assertGroupAllowed, requireScope } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { isFeatureFlagEnabled } from "../config/env";
import { ReembedGraphSchema } from "../schemas/synthesis";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { parseInput } from "./errors";
import {
  requireWorkflowBinding,
  resolveServiceTenantId,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export interface ReembedGraphResultResponse {
  workflow_id: string;
  tenant_id: string;
  group_id: string;
  status: "queued";
}

export async function reembedGraphService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<IssueConfirmTokenResult | ReembedGraphResultResponse> {
  requireScope(auth, "admin");
  if (!isFeatureFlagEnabled(deps.env.FEATURE_BULK_REEMBED)) {
    throw new AuthError(403, "feature_disabled", "Bulk re-embedding is disabled");
  }
  const parsed = parseInput(ReembedGraphSchema, input);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);
  assertGroupAllowed(auth, parsed.group_id);

  const confirmSecret = deps.env.CONFIRM_TOKEN_SECRET;
  if (!confirmSecret || confirmSecret.trim().length === 0) {
    throw new AuthError(503, "server_misconfigured", "CONFIRM_TOKEN_SECRET is not configured");
  }

  const workflow = requireWorkflowBinding(
    deps.env.REEMBED_GRAPH_WORKFLOW,
    "REEMBED_GRAPH_WORKFLOW",
    "REEMBED_GRAPH_WORKFLOW binding is missing",
  );

  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "reembed_graph",
    params: { tenant_id: tenantId, group_id: parsed.group_id },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    secret: confirmSecret,
    nowMs: deps.nowMs?.(),
    getImpact: async () => {
      const [entRow, edgeRow, commRow] = await Promise.all([
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM entities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM edges WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
        deps.db
          .prepare("SELECT COUNT(*) AS count FROM communities WHERE tenant_id = ? AND group_id = ?")
          .bind(tenantId, parsed.group_id)
          .first<{ count: number }>(),
      ]);

      const entities = Number(entRow?.count ?? 0);
      const edges = Number(edgeRow?.count ?? 0);
      const communities = Number(commRow?.count ?? 0);
      return {
        entities,
        edges,
        communities,
        total_vectors: entities + edges + communities,
      };
    },
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  const instance = await workflow.create({
    params: {
      tenantId,
      groupId: parsed.group_id,
    },
  });

  return {
    workflow_id: instance.id,
    tenant_id: tenantId,
    group_id: parsed.group_id,
    status: "queued",
  };
}
