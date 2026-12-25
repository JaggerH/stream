import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { bootstrapIntelligenceSchema } from './sqlite-schema.ts'

export const FEEDBACK_ACTIONS = ['engage', 'save', 'cite', 'quick_skip', 'false_positive'] as const
export type FeedbackAction = (typeof FEEDBACK_ACTIONS)[number]

export type FeedbackTarget = 'alpha' | 'beta'

export interface FeedbackActionWeight {
  target: FeedbackTarget
  weight: number
}

/**
 * Bayesian Beta(α, β) pseudo-count weights per action:
 *   cite +2.0 α, save +1.5 α, engage +1.0 α, quick_skip +0.5 β, false_positive +2.0 β.
 */
export const FEEDBACK_ACTION_WEIGHTS: Record<FeedbackAction, FeedbackActionWeight> = {
  cite: { target: 'alpha', weight: 2.0 },
  save: { target: 'alpha', weight: 1.5 },
  engage: { target: 'alpha', weight: 1.0 },
  quick_skip: { target: 'beta', weight: 0.5 },
  false_positive: { target: 'beta', weight: 2.0 },
}

/** Alias kept for callers that prefer the shorter name. */
export const ACTION_WEIGHTS = FEEDBACK_ACTION_WEIGHTS

export const DEFAULT_ALPHA = 2.0
export const DEFAULT_BETA = 2.0
export const DEFAULT_BASE_POLL_MINUTES = 60
export const HIGH_REPUTATION_THRESHOLD = 0.75
export const LOW_REPUTATION_THRESHOLD = 0.35
export const QUARANTINE_THRESHOLD = 0.20
export const QUARANTINE_MIN_FEEDBACK = 10

export type SourceStatus = 'active' | 'throttled' | 'quarantined'

export interface SourceHealth {
  sourceId: string
  alpha: number
  beta: number
  mean: number
  totalFeedback: number
  basePollMinutes: number
  currentPollMinutes: number
  status: SourceStatus
  updatedAt: string
}

export interface RecordFeedbackInput {
  sourceId: string
  signalId?: string
  action: FeedbackAction
  recordedAt?: string
}

export interface RecordFeedbackResult extends SourceHealth {
  feedbackId: string
  signalId: string | null
  action: FeedbackAction
  weight: number
  deltaTarget: FeedbackTarget
}

export interface SourceFeedbackRecord {
  id: string
  sourceId: string
  signalId: string | null
  action: FeedbackAction
  weight: number
  recordedAt: string
}

export interface MetabolismReport {
  generatedAt: string
  totalSources: number
  active: number
  topPerformers: SourceHealth[]
  throttled: SourceHealth[]
  quarantined: SourceHealth[]
  /** Quarantined source ids recommended for pruning. */
  pruneCandidates: string[]
}

export interface MetabolismReportOptions {
  topN?: number
  nowIso?: string
}

const recordFeedbackSchema = z.object({
  sourceId: z.string().trim().min(1),
  signalId: z.string().trim().min(1).optional(),
  action: z.enum(FEEDBACK_ACTIONS),
  recordedAt: z.string().trim().min(1).optional(),
})

interface ReputationRow {
  source_id: string
  alpha: number
  beta: number
  total_feedback: number
  base_poll_minutes: number
  current_poll_minutes: number
  status: SourceStatus
  updated_at: string
}

interface FeedbackRow {
  id: string
  source_id: string
  signal_id: string | null
  action: FeedbackAction
  weight: number
  recorded_at: string
}

function clampMean(mean: number): number {
  if (!Number.isFinite(mean)) return 0.5
  return Math.min(1, Math.max(0, mean))
}

export function computeMeanReputation(alpha: number, beta: number): number {
  const denominator = alpha + beta
  if (!Number.isFinite(denominator) || denominator <= 0) return 0.5
  return clampMean(alpha / denominator)
}

/**
 * Dynamic polling interval derived from the Bayesian mean:
 *   - mean >= 0.75 → accelerate to 0.5× base (floor 1 minute)
 *   - 0.35 <= mean < 0.75 → base
 *   - 0.20 <= mean < 0.35 → interpolate 2×–4× base
 *   - mean < 0.20 → back off 4× base
 */
export function computePollMinutes(basePollMinutes: number, mean: number): number {
  const base = Number.isFinite(basePollMinutes) && basePollMinutes > 0 ? basePollMinutes : DEFAULT_BASE_POLL_MINUTES
  let factor: number
  if (mean >= HIGH_REPUTATION_THRESHOLD) factor = 0.5
  else if (mean >= LOW_REPUTATION_THRESHOLD) factor = 1
  else if (mean < QUARANTINE_THRESHOLD) factor = 4
  else factor = 2 + ((LOW_REPUTATION_THRESHOLD - mean) / (LOW_REPUTATION_THRESHOLD - QUARANTINE_THRESHOLD)) * 2
  return Math.max(1, Math.round(base * factor))
}

export function computeSourceStatus(mean: number, totalFeedback: number): SourceStatus {
  if (mean < QUARANTINE_THRESHOLD && totalFeedback >= QUARANTINE_MIN_FEEDBACK) return 'quarantined'
  if (mean < LOW_REPUTATION_THRESHOLD) return 'throttled'
  return 'active'
}

