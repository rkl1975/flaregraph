CREATE TABLE IF NOT EXISTS tenant_usage_counters (
  tenant_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('ai_calls', 'workflows')),
  window_start INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, metric, window_start),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);
