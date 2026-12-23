/**
 * SQLite-persisted anti-rot health store for URL-reader plugins.
 *
 * State machine:
 * - `healthy`: plugin is eligible for routing.
 * - `consecutiveFailures >= failureThreshold` (default 3) → `open` (0ms skip) with
 *   exponential cooldown `10m → 1h → 6h → 24h`.
 * - Once cooldown expires, a single caller acquires `half_open` to probe upstream:
 *   - 1 success resets immediately to `healthy` (zeroes failure counters).
 *   - Failure re-opens with the next cooldown step — OR if continuous unrecovered failure
 *     spans `>= autoParkAfterMs` (default 7 days), transitions permanently to `parked`.
 * - `parked`: excluded from routing at 0ms with zero error spam; surfaced in
 *   `GET /api/v1/sources/health` (`urlPlugins`) until an operator or canary calls `unpark()`.
 */
import type Database from 'better-sqlite3'
import type { UrlPluginHealthState, UrlReaderTier } from './url-plugin.ts'

export const DEFAULT_FAILURE_THRESHOLD = 3
export const DEFAULT_COOLDOWN_STEPS_MS: readonly number[] = [
  10 * 60 * 1000,       // 10m
  60 * 60 * 1000,       // 1h
  6 * 60 * 60 * 1000,   // 6h
  24 * 60 * 60 * 1000,  // 24h
]
export const DEFAULT_AUTO_PARK_AFTER_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

export const URL_PLUGIN_HEALTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS url_plugin_health (
  plugin_id TEXT PRIMARY KEY,
  tier INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('healthy','open','half_open','parked')) DEFAULT 'healthy',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  open_count INTEGER NOT NULL DEFAULT 0,
  total_successes INTEGER NOT NULL DEFAULT 0,
  total_failures INTEGER NOT NULL DEFAULT 0,
  first_failure_at INTEGER,
  last_failure_at INTEGER,
  last_success_at INTEGER,
  cooldown_until INTEGER,
  parked_at INTEGER,
  park_reason TEXT,
  last_error TEXT,
  canary_url TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_url_plugin_health_tier_state
  ON url_plugin_health(tier, state);
