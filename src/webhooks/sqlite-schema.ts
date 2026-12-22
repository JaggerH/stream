import type Database from 'better-sqlite3'

/**
 * Stream M3-B SQLite schema: subscription registry + delivery audit log.
 *
 * Bootstrapping is idempotent and safe to call on every store / dispatcher construction.
 */
export const WEBHOOK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  filter_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_enabled
  ON webhook_subscriptions(enabled);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','delivered','failed','retrying')),
  attempts INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_subscription_created
  ON webhook_deliveries(subscription_id, created_at);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status
  ON webhook_deliveries(status);
`

/** Create the webhook tables/indexes if they do not exist. Idempotent. */
export function bootstrapWebhookSchema(db: Database.Database): void {
  db.exec(WEBHOOK_SCHEMA_SQL)
}

/** Backwards-friendly aliases for callers that prefer ensure/init naming. */
export const ensureWebhookSchema = bootstrapWebhookSchema
export const initWebhookSchema = bootstrapWebhookSchema
