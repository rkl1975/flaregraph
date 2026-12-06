import { createLogger, type StructuredLogger } from "../observability/logger";
import { isFeatureFlagEnabled } from "../search/rerank";
import type { AppEnv } from "../types/env";
import type { BuildCommunitiesParams } from "./build-communities";

export const DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS = 5;
export const MAX_SCHEDULED_COMMUNITIES_GROUPS = 25;

export interface ScheduledGroupEntry {
  tenantId: string;
  groupId: string;
  workflowId: string;
}

export interface ScheduledCommunitiesResult {
  enabled: boolean;
  checked: number;
  enqueued: number;
  failed: number;
  groups: ScheduledGroupEntry[];
}

export interface ScheduledCommunitiesDeps {
  db?: D1Database;
  workflow?: Workflow<BuildCommunitiesParams>;
  logger?: StructuredLogger;
}

interface StaleGroupRow {
  tenant_id: string;
  group_id: string;
}

function parseMaxGroups(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_SCHEDULED_COMMUNITIES_MAX_GROUPS;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Math.min(Math.max(1, parsed), MAX_SCHEDULED_COMMUNITIES_GROUPS);
}

/**
 * Cron handler for optional scheduled community rebuilding.
 * Complete no-op (0 D1 queries, 0 Workflow calls) unless FEATURE_SCHEDULED_COMMUNITIES === "true".
 * Uses per-tenant round-robin window ranking so one noisy tenant cannot starve others,
 * and isolates per-group workflow enqueue errors.
 */
export async function runScheduledCommunities(
  env: AppEnv,
  deps?: ScheduledCommunitiesDeps,
): Promise<ScheduledCommunitiesResult> {
  if (!isFeatureFlagEnabled(env.FEATURE_SCHEDULED_COMMUNITIES)) {
    return { enabled: false, checked: 0, enqueued: 0, failed: 0, groups: [] };
  }

  const logger = deps?.logger ?? createLogger({ component: "scheduled-communities" });
  const db = deps?.db ?? env.DB;
  const workflow = deps?.workflow ?? env.BUILD_COMMUNITIES_WORKFLOW;
  if (!db || !workflow) {
    logger.warn("scheduled_communities_missing_bindings", {
      hasDb: Boolean(db),
      hasWorkflow: Boolean(workflow),
    });
    return { enabled: true, checked: 0, enqueued: 0, failed: 0, groups: [] };
  }

  const maxGroups = parseMaxGroups(env.SCHEDULED_COMMUNITIES_MAX_GROUPS);
  const res = await db
    .prepare(
      `WITH stale AS (
         SELECT
           e.tenant_id,
           e.group_id,
           e.latest_edge_at,
           ROW_NUMBER() OVER (
             PARTITION BY e.tenant_id
             ORDER BY e.latest_edge_at DESC, e.group_id ASC
           ) AS tenant_rank
         FROM (
           SELECT tenant_id, group_id, MAX(created_at) AS latest_edge_at
             FROM edges
            WHERE invalid_at IS NULL
            GROUP BY tenant_id, group_id
         ) e
         LEFT JOIN (
           SELECT tenant_id, group_id, MAX(updated_at) AS latest_community_at
             FROM communities
            GROUP BY tenant_id, group_id
         ) c
           ON c.tenant_id = e.tenant_id
          AND c.group_id = e.group_id
        WHERE c.latest_community_at IS NULL
           OR e.latest_edge_at > c.latest_community_at
       )
       SELECT tenant_id, group_id
         FROM stale
        ORDER BY tenant_rank ASC, latest_edge_at DESC, tenant_id ASC, group_id ASC
        LIMIT ?`,
    )
    .bind(maxGroups)
    .all<StaleGroupRow>();

  const rows = res.results ?? [];
  const groups: ScheduledGroupEntry[] = [];
  let failed = 0;

  for (const row of rows) {
    try {
      const instance = await workflow.create({
        params: {
          tenantId: row.tenant_id,
          groupId: row.group_id,
        },
      });
      groups.push({
        tenantId: row.tenant_id,
        groupId: row.group_id,
        workflowId: instance.id,
      });
    } catch (err) {
      failed += 1;
      logger.error("scheduled_communities_enqueue_failed", {
        tenantId: row.tenant_id,
        groupId: row.group_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.info("scheduled_communities_completed", {
    checked: rows.length,
    enqueued: groups.length,
    failed,
    maxGroups,
  });

  return {
    enabled: true,
    checked: rows.length,
    enqueued: groups.length,
    failed,
    groups,
  };
}
