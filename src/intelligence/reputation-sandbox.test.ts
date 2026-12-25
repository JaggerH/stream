import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ACTION_WEIGHTS,
  FEEDBACK_ACTION_WEIGHTS,
  IntelligenceMiddlewareStore,
  SourceReputationStore,
  SourceSandboxStore,
  attributePrimarySource,
  bootstrapIntelligenceSchema,
  clampObservationDays,
  computeMeanReputation,
  computePollMinutes,
  computeSandboxScore,
  computeSourceStatus,
  evaluateBridging,
  resolveBridgingPolicy,
} from './index.ts'

const T0 = '2026-01-01T00:00:00.000Z'
const DAY = 24 * 60 * 60 * 1000

function afterDays(days: number): string {
  return new Date(Date.parse(T0) + days * DAY).toISOString()
}

describe('L5 SQLite schema', () => {
  let db: Database.Database
  beforeEach(() => {
    db = new Database(':memory:')
  })
  afterEach(() => {
    db.close()
  })

  it('bootstraps idempotently with the three L5 tables', () => {
    bootstrapIntelligenceSchema(db)
    bootstrapIntelligenceSchema(db)
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(tables).toContain('intel_source_reputation')
    expect(tables).toContain('intel_source_feedback')
    expect(tables).toContain('intel_source_sandbox')
  })

  it('keeps intel_source_feedback strictly anonymized with no user/PII columns', () => {
    bootstrapIntelligenceSchema(db)
    const columns = (
      db.prepare('PRAGMA table_info(intel_source_feedback)').all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(columns).toEqual(['id', 'source_id', 'signal_id', 'action', 'weight', 'recorded_at'])
    for (const forbidden of ['user_id', 'userId', 'actor', 'account', 'device_id', 'email']) {
      expect(columns).not.toContain(forbidden)
    }
  })
})

describe('L5 Bayesian source reputation', () => {
  let db: Database.Database
  let store: SourceReputationStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new SourceReputationStore(db)
  })
  afterEach(() => {
    db.close()
  })

  it('exposes Beta action weights for all five feedback actions', () => {
    expect(ACTION_WEIGHTS).toBe(FEEDBACK_ACTION_WEIGHTS)
    expect(FEEDBACK_ACTION_WEIGHTS).toEqual({
      cite: { target: 'alpha', weight: 2.0 },
      save: { target: 'alpha', weight: 1.5 },
      engage: { target: 'alpha', weight: 1.0 },
      quick_skip: { target: 'beta', weight: 0.5 },
      false_positive: { target: 'beta', weight: 2.0 },
    })
  })

  it('starts from Beta(2,2) and applies each action weight atomically', () => {
    expect(store.getSourceHealth('src-a')).toBeNull()

    const engage = store.recordFeedback({ sourceId: 'src-a', signalId: 'sig-1', action: 'engage', recordedAt: T0 })
    expect(engage.alpha).toBe(3)
    expect(engage.beta).toBe(2)
    expect(engage.mean).toBeCloseTo(0.6, 10)
    expect(engage.totalFeedback).toBe(1)
    expect(engage.weight).toBe(1.0)
    expect(engage.deltaTarget).toBe('alpha')
    expect(engage.currentPollMinutes).toBe(60)
    expect(engage.status).toBe('active')

    const save = store.recordFeedback({ sourceId: 'src-a', signalId: 'sig-2', action: 'save', recordedAt: T0 })
    expect(save.alpha).toBe(4.5)
    expect(save.beta).toBe(2)
    expect(save.mean).toBeCloseTo(4.5 / 6.5, 10)

    const cite = store.recordFeedback({ sourceId: 'src-a', signalId: 'sig-3', action: 'cite', recordedAt: T0 })
    expect(cite.alpha).toBe(6.5)
    expect(cite.beta).toBe(2)
    expect(cite.mean).toBeCloseTo(6.5 / 8.5, 10)

    const skip = store.recordFeedback({ sourceId: 'src-a', signalId: 'sig-4', action: 'quick_skip', recordedAt: T0 })
    expect(skip.alpha).toBe(6.5)
    expect(skip.beta).toBe(2.5)
    expect(skip.weight).toBe(0.5)
    expect(skip.deltaTarget).toBe('beta')

    const fp = store.recordFeedback({ sourceId: 'src-a', signalId: 'sig-5', action: 'false_positive', recordedAt: T0 })
    expect(fp.alpha).toBe(6.5)
    expect(fp.beta).toBe(4.5)
    expect(fp.weight).toBe(2.0)
    expect(fp.deltaTarget).toBe('beta')
    expect(fp.totalFeedback).toBe(5)

    const rows = store.listFeedback('src-a')
    expect(rows).toHaveLength(5)
    expect(rows.map((row) => [row.action, row.weight])).toEqual([
      ['engage', 1.0],
      ['save', 1.5],
      ['cite', 2.0],
      ['quick_skip', 0.5],
      ['false_positive', 2.0],
    ])
  })

  it('strips unknown fields so no user IDs or PII reach SQLite', () => {
    store.recordFeedback({
      sourceId: 'src-pii',
      signalId: 'sig-1',
      action: 'cite',
      recordedAt: T0,
      userId: 'user-123',
      deviceId: 'device-abc',
      email: 'user-123@example.com',
      note: 'private note',
    } as unknown as Parameters<SourceReputationStore['recordFeedback']>[0])

    const rows = db.prepare('SELECT * FROM intel_source_feedback').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0]).sort()).toEqual(['action', 'id', 'recorded_at', 'signal_id', 'source_id', 'weight'])
    const serialized = JSON.stringify(rows)
    expect(serialized).not.toContain('user-123')
    expect(serialized).not.toContain('device-abc')
    expect(serialized).not.toContain('user-123@example.com')
    expect(serialized).not.toContain('private note')
    const columns = (db.prepare('PRAGMA table_info(intel_source_feedback)').all() as Array<{ name: string }>).map(
      (row) => row.name,
    )
    expect(columns).not.toContain('user_id')
    expect(columns).not.toContain('email')
  })

  it('rejects invalid actions and empty source ids', () => {
    expect(() =>
      store.recordFeedback({ sourceId: 'src-a', action: 'like' as never }),
    ).toThrow()
    expect(() => store.recordFeedback({ sourceId: '   ', action: 'engage' })).toThrow()
  })

  it('accelerates polling to 0.5x base for high reputation (>= 0.75)', () => {
    let last = store.recordFeedback({ sourceId: 'src-fast', action: 'cite', recordedAt: T0 })
    for (let i = 0; i < 7; i++) {
      last = store.recordFeedback({ sourceId: 'src-fast', action: 'cite', recordedAt: T0 })
    }
    expect(last.alpha).toBe(18)
    expect(last.beta).toBe(2)
    expect(last.mean).toBeCloseTo(0.9, 10)
    expect(last.totalFeedback).toBe(8)
    expect(last.status).toBe('active')
    expect(last.currentPollMinutes).toBe(30)
    expect(last.currentPollMinutes).toBeLessThanOrEqual(30)
    expect(last.currentPollMinutes).toBeGreaterThanOrEqual(1)

    const health = store.getSourceHealth('src-fast')!
    expect(health.currentPollMinutes).toBe(30)
    expect(health.status).toBe('active')
  })

  it('backs off 2x-4x base for low reputation and quarantines below 0.20 with >=10 feedback', () => {
    let afterTwo = store.recordFeedback({ sourceId: 'src-slow', action: 'false_positive', recordedAt: T0 })
    afterTwo = store.recordFeedback({ sourceId: 'src-slow', action: 'false_positive', recordedAt: T0 })
    expect(afterTwo.alpha).toBe(2)
    expect(afterTwo.beta).toBe(6)
    expect(afterTwo.mean).toBeCloseTo(0.25, 10)
    expect(afterTwo.status).toBe('throttled')
    expect(afterTwo.currentPollMinutes).toBeGreaterThanOrEqual(120)
    expect(afterTwo.currentPollMinutes).toBeLessThanOrEqual(240)

    let afterNine = afterTwo
    for (let i = 0; i < 7; i++) {
      afterNine = store.recordFeedback({ sourceId: 'src-slow', action: 'false_positive', recordedAt: T0 })
    }
    expect(afterNine.totalFeedback).toBe(9)
    expect(afterNine.mean).toBeLessThan(0.2)
    // 9 negative feedbacks is not enough to quarantine yet.
    expect(afterNine.status).toBe('throttled')
    expect(afterNine.currentPollMinutes).toBe(240)

    const afterTen = store.recordFeedback({ sourceId: 'src-slow', action: 'false_positive', recordedAt: T0 })
    expect(afterTen.totalFeedback).toBe(10)
    expect(afterTen.mean).toBeCloseTo(2 / 24, 10)
    expect(afterTen.status).toBe('quarantined')
    expect(afterTen.currentPollMinutes).toBe(240)
  })

  it('uses source-specific base polling minutes', () => {
    db.prepare(
      `INSERT INTO intel_source_reputation
        (source_id, alpha, beta, total_feedback, base_poll_minutes, current_poll_minutes, status, updated_at)
       VALUES ('src-custom', 2, 2, 0, 120, 120, 'active', ?)`,
    ).run(T0)
    let last = store.recordFeedback({ sourceId: 'src-custom', action: 'cite', recordedAt: T0 })
    for (let i = 0; i < 7; i++) {
      last = store.recordFeedback({ sourceId: 'src-custom', action: 'cite', recordedAt: T0 })
    }
    expect(last.basePollMinutes).toBe(120)
    expect(last.currentPollMinutes).toBe(60)
  })

  it('computes mean, polling and status boundary helpers deterministically', () => {
    expect(computeMeanReputation(2, 2)).toBe(0.5)
    expect(computeMeanReputation(0, 0)).toBe(0.5)
    expect(computePollMinutes(60, 0.75)).toBe(30)
    expect(computePollMinutes(60, 0.74)).toBe(60)
    expect(computePollMinutes(60, 0.35)).toBe(60)
    expect(computePollMinutes(60, 0.34)).toBeGreaterThan(60)
    expect(computePollMinutes(60, 0.34)).toBeLessThan(240)
    expect(computePollMinutes(60, 0.2)).toBe(240)
    expect(computePollMinutes(60, 0.19)).toBe(240)
    expect(computeSourceStatus(0.19, 10)).toBe('quarantined')
    expect(computeSourceStatus(0.19, 9)).toBe('throttled')
    expect(computeSourceStatus(0.3, 20)).toBe('throttled')
    expect(computeSourceStatus(0.4, 20)).toBe('active')
    expect(computeSourceStatus(0.75, 0)).toBe('active')
  })

  it('lists source health, filters by status and builds a metabolism report', () => {
    for (let i = 0; i < 6; i++) store.recordFeedback({ sourceId: 'good-source', action: 'cite', recordedAt: T0 })
    store.recordFeedback({ sourceId: 'ok-source', action: 'engage', recordedAt: T0 })
    store.recordFeedback({ sourceId: 'ok-source', action: 'engage', recordedAt: T0 })
    for (let i = 0; i < 4; i++) {
      store.recordFeedback({ sourceId: 'throttle-source', action: 'false_positive', recordedAt: T0 })
    }
    for (let i = 0; i < 10; i++) {
      store.recordFeedback({ sourceId: 'quarantine-source', action: 'false_positive', recordedAt: T0 })
    }

    const all = store.getSourceHealth()
    expect(all).toHaveLength(4)
    expect(all[0].sourceId).toBe('good-source')
    expect(store.getSourceHealth('unknown-source')).toBeNull()
    expect(store.listSourceHealth({ status: 'quarantined' }).map((s) => s.sourceId)).toEqual([
      'quarantine-source',
    ])

    const report = store.generateMetabolismReport({ topN: 2, nowIso: T0 })
    expect(report.generatedAt).toBe(T0)
    expect(report.totalSources).toBe(4)
    expect(report.active).toBe(2)
    expect(report.topPerformers.map((s) => s.sourceId)).toEqual(['good-source', 'ok-source'])
    expect(report.throttled.map((s) => s.sourceId)).toEqual(['throttle-source'])
    expect(report.quarantined.map((s) => s.sourceId)).toEqual(['quarantine-source'])
    expect(report.pruneCandidates).toEqual(['quarantine-source'])
  })
})

