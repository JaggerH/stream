import type Database from 'better-sqlite3'

/**
 * L5 SQLite schema (Stream M3-A): Bayesian source reputation, anonymized feedback ledger,
 * and 7–14 day source sandbox candidates.
 *
 * `intel_source_feedback` intentionally carries NO user/account/device columns: feedback is
 * strictly anonymized quality signal (source, optional signal, action, weight, timestamp).
 */
export const INTELLIGENCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS intel_source_reputation (
  source_id TEXT PRIMARY KEY,
  alpha REAL NOT NULL DEFAULT 2.0,
  beta REAL NOT NULL DEFAULT 2.0,
  total_feedback INTEGER NOT NULL DEFAULT 0,
  base_poll_minutes INTEGER NOT NULL DEFAULT 60,
  current_poll_minutes INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','throttled','quarantined')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS intel_source_feedback (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  signal_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('engage','save','cite','quick_skip','false_positive')),
  weight REAL NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intel_source_feedback_source_recorded
  ON intel_source_feedback(source_id, recorded_at);

CREATE TABLE IF NOT EXISTS intel_source_sandbox (
  candidate_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  discovered_from TEXT,
  stage TEXT NOT NULL DEFAULT 'candidate' CHECK (stage IN ('candidate','observing','graduated','rejected')),
  started_at TEXT NOT NULL,
  observation_days INTEGER NOT NULL DEFAULT 7,
  signals_seen INTEGER NOT NULL DEFAULT 0,
  positive_feedback INTEGER NOT NULL DEFAULT 0,
  negative_feedback INTEGER NOT NULL DEFAULT 0,
  decision_reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_source_sandbox_url
  ON intel_source_sandbox(url);

CREATE INDEX IF NOT EXISTS idx_intel_source_sandbox_stage
  ON intel_source_sandbox(stage);
`

/** Create all L5 tables/indexes if they do not exist. Idempotent. */
export function bootstrapIntelligenceSchema(db: Database.Database): void {
  db.exec(INTELLIGENCE_SCHEMA_SQL)
}

/** Backwards-friendly aliases for callers that prefer ensure/init naming. */
export const ensureIntelligenceSchema = bootstrapIntelligenceSchema
export const initIntelligenceSchema = bootstrapIntelligenceSchema
