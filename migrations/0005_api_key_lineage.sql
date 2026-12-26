ALTER TABLE api_keys ADD COLUMN created_by_key_id TEXT;
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_creator ON api_keys(tenant_id, created_by_key_id);