describe('L5 7-14 day source sandbox', () => {
  let db: Database.Database
  let sandbox: SourceSandboxStore

  beforeEach(() => {
    db = new Database(':memory:')
    sandbox = new SourceSandboxStore(db)
  })
  afterEach(() => {
    db.close()
  })

  it('clamps observation windows to 7-14 days and scores with Beta(2,2)', () => {
    expect(clampObservationDays(undefined)).toBe(7)
    expect(clampObservationDays(1)).toBe(7)
    expect(clampObservationDays(6.4)).toBe(7)
    expect(clampObservationDays(10)).toBe(10)
    expect(clampObservationDays(30)).toBe(14)
    expect(computeSandboxScore(0, 0)).toBe(0.5)
    expect(computeSandboxScore(2, 0)).toBeCloseTo(4 / 6, 10)
    expect(computeSandboxScore(0, 5)).toBeCloseTo(2 / 9, 10)
  })

  it('proposes candidates with 7-14 day windows and dedupes by URL', () => {
    const candidate = sandbox.proposeCandidate(
      { url: 'https://candidate.example.com/feed', discoveredFrom: 'osint-preset' },
      T0,
    )
    expect(candidate.candidateId).toMatch(/^sbx_[0-9a-f]{16}$/)
    expect(candidate.url).toBe('https://candidate.example.com/feed')
    expect(candidate.discoveredFrom).toBe('osint-preset')
    expect(candidate.stage).toBe('candidate')
    expect(candidate.startedAt).toBe(T0)
    expect(candidate.observationDays).toBe(7)
    expect(candidate.signalsSeen).toBe(0)
    expect(candidate.positiveFeedback).toBe(0)
    expect(candidate.negativeFeedback).toBe(0)
    expect(candidate.decisionReason).toBeNull()
    expect(candidate.updatedAt).toBe(T0)

    const duplicate = sandbox.proposeCandidate({ url: 'https://candidate.example.com/feed' }, afterDays(1))
    expect(duplicate.candidateId).toBe(candidate.candidateId)
    expect(sandbox.listCandidates()).toHaveLength(1)

    expect(sandbox.proposeCandidate({ url: 'https://short.example.com/rss', observationDays: 2 }, T0).observationDays).toBe(7)
    expect(sandbox.proposeCandidate({ url: 'https://long.example.com/rss', observationDays: 40 }, T0).observationDays).toBe(14)
    expect(sandbox.proposeCandidate({ url: 'https://mid.example.com/rss', observationDays: 10 }, T0).observationDays).toBe(10)
    expect(sandbox.getCandidateByUrl('https://short.example.com/rss')?.observationDays).toBe(7)
    expect(sandbox.getCandidateByUrl('not a url')).toBeNull()
  })

  it('rejects invalid candidate URLs and observations', () => {
    expect(() => sandbox.proposeCandidate({ url: 'not-a-url' }, T0)).toThrow(/Invalid sandbox candidate URL/)
    expect(() => sandbox.proposeCandidate({ url: 'ftp://example.com/feed' }, T0)).toThrow(/protocol/i)

    const candidate = sandbox.proposeCandidate({ url: 'https://valid.example.com/feed' }, T0)
    expect(() => sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: -1 }, T0)).toThrow()
    expect(() => sandbox.recordCandidateObservation('missing-id', { signalsDelta: 1 }, T0)).toThrow(
      /not found/,
    )
  })

  it('records observations, moving candidate -> observing with accumulated counters', () => {
    const candidate = sandbox.proposeCandidate({ url: 'https://obs.example.com/feed' }, T0)
    const observed = sandbox.recordCandidateObservation(
      candidate.candidateId,
      { signalsDelta: 2, positiveDelta: 1, negativeDelta: 0 },
      afterDays(1),
    )
    expect(observed.stage).toBe('observing')
    expect(observed.signalsSeen).toBe(2)
    expect(observed.positiveFeedback).toBe(1)
    expect(observed.negativeFeedback).toBe(0)
    expect(observed.updatedAt).toBe(afterDays(1))

    const again = sandbox.recordCandidateObservation(
      candidate.candidateId,
      { signalsDelta: 1, negativeDelta: 1 },
      afterDays(2),
    )
    expect(again.signalsSeen).toBe(3)
    expect(again.positiveFeedback).toBe(1)
    expect(again.negativeFeedback).toBe(1)
  })

  it('graduates a candidate after a 7-day window with >=3 signals and score >= 0.60', () => {
    const candidate = sandbox.proposeCandidate({ url: 'https://graduate.example.com/feed' }, T0)
    sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: 4, positiveDelta: 2 }, T0)

    const early = sandbox.evaluateCandidates(afterDays(6.5))
    expect(early.evaluated).toBe(1)
    expect(early.graduated).toHaveLength(0)
    expect(early.rejected).toHaveLength(0)
    expect(early.observing.map((c) => c.candidateId)).toEqual([candidate.candidateId])
    expect(early.observing[0].stage).toBe('observing')

    const decided = sandbox.evaluateCandidates(afterDays(7))
    expect(decided.graduated).toHaveLength(1)
    expect(decided.graduated[0].candidateId).toBe(candidate.candidateId)
    expect(decided.graduated[0].stage).toBe('graduated')
    expect(decided.graduated[0].decisionReason).toMatch(/graduated/)
    expect(decided.graduated[0].updatedAt).toBe(afterDays(7))

    const repeat = sandbox.evaluateCandidates(afterDays(8))
    expect(repeat.evaluated).toBe(0)
    expect(sandbox.getCandidate(candidate.candidateId)?.stage).toBe('graduated')
  })

  it('rejects inactive candidates with zero signals after the window', () => {
    const candidate = sandbox.proposeCandidate({ url: 'https://inactive.example.com/feed' }, T0)
    const decided = sandbox.evaluateCandidates(afterDays(8))
    expect(decided.rejected).toHaveLength(1)
    expect(decided.rejected[0].candidateId).toBe(candidate.candidateId)
    expect(decided.rejected[0].stage).toBe('rejected')
    expect(decided.rejected[0].decisionReason).toMatch(/inactive/)
  })

  it('rejects noisy candidates with Bayesian score below 0.35', () => {
    const candidate = sandbox.proposeCandidate({ url: 'https://noisy.example.com/feed' }, T0)
    sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: 3, negativeDelta: 5 }, T0)
    const decided = sandbox.evaluateCandidates(afterDays(8))
    expect(decided.rejected).toHaveLength(1)
    expect(decided.rejected[0].stage).toBe('rejected')
    expect(decided.rejected[0].decisionReason).toMatch(/noisy/)
    expect(computeSandboxScore(0, 5)).toBeLessThan(0.35)
  })

  it('keeps low-signal candidates observing until evidence accumulates', () => {
    const candidate = sandbox.proposeCandidate({ url: 'https://slow.example.com/feed' }, T0)
    sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: 2, positiveDelta: 2 }, T0)
    const waiting = sandbox.evaluateCandidates(afterDays(8))
    expect(waiting.observing).toHaveLength(1)
    expect(waiting.observing[0].stage).toBe('observing')
    expect(waiting.observing[0].decisionReason).toMatch(/awaiting_signals/)

    sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: 1 }, afterDays(9))
    const graduated = sandbox.evaluateCandidates(afterDays(10))
    expect(graduated.graduated).toHaveLength(1)
    expect(graduated.graduated[0].stage).toBe('graduated')
  })

  it('honors a 14-day observation window and stage filtering', () => {
    const candidate = sandbox.proposeCandidate(
      { url: 'https://long-window.example.com/feed', observationDays: 14 },
      T0,
    )
    sandbox.recordCandidateObservation(candidate.candidateId, { signalsDelta: 3, positiveDelta: 3 }, T0)
    expect(sandbox.evaluateCandidates(afterDays(10)).observing).toHaveLength(1)
    expect(sandbox.getCandidate(candidate.candidateId)?.stage).toBe('observing')
    const decided = sandbox.evaluateCandidates(afterDays(15))
    expect(decided.graduated).toHaveLength(1)
    expect(sandbox.listCandidates({ stage: 'graduated' })).toHaveLength(1)
    expect(sandbox.listCandidates({ stage: 'candidate' })).toHaveLength(0)
  })
})

