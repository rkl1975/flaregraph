-- Align D1 indexes with hot query sort/filter patterns and remove redundant indexes.

-- 1. Episodes ordered by reference_time DESC, created_at DESC (get_episodes)
CREATE INDEX IF NOT EXISTS idx_episodes_tenant_group_reftime
  ON episodes(tenant_id, group_id, reference_time DESC, created_at DESC);

-- 2. Partial index for saga episode timelines (summarize_saga)
CREATE INDEX IF NOT EXISTS idx_episodes_tenant_group_saga
  ON episodes(tenant_id, group_id, saga, reference_time ASC, created_at ASC)
  WHERE saga IS NOT NULL;

-- 3. Partial index for pending DLQ counts and listing (get_status / list_dlq)
CREATE INDEX IF NOT EXISTS idx_dlq_pending
  ON ingestion_dlq(tenant_id, group_id, created_at DESC)
  WHERE replayed_at IS NULL;

-- 4. Communities ordered by updated_at DESC (GET /v1/communities)
CREATE INDEX IF NOT EXISTS idx_communities_tenant_group_updated
  ON communities(tenant_id, group_id, updated_at DESC);

-- 5. Group-scoped provenance cleanup (clear_graph)
CREATE INDEX IF NOT EXISTS idx_episode_entities_tenant_group
  ON episode_entities(tenant_id, group_id);

-- 6. Drop redundant indexes already covered by primary keys or wider composite indexes
DROP INDEX IF EXISTS idx_groups_tenant;
DROP INDEX IF EXISTS idx_entities_tenant_group;
DROP INDEX IF EXISTS idx_communities_tenant_group;
