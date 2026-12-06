PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  llm_provider TEXT,
  embedding_provider TEXT,
  decision_provider TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  scopes TEXT NOT NULL,
  allowed_group_ids TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id);

CREATE TABLE IF NOT EXISTS episodes (
  tenant_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  source_description TEXT,
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  reference_time TEXT NOT NULL,
  saga TEXT,
  saga_previous_episode_uuid TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, uuid),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_episodes_tenant_group_created
  ON episodes(tenant_id, group_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_episodes_dedup
  ON episodes(tenant_id, group_id, content_sha256);

CREATE TABLE IF NOT EXISTS entities (
  tenant_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  labels TEXT NOT NULL,
  summary TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  attributes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, uuid),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_entities_tenant_group_norm
  ON entities(tenant_id, group_id, normalized_name);

CREATE INDEX IF NOT EXISTS idx_entities_tenant_group
  ON entities(tenant_id, group_id);

CREATE TABLE IF NOT EXISTS episode_entities (
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  episode_uuid TEXT NOT NULL,
  entity_uuid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, episode_uuid, entity_uuid),
  FOREIGN KEY (tenant_id, episode_uuid) REFERENCES episodes(tenant_id, uuid) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, entity_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_episode_entities_entity
  ON episode_entities(tenant_id, entity_uuid);

CREATE TABLE IF NOT EXISTS edges (
  tenant_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  group_id TEXT NOT NULL,
  source_node_uuid TEXT NOT NULL,
  target_node_uuid TEXT NOT NULL,
  name TEXT NOT NULL,
  fact TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  episodes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  valid_at TEXT,
  invalid_at TEXT,
  expired_at TEXT,
  attributes TEXT,
  PRIMARY KEY (tenant_id, uuid),
  FOREIGN KEY (tenant_id, source_node_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, target_node_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_edges_source_active
  ON edges(tenant_id, group_id, source_node_uuid, invalid_at);

CREATE INDEX IF NOT EXISTS idx_edges_target_active
  ON edges(tenant_id, group_id, target_node_uuid, invalid_at);

CREATE INDEX IF NOT EXISTS idx_edges_tenant_group_active
  ON edges(tenant_id, group_id, invalid_at, valid_at);

CREATE TABLE IF NOT EXISTS communities (
  tenant_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL,
  member_entity_uuids TEXT NOT NULL,
  text_sha256 TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, uuid),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_communities_tenant_group
  ON communities(tenant_id, group_id);

CREATE TABLE IF NOT EXISTS sagas (
  tenant_id TEXT NOT NULL,
  uuid TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT,
  episode_uuids TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, uuid),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sagas_tenant_group_name
  ON sagas(tenant_id, group_id, name);

CREATE TABLE IF NOT EXISTS confirm_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_confirm_tokens_expires
  ON confirm_tokens(expires_at);

CREATE TABLE IF NOT EXISTS ingestion_dlq (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  episode_uuid TEXT,
  step_name TEXT NOT NULL,
  error_message TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  replayed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_dlq_tenant_created
  ON ingestion_dlq(tenant_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(
  name,
  summary,
  content='entities',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS entities_ai AFTER INSERT ON entities BEGIN
  INSERT INTO entities_fts(rowid, name, summary)
  VALUES (new.rowid, new.name, new.summary);
END;

CREATE TRIGGER IF NOT EXISTS entities_ad AFTER DELETE ON entities BEGIN
  INSERT INTO entities_fts(entities_fts, rowid, name, summary)
  VALUES ('delete', old.rowid, old.name, old.summary);
END;

CREATE TRIGGER IF NOT EXISTS entities_au AFTER UPDATE ON entities BEGIN
  INSERT INTO entities_fts(entities_fts, rowid, name, summary)
  VALUES ('delete', old.rowid, old.name, old.summary);
  INSERT INTO entities_fts(rowid, name, summary)
  VALUES (new.rowid, new.name, new.summary);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS edges_fts USING fts5(
  name,
  fact,
  content='edges',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS edges_ai AFTER INSERT ON edges BEGIN
  INSERT INTO edges_fts(rowid, name, fact)
  VALUES (new.rowid, new.name, new.fact);
END;

CREATE TRIGGER IF NOT EXISTS edges_ad AFTER DELETE ON edges BEGIN
  INSERT INTO edges_fts(edges_fts, rowid, name, fact)
  VALUES ('delete', old.rowid, old.name, old.fact);
END;

CREATE TRIGGER IF NOT EXISTS edges_au AFTER UPDATE ON edges BEGIN
  INSERT INTO edges_fts(edges_fts, rowid, name, fact)
  VALUES ('delete', old.rowid, old.name, old.fact);
  INSERT INTO edges_fts(rowid, name, fact)
  VALUES (new.rowid, new.name, new.fact);
END;
