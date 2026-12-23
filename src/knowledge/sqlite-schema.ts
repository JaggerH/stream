import type Database from 'better-sqlite3'

/**
 * L3 dual-engine SQLite schema (Stream M2-B).
 *
 * Mode A: `beliefs` — Graphiti-style bi-temporal knowledge graph (`knowledge_beliefs`).
 * Mode B: `schemas` + `records` — user-defined JSON Schema tables (`knowledge_schemas`,
 * `knowledge_records`).
 *
 * Bootstrapping is idempotent and safe to call on every construction / startup.
 */
export const KNOWLEDGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS knowledge_beliefs (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL DEFAULT 'default',
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'claim',
  claim_text TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('ephemeral','tactical','structural')),
  half_life_days REAL NOT NULL,
  base_weight REAL NOT NULL DEFAULT 1.0,
  confidence REAL NOT NULL DEFAULT 0.7,
  reuse_count INTEGER NOT NULL DEFAULT 0,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active','stale','archived','superseded','retracted')),
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  session_date TEXT,
  event_date TEXT,
  recorded_at TEXT NOT NULL,
  last_verified_at TEXT NOT NULL,
  superseded_by TEXT,
  source_signal_ids TEXT NOT NULL DEFAULT '[]',
  camp_tag TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_knowledge_beliefs_ns_entity_lifecycle
  ON knowledge_beliefs(namespace, entity_id, lifecycle);

CREATE INDEX IF NOT EXISTS idx_knowledge_beliefs_lifecycle_valid_to
  ON knowledge_beliefs(lifecycle, valid_to);

CREATE INDEX IF NOT EXISTS idx_knowledge_beliefs_entity_name
  ON knowledge_beliefs(entity_name);

CREATE TABLE IF NOT EXISTS knowledge_schemas (
  schema_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  primary_key TEXT NOT NULL,
  dedup_key TEXT,
  update_policy TEXT NOT NULL CHECK (update_policy IN ('upsert','append','versioned')),
  json_schema_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_records (
  row_id TEXT PRIMARY KEY,
  schema_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_latest INTEGER NOT NULL DEFAULT 1,
  data_json TEXT NOT NULL,
  data_hash TEXT NOT NULL,
  source_id TEXT,
  signal_id TEXT,
  observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_knowledge_records_schema_key_latest
  ON knowledge_records(schema_id, record_key, is_latest);

CREATE INDEX IF NOT EXISTS idx_knowledge_records_schema_updated
  ON knowledge_records(schema_id, updated_at);

CREATE TABLE IF NOT EXISTS imported_sources (
  source_id TEXT PRIMARY KEY,
  format TEXT NOT NULL,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL,
  url TEXT NOT NULL,
  kind TEXT NOT NULL,
  credibility_tier INTEGER,
  camp_tag TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  poll_interval_minutes INTEGER,
  meta_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  imported_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_imported_sources_format_kind_enabled
  ON imported_sources(format, kind, enabled);
`

/** Create all L3 tables/indexes if they do not exist, and run safe idempotent migrations. */
export function bootstrapKnowledgeSchema(db: Database.Database): void {
  db.exec(KNOWLEDGE_SCHEMA_SQL)

  // Safe idempotent migration for SQLite DBs created before P0-2 (session_date / event_date).
  const beliefCols = new Set(
    (db.prepare('PRAGMA table_info(knowledge_beliefs)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  )
  if (!beliefCols.has('session_date')) {
    db.exec('ALTER TABLE knowledge_beliefs ADD COLUMN session_date TEXT')
  }
  if (!beliefCols.has('event_date')) {
    db.exec('ALTER TABLE knowledge_beliefs ADD COLUMN event_date TEXT')
  }
}

/** Backwards-friendly aliases for callers that prefer ensure/init naming. */
export const ensureKnowledgeSchema = bootstrapKnowledgeSchema
export const initKnowledgeSchema = bootstrapKnowledgeSchema
