import {
  type AuthContext,
  AuthError,
  assertGroupAllowed,
  resolveReadableGroupIds,
} from "../auth/keys";
import { resolveTargetTenantId } from "../db/tenants";

export const DEFAULT_TRAVERSAL_MAX_HOPS = 2;
export const HARD_CAP_TRAVERSAL_HOPS = 3;
export const DEFAULT_TRAVERSAL_MAX_VISITED = 200;
export const HARD_CAP_TRAVERSAL_VISITED = 200;

export interface TraverseGraphParams {
  centerNodeUuid: string;
  groupIds?: string[];
  maxHops?: number;
  maxVisited?: number;
  onlyActive?: boolean;
  edgeTypes?: string[];
  tenantId?: string;
}

export interface GraphTraversalResult {
  nodeDistances: Map<string, number>;
  edgeDistances: Map<string, number>;
}

interface TraversalRow {
  node_uuid: string;
  edge_uuid: string;
  hop: number;
}

function clampMaxHops(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_TRAVERSAL_MAX_HOPS;
  }
  return Math.min(Math.max(1, Math.floor(requested)), HARD_CAP_TRAVERSAL_HOPS);
}

function clampMaxVisited(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_TRAVERSAL_MAX_VISITED;
  }
  return Math.min(Math.max(1, Math.floor(requested)), HARD_CAP_TRAVERSAL_VISITED);
}

function buildEdgePredicates(
  alias: string,
  tenantId: string,
  allowedGroups: string[] | null,
  onlyActive: boolean,
  edgeTypes: string[] | undefined,
): { clauses: string[]; bindings: unknown[] } {
  const clauses = [`${alias}.tenant_id = ?`];
  const bindings: unknown[] = [tenantId];

  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    clauses.push(`${alias}.group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  if (onlyActive) {
    clauses.push(`${alias}.invalid_at IS NULL`);
  }

  if (edgeTypes && edgeTypes.length > 0) {
    const placeholders = edgeTypes.map(() => "?").join(", ");
    clauses.push(`${alias}.name IN (${placeholders})`);
    bindings.push(...edgeTypes);
  }

  return { clauses, bindings };
}

export async function traverseGraphFromCenter(
  db: D1Database,
  auth: AuthContext,
  params: TraverseGraphParams,
): Promise<GraphTraversalResult> {
  if (typeof params.centerNodeUuid !== "string" || params.centerNodeUuid.length === 0) {
    throw new AuthError(400, "invalid_input", "centerNodeUuid must be a non-empty string");
  }

  const allowedGroups = resolveReadableGroupIds(auth, params.groupIds);

  let normalizedEdgeTypes: string[] | undefined;
  if (params.edgeTypes !== undefined) {
    for (const edgeType of params.edgeTypes) {
      if (typeof edgeType !== "string" || edgeType.length === 0) {
        throw new AuthError(400, "invalid_input", "edgeTypes entries must be non-empty strings");
      }
    }
    if (params.edgeTypes.length > 0) {
      normalizedEdgeTypes = Array.from(new Set(params.edgeTypes));
    }
  }

  const effectiveRequestedTenantId =
    params.tenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);

  const centerNode = await db
    .prepare("SELECT uuid, group_id FROM entities WHERE tenant_id = ? AND uuid = ? LIMIT 1")
    .bind(tenantId, params.centerNodeUuid)
    .first<{ uuid: string; group_id: string }>();

  if (!centerNode) {
    return { nodeDistances: new Map(), edgeDistances: new Map() };
  }

  assertGroupAllowed(auth, centerNode.group_id);

  if (allowedGroups !== null && !allowedGroups.includes(centerNode.group_id)) {
    return { nodeDistances: new Map(), edgeDistances: new Map() };
  }

  const maxHops = clampMaxHops(params.maxHops);
  const maxVisited = clampMaxVisited(params.maxVisited);
  const onlyActive = params.onlyActive === true;

  const baseFilter = buildEdgePredicates(
    "e",
    tenantId,
    allowedGroups,
    onlyActive,
    normalizedEdgeTypes,
  );
  const recursiveFilter = buildEdgePredicates(
    "e",
    tenantId,
    allowedGroups,
    onlyActive,
    normalizedEdgeTypes,
  );

  const centerUuid = centerNode.uuid;

  const sql = `
    WITH RECURSIVE traversal(node_uuid, edge_uuid, hop, visited_path) AS (
      SELECT
        CASE
          WHEN e.source_node_uuid = ? THEN e.target_node_uuid
          ELSE e.source_node_uuid
        END AS node_uuid,
        e.uuid AS edge_uuid,
        1 AS hop,
        ',' || ? || ',' ||
          CASE
            WHEN e.source_node_uuid = ? THEN e.target_node_uuid
            ELSE e.source_node_uuid
          END || ',' AS visited_path
      FROM edges e
      WHERE ${baseFilter.clauses.join(" AND ")}
        AND (e.source_node_uuid = ? OR e.target_node_uuid = ?)
        AND CASE
              WHEN e.source_node_uuid = ? THEN e.target_node_uuid
              ELSE e.source_node_uuid
            END != ?

      UNION ALL

      SELECT
        CASE
          WHEN e.source_node_uuid = t.node_uuid THEN e.target_node_uuid
          ELSE e.source_node_uuid
        END AS node_uuid,
        e.uuid AS edge_uuid,
        t.hop + 1 AS hop,
        t.visited_path ||
          CASE
            WHEN e.source_node_uuid = t.node_uuid THEN e.target_node_uuid
            ELSE e.source_node_uuid
          END || ',' AS visited_path
      FROM traversal t
      JOIN edges e
        ON ${recursiveFilter.clauses.join(" AND ")}
       AND (e.source_node_uuid = t.node_uuid OR e.target_node_uuid = t.node_uuid)
      WHERE t.hop < ?
        AND instr(
              t.visited_path,
              ',' || CASE
                       WHEN e.source_node_uuid = t.node_uuid THEN e.target_node_uuid
                       ELSE e.source_node_uuid
                     END || ','
            ) = 0
      LIMIT ?
    )
    SELECT
      node_uuid,
      edge_uuid,
      hop
    FROM traversal
    ORDER BY hop ASC, node_uuid ASC, edge_uuid ASC
  `;

  const bindings: unknown[] = [
    centerUuid,
    centerUuid,
    centerUuid,
    ...baseFilter.bindings,
    centerUuid,
    centerUuid,
    centerUuid,
    centerUuid,
    ...recursiveFilter.bindings,
    maxHops,
    maxVisited,
  ];

  const result = await db
    .prepare(sql)
    .bind(...bindings)
    .all<TraversalRow>();

  const nodeDistances = new Map<string, number>();
  const edgeDistances = new Map<string, number>();
  nodeDistances.set(centerUuid, 0);

  for (const row of result.results) {
    const existingNodeHop = nodeDistances.get(row.node_uuid);
    if (existingNodeHop === undefined || row.hop < existingNodeHop) {
      nodeDistances.set(row.node_uuid, row.hop);
    }

    const existingEdgeHop = edgeDistances.get(row.edge_uuid);
    if (existingEdgeHop === undefined || row.hop < existingEdgeHop) {
      edgeDistances.set(row.edge_uuid, row.hop);
    }
  }

  return { nodeDistances, edgeDistances };
}
