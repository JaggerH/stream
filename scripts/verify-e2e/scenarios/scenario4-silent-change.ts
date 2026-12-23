/**
 * Scenario 4: General Silent-Change Monitor (`changedetection` + `catalog-diff` JSONPath)
 *
 * Exercises real `JaggerH/stream` modules:
 * - `diffJsonSnapshots` with targeted JSONPaths (`$.tag_name`, `$.plans[*].priceUsd`)
 * - `buildChangeDetectionWatchRequest` & `parseChangeDetectionWebhook`
 * - `computeSignalSeenKey` & `filterUnseenSignals` (replay dedup)
 */
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { diffJsonSnapshots } from '../../../src/middleware/diff/catalog-diff.ts'
import {
  buildChangeDetectionWatchRequest,
  parseChangeDetectionWebhook,
  type ChangeDetectionWatchRequestOptions,
} from '../../../src/middleware/diff/changedetection-adapter.ts'
import {
  computeSignalSeenKey,
  filterUnseenSignals,
} from '../../../src/middleware/diff/seen-ledger.ts'
import {
  makeCheck,
  roundMs,
  safeLiveGet,
  type CheckResult,
  type LiveProbeResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface Scenario4Fixture {
  githubReleaseBase: Record<string, unknown>
  githubReleaseJitterRounds: Array<Record<string, unknown>>
  githubReleaseMutated: Record<string, unknown>
  saasPricingBase: Record<string, unknown>
  saasPricingJitterRounds: Array<Record<string, unknown>>
  saasPricingMutated: Record<string, unknown>
  changeDetectionWatchSpec: ChangeDetectionWatchRequestOptions
  changeDetectionWebhook: Record<string, unknown>
}

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/scenario4-silent-change.json', import.meta.url))

async function runLiveProbes(timeoutMs: number): Promise<LiveProbeResult[]> {
  const results: LiveProbeResult[] = []
  const targets = [
    {
      name: 'GitHub Releases (JaggerH/stream)',
      url: 'https://api.github.com/repos/JaggerH/stream/releases?per_page=3',
    },
    {
      name: 'GitHub Releases (modelcontextprotocol/typescript-sdk)',
      url: 'https://api.github.com/repos/modelcontextprotocol/typescript-sdk/releases?per_page=3',
    },
  ]

  for (const target of targets) {
    const res = await safeLiveGet(target.url, { timeoutMs })
    if (!res.ok) {
      results.push({
        name: target.name,
        url: target.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: res.error ?? `HTTP ${res.status}`,
      })
      continue
    }
    try {
      const parsed: unknown = JSON.parse(res.text)
      if (!Array.isArray(parsed)) {
        results.push({
          name: target.name,
          url: target.url,
          ok: false,
          httpStatus: res.status,
          latencyMs: res.latencyMs,
          error: 'Expected array of releases',
        })
        continue
      }
      const snapshot = { releases: parsed }
      const diff = diffJsonSnapshots(snapshot, snapshot, { jsonPaths: ['$.releases[*].tag_name'] })
      const zeroDiff = diff.changed === false
      const latestTag =
        parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object'
          ? String((parsed[0] as Record<string, unknown>).tag_name ?? '')
          : '(no releases)'
      results.push({
        name: target.name,
        url: target.url,
        ok: zeroDiff,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        parsedCount: parsed.length,
        idempotentZeroDiff: zeroDiff,
        note: `releases=${parsed.length}, latestTag=${latestTag}, jsonPath-repeat-diff=${zeroDiff ? '0' : 'NON-ZERO'}`,
      })
    } catch (err) {
      results.push({
        name: target.name,
        url: target.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
  return results
}

export async function runScenario4SilentChange(opts: VerifySuiteOptions): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Scenario4Fixture

  // 1. 5-round replay testing unrelated field jitter -> 0 false positives
  let githubJitterFp = 0
  for (const round of fixture.githubReleaseJitterRounds) {
    const res = diffJsonSnapshots(fixture.githubReleaseBase, round, {
      jsonPaths: ['$.tag_name'],
    })
    if (res.changed) githubJitterFp += 1
  }

  let saasJitterFp = 0
  for (const round of fixture.saasPricingJitterRounds) {
    const res = diffJsonSnapshots(fixture.saasPricingBase, round, {
      jsonPaths: ['$.plans[*].priceUsd'],
    })
    if (res.changed) saasJitterFp += 1
  }

  const totalJitterFp = githubJitterFp + saasJitterFp
  checks.push(
    makeCheck(
      'five_round_jitter_replay_zero_fp',
      totalJitterFp === 0,
      `5 rounds GitHub release jitter FP=${githubJitterFp}, 5 rounds SaaS pricing jitter FP=${saasJitterFp} (total FP=${totalJitterFp})`,
      { githubJitterFp, saasJitterFp, roundsPerTarget: 5 },
    ),
  )

  // 2. Targeted JSONPath real mutations ($.tag_name & $.plans[*].priceUsd) -> 100% caught
  const ghMutDiff = diffJsonSnapshots(fixture.githubReleaseBase, fixture.githubReleaseMutated, {
    jsonPaths: ['$.tag_name'],
  })
  const saasMutDiff = diffJsonSnapshots(fixture.saasPricingBase, fixture.saasPricingMutated, {
    jsonPaths: ['$.plans[*].priceUsd'],
  })
  const caughtMutations = (ghMutDiff.changed ? 1 : 0) + (saasMutDiff.changed ? 1 : 0)

  checks.push(
    makeCheck(
      'targeted_jsonpath_mutations_100pct_caught',
      ghMutDiff.changed && saasMutDiff.changed,
      `caught=${caughtMutations}/2 (tag_name changed=${ghMutDiff.changed}, priceUsd changed=${saasMutDiff.changed})`,
      {
        ghChangedFields: ghMutDiff.changedFields,
        saasChangedFields: saasMutDiff.changedFields,
      },
    ),
  )

  // 3. changedetection.io watch builder + webhook parser + seen_key replay dedup -> 0 duplicate alerts
  const watchReq = buildChangeDetectionWatchRequest(fixture.changeDetectionWatchSpec)
  const watchValid =
    watchReq.url === fixture.changeDetectionWatchSpec.url &&
    Array.isArray(watchReq.include_filters) &&
    watchReq.include_filters.includes('json:$.plans[*].priceUsd')

  const sig1 = parseChangeDetectionWebhook(fixture.changeDetectionWebhook, {
    ingestedAt: '2026-12-23T04:15:00Z',
    targetSchema: 'pricing_watch',
  })
  const sigReplay = parseChangeDetectionWebhook(fixture.changeDetectionWebhook, {
    ingestedAt: '2026-12-23T04:16:00Z',
    targetSchema: 'pricing_watch',
  })

  const key1 = computeSignalSeenKey(sig1)
  const keyReplay = computeSignalSeenKey(sigReplay)
  const firstPass = filterUnseenSignals([sig1], new Set())
  const seenLedger = new Set(firstPass.newSeenKeys)
  const replayPass = filterUnseenSignals([sigReplay], seenLedger)

  checks.push(
    makeCheck(
      'changedetection_webhook_parse_and_replay_dedup',
      watchValid &&
        sig1.adapter === 'changedetection' &&
        key1 === keyReplay &&
        firstPass.unseen.length === 1 &&
        replayPass.unseen.length === 0 &&
        replayPass.blockedSeenCount === 1,
      `watchBuilt=${watchValid}, canonicalSeenKeyMatch=${key1 === keyReplay}, firstUnseen=${firstPass.unseen.length}, replayBlocked=${replayPass.blockedSeenCount}`,
      {
        seenKey: key1,
        firstUnseen: firstPass.unseen.length,
        replayBlocked: replayPass.blockedSeenCount,
      },
    ),
  )

  const liveProbes = opts.live ? await runLiveProbes(opts.liveTimeoutMs ?? 12_000) : undefined
  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-4-silent-change',
    title: 'General Silent-Change Monitor (changedetection + JSONPath)',
    consumer: 'General Monitoring',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      jitterFp: totalJitterFp,
      mutationsCaught: caughtMutations,
      replayDuplicatesBlocked: replayPass.blockedSeenCount,
    },
    ...(liveProbes ? { liveProbes } : {}),
  }
}
