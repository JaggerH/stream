import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { bootstrapIntelligenceSchema } from './sqlite-schema.ts'

export const SANDBOX_STAGES = ['candidate', 'observing', 'graduated', 'rejected'] as const
export type SandboxStage = (typeof SANDBOX_STAGES)[number]

export const MIN_OBSERVATION_DAYS = 7
export const MAX_OBSERVATION_DAYS = 14
export const DEFAULT_OBSERVATION_DAYS = 7

export const SANDBOX_PRIOR_ALPHA = 2.0
export const SANDBOX_PRIOR_BETA = 2.0
export const SANDBOX_GRADUATE_MIN_SIGNALS = 3
export const SANDBOX_GRADUATE_MIN_SCORE = 0.60
export const SANDBOX_REJECT_MAX_SCORE = 0.35

const DAY_MS = 24 * 60 * 60 * 1000

export interface SandboxCandidate {
  candidateId: string
  url: string
  discoveredFrom: string | null
  stage: SandboxStage
  startedAt: string
  observationDays: number
  signalsSeen: number
  positiveFeedback: number
  negativeFeedback: number
  decisionReason: string | null
  updatedAt: string
}

export interface ProposeCandidateInput {
  url: string
  discoveredFrom?: string
  observationDays?: number
}

export interface RecordObservationInput {
  signalsDelta?: number
  positiveDelta?: number
  negativeDelta?: number
}

export interface SandboxEvaluationResult {
  now: string
  evaluated: number
  graduated: SandboxCandidate[]
  rejected: SandboxCandidate[]
  observing: SandboxCandidate[]
}

interface SandboxRow {
  candidate_id: string
  url: string
  discovered_from: string | null
  stage: SandboxStage
  started_at: string
  observation_days: number
  signals_seen: number
  positive_feedback: number
  negative_feedback: number
  decision_reason: string | null
  updated_at: string
}

const proposeCandidateSchema = z.object({
  url: z.string().trim().min(1),
  discoveredFrom: z.string().trim().min(1).optional(),
  observationDays: z.number().finite().optional(),
})

const recordObservationSchema = z.object({
  signalsDelta: z.number().finite().nonnegative().optional(),
  positiveDelta: z.number().finite().nonnegative().optional(),
  negativeDelta: z.number().finite().nonnegative().optional(),
})

/** Clamp the sandbox observation window to 7–14 days (default 7). */
export function clampObservationDays(days: number | undefined): number {
  if (typeof days !== 'number' || !Number.isFinite(days)) return DEFAULT_OBSERVATION_DAYS
  return Math.min(MAX_OBSERVATION_DAYS, Math.max(MIN_OBSERVATION_DAYS, Math.round(days)))
}

/** Beta(2, 2) posterior mean over positive/negative candidate feedback. */
export function computeSandboxScore(positiveFeedback: number, negativeFeedback: number): number {
  const pos = Number.isFinite(positiveFeedback) ? Math.max(0, positiveFeedback) : 0
  const neg = Number.isFinite(negativeFeedback) ? Math.max(0, negativeFeedback) : 0
  return (SANDBOX_PRIOR_ALPHA + pos) / (SANDBOX_PRIOR_ALPHA + SANDBOX_PRIOR_BETA + pos + neg)
}

function normalizeSandboxUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid sandbox candidate URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported sandbox candidate URL protocol: ${parsed.protocol}`)
  }
  parsed.hash = ''
  return parsed.toString()
}

function candidateIdForUrl(normalizedUrl: string): string {
  const digest = createHash('sha256').update(normalizedUrl).digest('hex').slice(0, 16)
  return `sbx_${digest}`
}

function mapCandidateRow(row: SandboxRow): SandboxCandidate {
  return {
    candidateId: row.candidate_id,
    url: row.url,
    discoveredFrom: row.discovered_from,
    stage: row.stage,
    startedAt: row.started_at,
    observationDays: row.observation_days,
    signalsSeen: row.signals_seen,
    positiveFeedback: row.positive_feedback,
    negativeFeedback: row.negative_feedback,
    decisionReason: row.decision_reason,
    updatedAt: row.updated_at,
  }
}

/**
 * L5 7–14 day snowball sandbox: propose candidate sources, accumulate observations, and
 * evaluate them into `graduated` (promote) or `rejected` (prune) once the window elapses.
 */
export class SourceSandboxStore {
  readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
    bootstrapIntelligenceSchema(db)
  }

  /** Register a candidate source URL. Deduped by normalized URL; returns existing row. */
  proposeCandidate(input: ProposeCandidateInput, nowIso: string = new Date().toISOString()): SandboxCandidate {
    const parsed = proposeCandidateSchema.parse(input)
    const url = normalizeSandboxUrl(parsed.url)
    const existing = this.db
      .prepare('SELECT * FROM intel_source_sandbox WHERE url = ?')
      .get(url) as SandboxRow | undefined
    if (existing) return mapCandidateRow(existing)

    const candidateId = candidateIdForUrl(url)
    const observationDays = clampObservationDays(parsed.observationDays)
    const startedAt = nowIso
    this.db
      .prepare(
        `INSERT INTO intel_source_sandbox
          (candidate_id, url, discovered_from, stage, started_at, observation_days,
           signals_seen, positive_feedback, negative_feedback, decision_reason, updated_at)
         VALUES (?, ?, ?, 'candidate', ?, ?, 0, 0, 0, NULL, ?)`,
      )
      .run(candidateId, url, parsed.discoveredFrom ?? null, startedAt, observationDays, startedAt)
    const row = this.db
      .prepare('SELECT * FROM intel_source_sandbox WHERE candidate_id = ?')
      .get(candidateId) as SandboxRow
    return mapCandidateRow(row)
  }

  /** Increment observed signal/feedback counters for a candidate. */
  recordCandidateObservation(
    candidateId: string,
    input: RecordObservationInput = {},
    nowIso: string = new Date().toISOString(),
  ): SandboxCandidate {
    const parsed = recordObservationSchema.parse(input)
    const row = this.db
      .prepare('SELECT * FROM intel_source_sandbox WHERE candidate_id = ?')
      .get(candidateId) as SandboxRow | undefined
    if (!row) throw new Error(`Sandbox candidate not found: ${candidateId}`)

    const signalsDelta = Math.round(parsed.signalsDelta ?? 0)
    const positiveDelta = Math.round(parsed.positiveDelta ?? 0)
    const negativeDelta = Math.round(parsed.negativeDelta ?? 0)
    const isFinal = row.stage === 'graduated' || row.stage === 'rejected'
    const nextStage: SandboxStage = isFinal
      ? row.stage
      : row.stage === 'candidate' && signalsDelta + positiveDelta + negativeDelta > 0
        ? 'observing'
        : row.stage

    this.db
      .prepare(
        `UPDATE intel_source_sandbox
            SET signals_seen = ?, positive_feedback = ?, negative_feedback = ?, stage = ?, updated_at = ?
          WHERE candidate_id = ?`,
      )
      .run(
        row.signals_seen + signalsDelta,
        row.positive_feedback + positiveDelta,
        row.negative_feedback + negativeDelta,
        nextStage,
        nowIso,
        candidateId,
      )
    return this.getCandidate(candidateId)!
  }

  getCandidate(candidateId: string): SandboxCandidate | null {
    const row = this.db
      .prepare('SELECT * FROM intel_source_sandbox WHERE candidate_id = ?')
      .get(candidateId) as SandboxRow | undefined
    return row ? mapCandidateRow(row) : null
  }

  getCandidateByUrl(url: string): SandboxCandidate | null {
    let normalized: string
    try {
      normalized = normalizeSandboxUrl(url)
    } catch {
      return null
    }
    const row = this.db
      .prepare('SELECT * FROM intel_source_sandbox WHERE url = ?')
      .get(normalized) as SandboxRow | undefined
    return row ? mapCandidateRow(row) : null
  }

  listCandidates(opts: { stage?: SandboxStage } = {}): SandboxCandidate[] {
    const rows = (
      opts.stage
        ? this.db
            .prepare('SELECT * FROM intel_source_sandbox WHERE stage = ? ORDER BY started_at ASC, candidate_id ASC')
            .all(opts.stage)
        : this.db.prepare('SELECT * FROM intel_source_sandbox ORDER BY started_at ASC, candidate_id ASC').all()
    ) as SandboxRow[]
    return rows.map(mapCandidateRow)
  }

  /**
   * Evaluate pending candidates against `nowIso`:
   *   - within the observation window → `observing`;
   *   - after the window: graduate when `signals_seen >= 3` and score >= 0.60; reject when
   *     `signals_seen === 0` or score < 0.35; otherwise remain `observing` pending evidence.
   */
  evaluateCandidates(nowIso: string = new Date().toISOString()): SandboxEvaluationResult {
    const nowMs = Date.parse(nowIso)
    if (!Number.isFinite(nowMs)) throw new Error(`Invalid evaluation timestamp: ${nowIso}`)

    const graduated: SandboxCandidate[] = []
    const rejected: SandboxCandidate[] = []
    const observing: SandboxCandidate[] = []
    const pending = this.db
      .prepare(`SELECT * FROM intel_source_sandbox WHERE stage IN ('candidate','observing') ORDER BY started_at ASC, candidate_id ASC`)
      .all() as SandboxRow[]

    const run = this.db.transaction(() => {
      for (const row of pending) {
        const startedMs = Date.parse(row.started_at)
        const elapsedDays = Number.isFinite(startedMs) ? (nowMs - startedMs) / DAY_MS : 0
        const withinWindow = elapsedDays < row.observation_days
        const score = computeSandboxScore(row.positive_feedback, row.negative_feedback)

        if (withinWindow) {
          if (row.stage !== 'observing') {
            this.db
              .prepare(`UPDATE intel_source_sandbox SET stage = 'observing', updated_at = ? WHERE candidate_id = ?`)
              .run(nowIso, row.candidate_id)
          }
          observing.push(this.getCandidate(row.candidate_id)!)
          continue
        }

        if (row.signals_seen >= SANDBOX_GRADUATE_MIN_SIGNALS && score >= SANDBOX_GRADUATE_MIN_SCORE) {
          const reason = `graduated: signals_seen=${row.signals_seen}, score=${score.toFixed(3)} >= ${SANDBOX_GRADUATE_MIN_SCORE}`
          this.db
            .prepare(
              `UPDATE intel_source_sandbox
                  SET stage = 'graduated', decision_reason = ?, updated_at = ?
                WHERE candidate_id = ?`,
            )
            .run(reason, nowIso, row.candidate_id)
          graduated.push(this.getCandidate(row.candidate_id)!)
          continue
        }

        if (row.signals_seen === 0) {
          this.db
            .prepare(
              `UPDATE intel_source_sandbox
                  SET stage = 'rejected', decision_reason = ?, updated_at = ?
                WHERE candidate_id = ?`,
            )
            .run('rejected_inactive: signals_seen=0 during observation window', nowIso, row.candidate_id)
          rejected.push(this.getCandidate(row.candidate_id)!)
          continue
        }

        if (score < SANDBOX_REJECT_MAX_SCORE) {
          const reason = `rejected_noisy: score=${score.toFixed(3)} < ${SANDBOX_REJECT_MAX_SCORE}`
          this.db
            .prepare(
              `UPDATE intel_source_sandbox
                  SET stage = 'rejected', decision_reason = ?, updated_at = ?
                WHERE candidate_id = ?`,
            )
            .run(reason, nowIso, row.candidate_id)
          rejected.push(this.getCandidate(row.candidate_id)!)
          continue
        }

        // Window elapsed but the candidate is neither confidently good nor clearly bad.
        const decisionReason =
          row.signals_seen < SANDBOX_GRADUATE_MIN_SIGNALS
            ? `awaiting_signals: ${row.signals_seen}/${SANDBOX_GRADUATE_MIN_SIGNALS} signals, score=${score.toFixed(3)}`
            : `awaiting_evidence: score=${score.toFixed(3)} < ${SANDBOX_GRADUATE_MIN_SCORE}`
        this.db
          .prepare(
            `UPDATE intel_source_sandbox
                SET stage = 'observing', decision_reason = ?, updated_at = ?
              WHERE candidate_id = ?`,
          )
          .run(decisionReason, nowIso, row.candidate_id)
        observing.push(this.getCandidate(row.candidate_id)!)
      }
    })
    run()

    return {
      now: nowIso,
      evaluated: pending.length,
      graduated,
      rejected,
      observing,
    }
  }
}
