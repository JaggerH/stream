/**
 * Orchestrator and deterministic JSON/Markdown/CLI formatters for the
 * 6-scenario multi-consumer E2E verification suite of `JaggerH/stream`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runScenario1BugHunter } from './scenarios/scenario1-bug-hunter.ts'
import { runScenario2MediaFunnel } from './scenarios/scenario2-media-funnel.ts'
import { runScenario3SecTimeTravel } from './scenarios/scenario3-sec-timetravel.ts'
import { runScenario4SilentChange } from './scenarios/scenario4-silent-change.ts'
import { runScenario5MiddlewareFlywheel } from './scenarios/scenario5-middleware-flywheel.ts'
import { runScenario6ProtocolAudit } from './scenarios/scenario6-protocol-audit.ts'
import {
  roundMs,
  type ScenarioResult,
  type SuiteReport,
  type VerifySuiteOptions,
} from './types.ts'

export const DEFAULT_CORTANA_URL = 'http://[fd7a:115c:a1e0::3033:8e6b]:8900'

export async function runVerifySuite(opts: VerifySuiteOptions): Promise<SuiteReport> {
  const start = performance.now()
  const effectiveOpts: VerifySuiteOptions = {
    ...opts,
    ...(opts.live && !opts.cortanaUrl ? { cortanaUrl: DEFAULT_CORTANA_URL } : {}),
  }

  const scenarios: ScenarioResult[] = []
  scenarios.push(await runScenario1BugHunter(effectiveOpts))
  scenarios.push(await runScenario2MediaFunnel(effectiveOpts))
  scenarios.push(await runScenario3SecTimeTravel(effectiveOpts))
  scenarios.push(await runScenario4SilentChange(effectiveOpts))
  scenarios.push(await runScenario5MiddlewareFlywheel(effectiveOpts))
  scenarios.push(await runScenario6ProtocolAudit(effectiveOpts))

  const passedScenarios = scenarios.filter((s) => s.status === 'PASS').length
  const failedScenarios = scenarios.length - passedScenarios
  const allChecks = scenarios.flatMap((s) => s.checks)
  const passedChecks = allChecks.filter((c) => c.passed).length
  const failedChecks = allChecks.length - passedChecks
  const allLiveProbes = scenarios.flatMap((s) => s.liveProbes ?? [])
  const liveProbesOk = allLiveProbes.filter((p) => p.ok).length

  const report: SuiteReport = {
    suite: 'stream-e2e-reproducible-suite',
    version: '1.0.0',
    mode: effectiveOpts.live ? 'live' : 'offline',
    generatedAt: new Date().toISOString(),
    ...(effectiveOpts.live && effectiveOpts.cortanaUrl ? { cortanaUrl: effectiveOpts.cortanaUrl } : {}),
    summary: {
      totalScenarios: scenarios.length,
      passedScenarios,
      failedScenarios,
      totalChecks: allChecks.length,
      passedChecks,
      failedChecks,
      liveProbesTotal: allLiveProbes.length,
      liveProbesOk,
      durationMs: roundMs(performance.now() - start),
    },
    scenarios,
  }

  if (effectiveOpts.jsonOut) {
    mkdirSync(dirname(effectiveOpts.jsonOut), { recursive: true })
    writeFileSync(effectiveOpts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  if (effectiveOpts.mdOut) {
    mkdirSync(dirname(effectiveOpts.mdOut), { recursive: true })
    writeFileSync(effectiveOpts.mdOut, `${formatScorecardMarkdown(report)}\n`, 'utf8')
  }

  return report
}

export function formatScorecardTable(report: SuiteReport): string {
  const lines: string[] = []
  lines.push(`=== JaggerH/stream E2E Verification Suite (${report.mode.toUpperCase()}) ===`)
  lines.push(
    `Scenarios: ${report.summary.passedScenarios}/${report.summary.totalScenarios} PASS | ` +
      `Checks: ${report.summary.passedChecks}/${report.summary.totalChecks} PASS | ` +
      `Duration: ${report.summary.durationMs}ms` +
      (report.mode === 'live'
        ? ` | Live Probes: ${report.summary.liveProbesOk}/${report.summary.liveProbesTotal} OK`
        : ''),
  )
  lines.push('')
  lines.push('Status | Scenario                                                     | Checks | Time(ms)')
  lines.push('-------|--------------------------------------------------------------|--------|---------')
  for (const s of report.scenarios) {
    const passed = s.checks.filter((c) => c.passed).length
    const statusPad = s.status.padEnd(6)
    const titlePad = s.title.slice(0, 60).padEnd(60)
    const checksPad = `${passed}/${s.checks.length}`.padEnd(6)
    lines.push(`${statusPad} | ${titlePad} | ${checksPad} | ${String(s.durationMs).padStart(8)}`)
    for (const c of s.checks) {
      if (!c.passed) {
        lines.push(`  [FAIL] ${c.name}: ${c.detail}`)
      }
    }
    if (s.liveProbes && s.liveProbes.length > 0) {
      for (const p of s.liveProbes) {
        const badge = p.ok ? 'LIVE OK  ' : 'LIVE WARN'
        const statusStr = p.httpStatus !== null ? `HTTP ${p.httpStatus}` : 'ERR'
        const detail = p.error ? p.error : (p.note ?? '')
        lines.push(`  [${badge}] ${p.name} (${statusStr}, ${p.latencyMs}ms) — ${detail}`)
      }
    }
  }
  return lines.join('\n')
}

export function formatScorecardMarkdown(report: SuiteReport): string {
  const lines: string[] = []
  lines.push('# Stream 6-Scenario Multi-Consumer E2E Verification Scorecard')
  lines.push('')
  lines.push(`- **Mode**: \`${report.mode}\``)
  lines.push(`- **Generated At**: \`${report.generatedAt}\``)
  if (report.cortanaUrl) {
    lines.push(`- **Cortana Audit URL**: \`${report.cortanaUrl}\` (strictly read-only GET/POST checks, zero writes)`)
  }
  lines.push(
    `- **Deterministic Scenarios**: **${report.summary.passedScenarios}/${report.summary.totalScenarios} PASS** (${report.summary.passedChecks}/${report.summary.totalChecks} assertions passed in ${report.summary.durationMs}ms)`,
  )
  if (report.mode === 'live') {
    lines.push(
      `- **Live Real-World Probes**: **${report.summary.liveProbesOk}/${report.summary.liveProbesTotal} OK** (transparently reporting upstream HTTP/403/format behavior without masking)`,
    )
  }
  lines.push('')
  lines.push('## Scenario Summary')
  lines.push('')
  lines.push('| # | Scenario | Consumer | Status | Checks | Duration (ms) |')
  lines.push('|---|----------|----------|--------|--------|---------------|')
  report.scenarios.forEach((s, idx) => {
    const passed = s.checks.filter((c) => c.passed).length
    lines.push(
      `| ${idx + 1} | ${s.title} | ${s.consumer} | **${s.status}** | ${passed}/${s.checks.length} | ${s.durationMs} |`,
    )
  })
  lines.push('')

  for (const s of report.scenarios) {
    lines.push(`## ${s.title}`)
    lines.push('')
    lines.push(`- **ID**: \`${s.id}\` | **Consumer**: ${s.consumer} | **Status**: **${s.status}** (${s.durationMs}ms)`)
    lines.push('')
    lines.push('### Deterministic Checks')
    lines.push('')
    lines.push('| Check | Status | Detail |')
    lines.push('|-------|--------|--------|')
    for (const c of s.checks) {
      const safeDetail = c.detail.replace(/\|/g, '\\|')
      lines.push(`| \`${c.name}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${safeDetail} |`)
    }
    lines.push('')

    if (s.liveProbes && s.liveProbes.length > 0) {
      lines.push('### Live Read-Only Probes')
      lines.push('')
      lines.push('| Source | HTTP | Latency (ms) | Status | Parsed / Note |')
      lines.push('|--------|------|--------------|--------|---------------|')
      for (const p of s.liveProbes) {
        const httpStr = p.httpStatus !== null ? String(p.httpStatus) : 'ERR'
        const note = (p.error ? `ERROR: ${p.error}${p.note ? ` (${p.note})` : ''}` : p.note ?? 'OK').replace(/\|/g, '\\|')
        lines.push(`| ${p.name} | ${httpStr} | ${p.latencyMs} | ${p.ok ? 'OK' : 'QUIRK/FAIL'} | ${note} |`)
      }
      lines.push('')
    }
  }

  return lines.join('\n')
}