function mapSummaryRow(row: ReputationRow): SourceHealth {
  const mean = computeMeanReputation(row.alpha, row.beta)
  return {
    sourceId: row.source_id,
    alpha: row.alpha,
    beta: row.beta,
    mean,
    totalFeedback: row.total_feedback,
    basePollMinutes: row.base_poll_minutes,
    currentPollMinutes: row.current_poll_minutes,
    status: row.status,
    updatedAt: row.updated_at,
  }
}

function mapFeedbackRow(row: FeedbackRow): SourceFeedbackRecord {
  return {
    id: row.id,
    sourceId: row.source_id,
    signalId: row.signal_id,
    action: row.action,
    weight: row.weight,
    recordedAt: row.recorded_at,
  }
}

/**
 * L5 Bayesian source reputation store over `intel_source_reputation` +
 * `intel_source_feedback`. Feedback inputs are strictly anonymized; unknown fields are
 * stripped and never persisted.
 */
export class SourceReputationStore {
  readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
    bootstrapIntelligenceSchema(db)
  }

  /**
   * Ensure a source has a reputation telemetry row in `intel_source_reputation` without
   * altering its α/β counts, refreshing `updated_at`. Useful when a source is scanned in
   * a batch cycle before any explicit human/agent feedback arrives.
   */
  touchSource(
    sourceId: string,
    opts: { basePollMinutes?: number; recordedAt?: string } = {},
  ): SourceHealth {
    const trimmed = typeof sourceId === 'string' ? sourceId.trim() : ''
    if (!trimmed) throw new Error('sourceId is required')
    const recordedAt = opts.recordedAt ?? new Date().toISOString()
    const basePoll =
      typeof opts.basePollMinutes === 'number' && Number.isFinite(opts.basePollMinutes) && opts.basePollMinutes > 0
        ? Math.round(opts.basePollMinutes)
        : DEFAULT_BASE_POLL_MINUTES

    const run = this.db.transaction((): SourceHealth => {
      const existing = this.db
        .prepare('SELECT * FROM intel_source_reputation WHERE source_id = ?')
        .get(trimmed) as ReputationRow | undefined
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO intel_source_reputation
              (source_id, alpha, beta, total_feedback, base_poll_minutes, current_poll_minutes, status, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, 'active', ?)`,
          )
          .run(trimmed, DEFAULT_ALPHA, DEFAULT_BETA, basePoll, basePoll, recordedAt)
      } else {
        this.db
          .prepare('UPDATE intel_source_reputation SET updated_at = ? WHERE source_id = ?')
          .run(recordedAt, trimmed)
      }
      const row = this.db
        .prepare('SELECT * FROM intel_source_reputation WHERE source_id = ?')
        .get(trimmed) as ReputationRow
      return mapSummaryRow(row)
    })

    return run()
  }

  /**
   * Idempotently register an active source into `intel_source_reputation` without fabricating
   * any feedback. Existing rows (with accumulated α/β, feedback, and status) are preserved
   * untouched; new rows start at the Beta(2, 2) prior with the given `basePollMinutes`.
   */
  ensureSource(
    sourceId: string,
    opts: { basePollMinutes?: number; observedAt?: string } = {},
  ): SourceHealth {
    const id = sourceId.trim()
    if (!id) throw new Error('sourceId must be a non-empty string')
    const basePoll =
      opts.basePollMinutes !== undefined && Number.isFinite(opts.basePollMinutes) && opts.basePollMinutes > 0
        ? Math.max(1, Math.round(opts.basePollMinutes))
        : DEFAULT_BASE_POLL_MINUTES
    const now = opts.observedAt ?? new Date().toISOString()
    this.db
      .prepare(
        `INSERT OR IGNORE INTO intel_source_reputation
          (source_id, alpha, beta, total_feedback, base_poll_minutes, current_poll_minutes, status, updated_at)
         VALUES (?, ?, ?, 0, ?, ?, 'active', ?)`,
      )
      .run(id, DEFAULT_ALPHA, DEFAULT_BETA, basePoll, basePoll, now)
    const row = this.db
      .prepare('SELECT * FROM intel_source_reputation WHERE source_id = ?')
      .get(id) as ReputationRow
    return mapSummaryRow(row)
  }

  /** Record one anonymized feedback action and atomically update α/β, polling and status. */
  recordFeedback(input: RecordFeedbackInput): RecordFeedbackResult {
    const parsed = recordFeedbackSchema.parse(input)
    const recordedAt = parsed.recordedAt ?? new Date().toISOString()
    const actionWeight = FEEDBACK_ACTION_WEIGHTS[parsed.action]
    const feedbackId = randomUUID()

    const run = this.db.transaction((): RecordFeedbackResult => {
      let row = this.db
        .prepare('SELECT * FROM intel_source_reputation WHERE source_id = ?')
        .get(parsed.sourceId) as ReputationRow | undefined
      if (!row) {
        this.db
          .prepare(
            `INSERT INTO intel_source_reputation
              (source_id, alpha, beta, total_feedback, base_poll_minutes, current_poll_minutes, status, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, 'active', ?)`,
          )
          .run(
            parsed.sourceId,
            DEFAULT_ALPHA,
            DEFAULT_BETA,
            DEFAULT_BASE_POLL_MINUTES,
            DEFAULT_BASE_POLL_MINUTES,
            recordedAt,
          )
        row = {
          source_id: parsed.sourceId,
          alpha: DEFAULT_ALPHA,
          beta: DEFAULT_BETA,
          total_feedback: 0,
          base_poll_minutes: DEFAULT_BASE_POLL_MINUTES,
          current_poll_minutes: DEFAULT_BASE_POLL_MINUTES,
          status: 'active',
          updated_at: recordedAt,
        }
      }

      const alpha = actionWeight.target === 'alpha' ? row.alpha + actionWeight.weight : row.alpha
      const beta = actionWeight.target === 'beta' ? row.beta + actionWeight.weight : row.beta
      const totalFeedback = row.total_feedback + 1
      const mean = computeMeanReputation(alpha, beta)
      const status = computeSourceStatus(mean, totalFeedback)
      const currentPollMinutes = computePollMinutes(row.base_poll_minutes, mean)

      this.db
        .prepare(
          `INSERT INTO intel_source_feedback (id, source_id, signal_id, action, weight, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(feedbackId, parsed.sourceId, parsed.signalId ?? null, parsed.action, actionWeight.weight, recordedAt)

      this.db
        .prepare(
          `UPDATE intel_source_reputation
             SET alpha = ?, beta = ?, total_feedback = ?, current_poll_minutes = ?, status = ?, updated_at = ?
           WHERE source_id = ?`,
        )
        .run(alpha, beta, totalFeedback, currentPollMinutes, status, recordedAt, parsed.sourceId)

      return {
        feedbackId,
        sourceId: parsed.sourceId,
        signalId: parsed.signalId ?? null,
        action: parsed.action,
        weight: actionWeight.weight,
        deltaTarget: actionWeight.target,
        alpha,
        beta,
        mean,
        totalFeedback,
        basePollMinutes: row.base_poll_minutes,
        currentPollMinutes,
        status,
        updatedAt: recordedAt,
      }
    })

    return run()
  }

  getSourceHealth(sourceId: string): SourceHealth | null
  getSourceHealth(): SourceHealth[]
  getSourceHealth(sourceId?: string): SourceHealth | SourceHealth[] | null {
    if (sourceId !== undefined) {
      const row = this.db
        .prepare('SELECT * FROM intel_source_reputation WHERE source_id = ?')
        .get(sourceId) as ReputationRow | undefined
      return row ? mapSummaryRow(row) : null
    }
    return this.listSourceHealth()
  }

  listSourceHealth(opts: { status?: SourceStatus } = {}): SourceHealth[] {
    const rows = (
      opts.status
        ? this.db
            .prepare('SELECT * FROM intel_source_reputation WHERE status = ? ORDER BY source_id ASC')
            .all(opts.status)
        : this.db.prepare('SELECT * FROM intel_source_reputation ORDER BY source_id ASC').all()
    ) as ReputationRow[]
    return rows.map(mapSummaryRow).sort((a, b) => b.mean - a.mean || a.sourceId.localeCompare(b.sourceId))
  }

  /** List stored anonymized feedback rows, optionally filtered to one source. */
  listFeedback(sourceId?: string): SourceFeedbackRecord[] {
    const rows = (
      sourceId
        ? this.db
            .prepare('SELECT * FROM intel_source_feedback WHERE source_id = ? ORDER BY recorded_at ASC, rowid ASC')
            .all(sourceId)
        : this.db.prepare('SELECT * FROM intel_source_feedback ORDER BY recorded_at ASC, rowid ASC').all()
    ) as FeedbackRow[]
    return rows.map(mapFeedbackRow)
  }

  /** Summarize top performers, throttled sources and quarantined sources for pruning. */
  generateMetabolismReport(opts: MetabolismReportOptions = {}): MetabolismReport {
    const all = this.listSourceHealth()
    const topN = Number.isFinite(opts.topN) && (opts.topN as number) > 0 ? Math.floor(opts.topN as number) : 5
    const topPerformers = all
      .filter((source) => source.status === 'active')
      .sort((a, b) => b.mean - a.mean || a.sourceId.localeCompare(b.sourceId))
      .slice(0, topN)
    const throttled = all
      .filter((source) => source.status === 'throttled')
      .sort((a, b) => a.mean - b.mean || a.sourceId.localeCompare(b.sourceId))
    const quarantined = all
      .filter((source) => source.status === 'quarantined')
      .sort((a, b) => a.mean - b.mean || a.sourceId.localeCompare(b.sourceId))
    return {
      generatedAt: opts.nowIso ?? new Date().toISOString(),
      totalSources: all.length,
      active: all.filter((source) => source.status === 'active').length,
      topPerformers,
      throttled,
      quarantined,
      pruneCandidates: quarantined.map((source) => source.sourceId),
    }
  }
}
