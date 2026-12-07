ALTER TABLE api_keys ADD COLUMN label TEXT;
ALTER TABLE episodes ADD COLUMN created_by_key_id TEXT;
ALTER TABLE episodes ADD COLUMN agent_id TEXT;

CREATE INDEX IF NOT EXISTS idx_episodes_tenant_agent
  ON episodes(tenant_id, agent_id);
