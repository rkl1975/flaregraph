CREATE TABLE IF NOT EXISTS groups (
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, group_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_groups_tenant
  ON groups(tenant_id, group_id);