describe('IntelligenceMiddlewareStore facade', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
  })
  afterEach(() => {
    db.close()
  })

  it('bundles reputation, sandbox and the pure L2/L4 engines', () => {
    const store = new IntelligenceMiddlewareStore(db)
    expect(store.reputation).toBeInstanceOf(SourceReputationStore)
    expect(store.sandbox).toBeInstanceOf(SourceSandboxStore)

    const attr = store.attributePrimarySource([
      { signalId: 'hf', canonicalUrl: 'https://huggingface.co/blog/model', publishedAt: '2026-01-01T00:00:00Z' },
      { signalId: 'echo', canonicalUrl: 'https://example.com/echo', publishedAt: '2025-12-31T00:00:00Z' },
    ])
    expect(attr.primarySignalId).toBe('hf')
    expect(attr.reason).toBe('official_domain')
    expect(attr.echoCount).toBe(1)

    const bridging = store.evaluateBridging(
      [
        { signalId: 'l1', camp: 'left' },
        { signalId: 'l2', camp: 'left' },
        { signalId: 'r1', camp: 'right' },
        { signalId: 'r2', camp: 'right' },
        { signalId: 'r3', camp: 'right' },
      ],
      { declaredCamps: ['left', 'right'] },
    )
    expect(bridging.status).toBe('cross_camp_consensus')
    expect(bridging.multiplier).toBe(1.15)

    const alerts = store.detectBlindspots(
      [{ eventId: 'e1', title: 'Only one side', signals: [{ camp: 'left' }, { camp: 'left' }] }],
      { declaredCamps: ['left', 'right'] },
    )
    expect(alerts).toHaveLength(1)
    expect(alerts[0].silentCamps).toEqual(['right'])

    const feedback = store.reputation.recordFeedback({ sourceId: 'src-facade', action: 'cite', recordedAt: T0 })
    expect(feedback.status).toBe('active')
    const candidate = store.sandbox.proposeCandidate({ url: 'https://facade.example.com/rss' }, T0)
    expect(candidate.stage).toBe('candidate')
  })

  it('ensureSource registers active sources idempotently without clobbering accumulated feedback', () => {
    const db = new Database(':memory:')
    const store = new IntelligenceMiddlewareStore(db)
    const first = store.reputation.ensureSource('feed-url-abc', { basePollMinutes: 30, observedAt: T0 })
    expect(first.sourceId).toBe('feed-url-abc')
    expect(first.alpha).toBe(2)
    expect(first.beta).toBe(2)
    expect(first.totalFeedback).toBe(0)
    expect(first.basePollMinutes).toBe(30)
    expect(first.status).toBe('active')

    // Accumulate real feedback, then call ensureSource again — must NOT reset α/β/status
    store.reputation.recordFeedback({ sourceId: 'feed-url-abc', action: 'cite', recordedAt: T0 })
    const after = store.reputation.ensureSource('feed-url-abc', { basePollMinutes: 120, observedAt: T0 })
    expect(after.alpha).toBe(4)
    expect(after.beta).toBe(2)
    expect(after.totalFeedback).toBe(1)
    expect(after.basePollMinutes).toBe(30)
    db.close()
  })

  it('re-exports the pure engines for direct import', () => {
    expect(
      attributePrimarySource([{ canonicalUrl: 'https://pytorch.org/blog/x', publishedAt: T0 }]).reason,
    ).toBe('official_domain')
    expect(
      evaluateBridging([...Array(3)].map((_, i) => ({ signalId: `l${i}`, camp: 'left' })).concat([...Array(3)].map((_, i) => ({ signalId: `r${i}`, camp: 'right' }))), { declaredCamps: ['left', 'right'] }).status,
    ).toBe('cross_camp_consensus')
    expect(resolveBridgingPolicy({ declaredCamps: ['left', 'right'] }).minTotalSamples).toBe(5)
  })
})