`

export function bootstrapUrlPluginHealthSchema(db: Database.Database): void {
  db.exec(URL_PLUGIN_HEALTH_SCHEMA_SQL)
}

export interface UrlPluginHealthOptions {
  /** Injectable wall-clock (epoch ms) for deterministic tests. Defaults to `Date.now`. */
  now?: () => number
  /** Consecutive failures required to open the circuit breaker (default 3). */
  failureThreshold?: number
  /** Exponential cooldown schedule in ms (default `[10m, 1h, 6h, 24h]`). */
  cooldownStepsMs?: readonly number[]
  /** Unrecovered failure duration in ms before auto-parking (default 7 days). */
  autoParkAfterMs?: number
}

export interface UrlPluginRegistration {
  pluginId: string
  tier: UrlReaderTier
  canaryUrl?: string | null
}

export interface UrlPluginHealthRecord {
  pluginId: string
  tier: UrlReaderTier
  state: UrlPluginHealthState
  consecutiveFailures: number
  openCount: number
  totalSuccesses: number
  totalFailures: number
  firstFailureAt: string | null
  lastFailureAt: string | null
  lastSuccessAt: string | null
  cooldownUntil: string | null
  parkedAt: string | null
  parkReason: string | null
  lastError: string | null
  canaryUrl: string | null
  updatedAt: string
}

export interface AcquireDecision {
  allowed: boolean
  state: UrlPluginHealthState
  /** Set when `allowed` is `false` due to an active cooldown. */
  retryAfterMs?: number
  /** Set when `allowed` is `false` due to being parked. */
  parkReason?: string | null
}

interface HealthRow {
  plugin_id: string
  tier: number
  state: UrlPluginHealthState
  consecutive_failures: number
  open_count: number
  total_successes: number
  total_failures: number
  first_failure_at: number | null
  last_failure_at: number | null
  last_success_at: number | null
  cooldown_until: number | null
  parked_at: number | null
  park_reason: string | null
  last_error: string | null
  canary_url: string | null
  updated_at: number
}

function toIso(ms: number | null): string | null {
  return ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString()
}

function rowToRecord(row: HealthRow): UrlPluginHealthRecord {
  return {
    pluginId: row.plugin_id,
    tier: row.tier as UrlReaderTier,
    state: row.state,
    consecutiveFailures: row.consecutive_failures,
    openCount: row.open_count,
    totalSuccesses: row.total_successes,
    totalFailures: row.total_failures,
    firstFailureAt: toIso(row.first_failure_at),
    lastFailureAt: toIso(row.last_failure_at),
    lastSuccessAt: toIso(row.last_success_at),
    cooldownUntil: toIso(row.cooldown_until),
    parkedAt: toIso(row.parked_at),
    parkReason: row.park_reason,
    lastError: row.last_error,
    canaryUrl: row.canary_url,
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

export class UrlPluginHealthStore {
  readonly db: Database.Database
  private readonly now: () => number
  readonly failureThreshold: number
  readonly cooldownStepsMs: readonly number[]
  readonly autoParkAfterMs: number

  constructor(db: Database.Database, opts: UrlPluginHealthOptions = {}) {
    this.db = db
    this.now = opts.now ?? Date.now
    this.failureThreshold = Math.max(1, Math.floor(opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD))
    this.cooldownStepsMs =
      opts.cooldownStepsMs && opts.cooldownStepsMs.length > 0
        ? [...opts.cooldownStepsMs]
        : DEFAULT_COOLDOWN_STEPS_MS
    this.autoParkAfterMs = Math.max(1, Math.floor(opts.autoParkAfterMs ?? DEFAULT_AUTO_PARK_AFTER_MS))
    bootstrapUrlPluginHealthSchema(db)
  }

  private getRow(pluginId: string): HealthRow | undefined {
    return this.db
      .prepare('SELECT * FROM url_plugin_health WHERE plugin_id = ?')
      .get(pluginId) as HealthRow | undefined
  }

  /** Idempotently register plugin metadata without clobbering persisted health state. */
  ensureRegistered(reg: UrlPluginRegistration): UrlPluginHealthRecord {
    const ts = this.now()
    const existing = this.getRow(reg.pluginId)
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO url_plugin_health (
            plugin_id, tier, state, consecutive_failures, open_count,
            total_successes, total_failures, canary_url, updated_at
          ) VALUES (?, ?, 'healthy', 0, 0, 0, 0, ?, ?)`,
        )
        .run(reg.pluginId, reg.tier, reg.canaryUrl ?? null, ts)
    } else if (existing.tier !== reg.tier || (reg.canaryUrl !== undefined && existing.canary_url !== reg.canaryUrl)) {
      this.db
        .prepare(
          `UPDATE url_plugin_health
           SET tier = ?, canary_url = COALESCE(?, canary_url), updated_at = ?
           WHERE plugin_id = ?`,
        )
        .run(reg.tier, reg.canaryUrl ?? null, ts, reg.pluginId)
    }
    return rowToRecord(this.getRow(reg.pluginId)!)
  }

  /** Read health record for a single plugin, or null if unseen. */
  getHealth(pluginId: string): UrlPluginHealthRecord | null {
    const row = this.getRow(pluginId)
    return row ? rowToRecord(row) : null
  }

  /** List all tracked URL-reader plugins ordered by tier then pluginId. */
  listHealth(filter?: { state?: UrlPluginHealthState; tier?: UrlReaderTier }): UrlPluginHealthRecord[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter?.state) {
      clauses.push('state = ?')
      params.push(filter.state)
    }
    if (filter?.tier !== undefined) {
      clauses.push('tier = ?')
      params.push(filter.tier)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM url_plugin_health ${where} ORDER BY tier ASC, plugin_id ASC`)
      .all(...params) as HealthRow[]
    return rows.map(rowToRecord)
  }

  /**
   * Decide whether a plugin may be invoked right now.
   * - `healthy`: allowed.
   * - `parked`: denied immediately (0ms skip).
   * - `open`: denied while `now < cooldown_until`; once cooldown expires, atomically transitions
   *   to `half_open` and grants a single probe attempt.
   * - `half_open`: denied while the single probe is already in flight.
   */
  tryAcquire(pluginId: string): AcquireDecision {
    const row = this.getRow(pluginId)
    if (!row) return { allowed: true, state: 'healthy' }

    const ts = this.now()
    if (row.state === 'parked') {
      return { allowed: false, state: 'parked', parkReason: row.park_reason }
    }
    if (row.state === 'healthy') {
      return { allowed: true, state: 'healthy' }
    }
    if (row.state === 'half_open') {
      return { allowed: false, state: 'half_open' }
    }

    // state === 'open'
    if (row.cooldown_until !== null && ts < row.cooldown_until) {
      return {
        allowed: false,
        state: 'open',
        retryAfterMs: Math.max(0, row.cooldown_until - ts),
      }
    }

    // Cooldown expired: atomically transition to half_open so only one caller probes.
    const changed = this.db
      .prepare(
        `UPDATE url_plugin_health
         SET state = 'half_open', updated_at = ?
         WHERE plugin_id = ? AND state = 'open'`,
      )
      .run(ts, pluginId).changes
    if (changed === 0) {
      return { allowed: false, state: 'half_open' }
    }
    return { allowed: true, state: 'half_open' }
  }

  /** Record a successful plugin read. Immediately resets any circuit breaker state to `healthy`. */
  recordSuccess(pluginId: string, meta?: Partial<UrlPluginRegistration>): UrlPluginHealthRecord {
    const ts = this.now()
    const existing = this.getRow(pluginId)
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO url_plugin_health (
            plugin_id, tier, state, consecutive_failures, open_count,
            total_successes, total_failures, last_success_at, canary_url, updated_at
          ) VALUES (?, ?, 'healthy', 0, 0, 1, 0, ?, ?, ?)`,
        )
        .run(pluginId, meta?.tier ?? 0, ts, meta?.canaryUrl ?? null, ts)
      return rowToRecord(this.getRow(pluginId)!)
    }

    this.db
      .prepare(
        `UPDATE url_plugin_health
         SET state = 'healthy',
             consecutive_failures = 0,
             open_count = 0,
             total_successes = total_successes + 1,
             first_failure_at = NULL,
             cooldown_until = NULL,
             parked_at = NULL,
             park_reason = NULL,
             last_error = NULL,
             last_success_at = ?,
             tier = COALESCE(?, tier),
             canary_url = COALESCE(?, canary_url),
             updated_at = ?
         WHERE plugin_id = ?`,
      )
      .run(ts, meta?.tier ?? null, meta?.canaryUrl ?? null, ts, pluginId)

    return rowToRecord(this.getRow(pluginId)!)
  }

  /**
   * Record a failed plugin read.
   * - Tracks `first_failure_at` across consecutive unrecovered failures.
   * - Opens circuit at `consecutiveFailures >= failureThreshold` with exponential cooldown
   *   (`10m → 1h → 6h → 24h`).
   * - Auto-parks when unrecovered failure spans `>= autoParkAfterMs` (7 days).
   */
  recordFailure(
    pluginId: string,
    errorReason: string,
    meta?: Partial<UrlPluginRegistration>,
  ): UrlPluginHealthRecord {
    const ts = this.now()
    const cleanReason = errorReason.trim().slice(0, 500) || 'unknown error'
    const existing = this.getRow(pluginId)

    const tier = meta?.tier ?? existing?.tier ?? 0
    const canaryUrl = meta?.canaryUrl ?? existing?.canary_url ?? null
    const prevConsecutive = existing?.consecutive_failures ?? 0
    const nextConsecutive = prevConsecutive + 1
    const firstFailureAt = existing?.first_failure_at ?? ts
    const prevOpenCount = existing?.open_count ?? 0
    const prevState = existing?.state ?? 'healthy'

    let nextState: UrlPluginHealthState = 'healthy'
    let nextOpenCount = prevOpenCount
    let cooldownUntil: number | null = null
    let parkedAt: number | null = existing?.parked_at ?? null
    let parkReason: string | null = existing?.park_reason ?? null

    if (prevState === 'parked') {
      nextState = 'parked'
      cooldownUntil = null
    } else if (ts - firstFailureAt >= this.autoParkAfterMs) {
      nextState = 'parked'
      parkedAt = ts
      const days = Math.max(1, Math.round(this.autoParkAfterMs / (24 * 60 * 60 * 1000)))
      parkReason = `Auto-parked after >= ${days}d continuous failure (${nextConsecutive} consecutive failures): ${cleanReason}`
      cooldownUntil = null
    } else if (prevState === 'half_open' || prevState === 'open' || nextConsecutive >= this.failureThreshold) {
      nextState = 'open'
      nextOpenCount = prevOpenCount + 1
      const stepIdx = Math.min(nextOpenCount - 1, this.cooldownStepsMs.length - 1)
      cooldownUntil = ts + this.cooldownStepsMs[stepIdx]!
    }

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO url_plugin_health (
            plugin_id, tier, state, consecutive_failures, open_count,
            total_successes, total_failures, first_failure_at, last_failure_at,
            cooldown_until, parked_at, park_reason, last_error, canary_url, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pluginId,
          tier,
          nextState,
          nextConsecutive,
          nextOpenCount,
          firstFailureAt,
          ts,
          cooldownUntil,
          parkedAt,
          parkReason,
          cleanReason,
          canaryUrl,
          ts,
        )
    } else {
      this.db
        .prepare(
          `UPDATE url_plugin_health
           SET tier = ?,
               state = ?,
               consecutive_failures = ?,
               open_count = ?,
               total_failures = total_failures + 1,
               first_failure_at = ?,
               last_failure_at = ?,
               cooldown_until = ?,
               parked_at = ?,
               park_reason = ?,
               last_error = ?,
               canary_url = ?,
               updated_at = ?
           WHERE plugin_id = ?`,
        )
        .run(
          tier,
          nextState,
          nextConsecutive,
          nextOpenCount,
          firstFailureAt,
          ts,
          cooldownUntil,
          parkedAt,
          parkReason,
          cleanReason,
          canaryUrl,
          ts,
          pluginId,
        )
    }

    return rowToRecord(this.getRow(pluginId)!)
  }

  /**
   * Manually or canary-driven restore a parked (or open) plugin back to `healthy`.
   * Returns the updated health record, or null if the plugin has never been tracked.
   */
  unpark(pluginId: string): UrlPluginHealthRecord | null {
    const existing = this.getRow(pluginId)
    if (!existing) return null
    const ts = this.now()
    this.db
      .prepare(
        `UPDATE url_plugin_health
         SET state = 'healthy',
             consecutive_failures = 0,
             open_count = 0,
             first_failure_at = NULL,
             cooldown_until = NULL,
             parked_at = NULL,
             park_reason = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE plugin_id = ?`,
      )
      .run(ts, pluginId)
    return rowToRecord(this.getRow(pluginId)!)
  }
}
