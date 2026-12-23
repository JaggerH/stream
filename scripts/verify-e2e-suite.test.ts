/**
 * Fast offline Vitest gate for the reproducible 6-scenario multi-consumer E2E
 * verification suite. Exercises all 6 scenarios against real `stream` modules
 * with zero external network dependency and asserts deterministic 6/6 PASS.
 */
import { describe, expect, it } from 'vitest'
import { formatScorecardMarkdown, runVerifySuite } from './verify-e2e/runner.ts'

describe('JaggerH/stream 6-scenario reproducible E2E verification suite (offline)', () => {
  it('passes all 6 scenarios deterministically with zero external network dependency', async () => {
    const run1 = await runVerifySuite({ live: false })
    const run2 = await runVerifySuite({ live: false })

    expect(run1.mode).toBe('offline')
    expect(run1.summary.totalScenarios).toBe(6)
    expect(run1.summary.passedScenarios).toBe(6)
    expect(run1.summary.failedScenarios).toBe(0)
    expect(run1.summary.failedChecks).toBe(0)

    // Determinism check: identical scenario statuses, check names/results, and core metrics across runs.
    const normalize = (report: typeof run1) =>
      report.scenarios.map((s) => ({
        id: s.id,
        status: s.status,
        metrics: s.metrics,
        checks: s.checks.map((c) => ({ name: c.name, passed: c.passed })),
      }))

    expect(normalize(run2)).toEqual(normalize(run1))

    // Markdown scorecard renders cleanly for all 6 scenarios.
    const md = formatScorecardMarkdown(run1)
    expect(md).toContain('6/6 PASS')
    expect(md).toContain('Bug Hunter')
    expect(md).toContain('Protocol & Live Production Readiness Audit')
  })
})
