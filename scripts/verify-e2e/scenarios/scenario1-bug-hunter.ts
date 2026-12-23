/**
 * Scenario 1: Bug Hunter Bounty & Security Repo Catalog Diff (`bug_hunter_bounty_delta`)
 *
 * Exercises real `JaggerH/stream` modules:
 * - `diffCatalogRecords` (JSONPath projection + ignoreFields + key-order invariance)
 * - `startEphemeralStreamServer` (`POST /api/v1/schemas`, `POST|GET /api/v1/schemas/:id/records?since=`)
 *
 * Offline: deterministic Immunefi/Cantina/Sherlock/CodeHawks + GitHub commit fixtures.
 * Live (`--live`): strictly read-only GET probes against public bounty endpoints.
 */
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { diffCatalogRecords } from '../../../src/middleware/diff/catalog-diff.ts'
import { startEphemeralStreamServer } from '../ephemeral-server.ts'
import {
  makeCheck,
  roundMs,
  safeLiveGet,
  type CheckResult,
  type LiveProbeResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface BountyEntry {
  id: string
  platform: string
  project: string
  status: string
  isPaused: boolean
  inviteOnly: boolean
  isDepositPool: boolean
  features: string[]
  maxBounty: number
  scope: string[]
  updatedDate: string
  description: string
}

interface GithubCommitEntry {
  sha: string
  repo: string
  message: string
  files: string[]
  committedAt: string
}

interface Scenario1Fixture {
  baselineCatalog: BountyEntry[]
  jitterOnlyCatalog: BountyEntry[]
  mutatedCatalog: BountyEntry[]
  githubCommits: GithubCommitEntry[]
}

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/scenario1-bug-hunter.json', import.meta.url))

const SECURITY_PATH_RE = /(?:^|\/)(?:contracts?|circuits?|programs?|pallets?|src\/(?:core|vault|bridge|auth|crypto))\/.*\.(?:sol|rs|vy|cairo|move|go|ts)$/i
const IGNORED_PATH_RE = /(?:^|\/)(?:docs?|test|tests|__tests__|mocks?|scripts)\/|(?:\.md|_test\.go|\.test\.[tj]s|\.spec\.[tj]s)$/i

/** Bug Hunter eligibility noise gate: drops paused, invite-only, pay-to-submit, and deposit-pool entries. */
export function isEligibleBounty(entry: Record<string, unknown>): boolean {
  if (entry.isPaused === true) return false
  if (entry.inviteOnly === true) return false
  if (entry.isDepositPool === true) return false
  const status = typeof entry.status === 'string' ? entry.status.toLowerCase() : ''
  if (status === 'paused' || status === 'closed' || status === 'archived') return false
  const features = Array.isArray(entry.features) ? entry.features : []
  if (
    features.some(
      (f) => typeof f === 'string' && /pay\s*to\s*submit|deposit\s*pool/i.test(f),
    )
  ) {
    return false
  }
  return true
}

export function isSecurityRelevantCommit(commit: GithubCommitEntry): boolean {
  return commit.files.some((file) => !IGNORED_PATH_RE.test(file) && SECURITY_PATH_RE.test(file))
}

const BOUNTY_DELTA_JSON_SCHEMA = {
  type: 'object',
  required: ['record_key', 'platform', 'delta_type', 'summary'],
  properties: {
    record_key: { type: 'string', minLength: 1 },
    platform: { type: 'string', minLength: 1 },
    delta_type: { type: 'string', minLength: 1 },
    max_bounty: { type: 'number', minimum: 0 },
    status: { type: 'string' },
    summary: { type: 'string', minLength: 1 },
  },
  additionalProperties: true,
}

async function runLiveProbes(timeoutMs: number): Promise<LiveProbeResult[]> {
  const probes: Array<{
    name: string
    url: string
    extractArray: (parsed: unknown) => unknown[] | null
    filterEligible?: (items: unknown[]) => unknown[]
  }> = [
    {
      name: 'Immunefi public bounties API',
      url: 'https://immunefi.com/public-api/bounties.json',
      extractArray: (p) => (Array.isArray(p) ? p : null),
      filterEligible: (items) =>
        items.filter((item) => {
          if (!item || typeof item !== 'object') return false
          const rec = item as Record<string, unknown>
          if (rec.isPaused === true) return false
          const features = Array.isArray(rec.features) ? rec.features : []
          if (features.some((f) => typeof f === 'string' && /pay to submit/i.test(f))) return false
          return true
        }),
    },
    {
      name: 'Cantina competitions API',
      url: 'https://cantina.xyz/api/v0/competitions',
      extractArray: (p) => {
        if (Array.isArray(p)) return p
        if (p && typeof p === 'object') {
          const obj = p as Record<string, unknown>
          if (Array.isArray(obj.competitions)) return obj.competitions
          if (Array.isArray(obj.data)) return obj.data
        }
        return null
      },
      filterEligible: (items) =>
        items.filter((item) => {
          if (!item || typeof item !== 'object') return false
          const rec = item as Record<string, unknown>
          if (rec.inviteOnly === true || rec.invite_only === true) return false
          if (typeof rec.kind === 'string' && /private/i.test(rec.kind)) return false
          return true
        }),
    },
    {
      name: 'Sherlock running contests API',
      url: 'https://mainnet-contest.sherlock.xyz/contests?status=RUNNING',
      extractArray: (p) => {
        if (Array.isArray(p)) return p
        if (p && typeof p === 'object') {
          const obj = p as Record<string, unknown>
          if (Array.isArray(obj.items)) return obj.items
          if (Array.isArray(obj.contests)) return obj.contests
        }
        return null
      },
    },
    {
      name: 'CodeHawks-Contests GitHub repos API',
      url: 'https://api.github.com/orgs/CodeHawks-Contests/repos?sort=created&per_page=5',
      extractArray: (p) => (Array.isArray(p) ? p : null),
    },
  ]

  const results: LiveProbeResult[] = []
  for (const probe of probes) {
    const res = await safeLiveGet(probe.url, { timeoutMs })
    if (!res.ok) {
      results.push({
        name: probe.name,
        url: probe.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: res.error ?? `HTTP ${res.status}`,
        note: res.status === 403 || res.status === 429 ? 'rate-limited or access-restricted by upstream' : undefined,
      })
      continue
    }
    try {
      const parsed: unknown = JSON.parse(res.text)
      const arr = probe.extractArray(parsed)
      if (!arr) {
        results.push({
          name: probe.name,
          url: probe.url,
          ok: false,
          httpStatus: res.status,
          latencyMs: res.latencyMs,
          error: 'JSON response did not match expected array shape',
        })
        continue
      }
      const eligible = probe.filterEligible ? probe.filterEligible(arr) : arr
      const sampleSlice = eligible.slice(0, 50)
      const idempotentDiff = diffCatalogRecords(sampleSlice, sampleSlice, {
        ignoreFields: ['updatedDate', 'updated_at', 'pushed_at'],
      })
      const zeroDiff =
        idempotentDiff.added.length === 0 &&
        idempotentDiff.removed.length === 0 &&
        idempotentDiff.updated.length === 0
      results.push({
        name: probe.name,
        url: probe.url,
        ok: zeroDiff,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        parsedCount: eligible.length,
        idempotentZeroDiff: zeroDiff,
        note: `raw=${arr.length}, eligible=${eligible.length}, repeat-diff=${zeroDiff ? '0' : 'NON-ZERO'}`,
      })
    } catch (err) {
      results.push({
        name: probe.name,
        url: probe.url,
        ok: false,
        httpStatus: res.status,
        latencyMs: res.latencyMs,
        error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
        note: res.contentType ? `content-type=${res.contentType}` : undefined,
      })
    }
  }
  return results
}

export async function runScenario1BugHunter(opts: VerifySuiteOptions): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Scenario1Fixture

  // 1. Raydium updatedDate / copy / key-order jitter + Noise filter gate -> 0 false alarms
  const baselineEligible = fixture.baselineCatalog.filter((r) => isEligibleBounty(r as unknown as Record<string, unknown>))
  const jitterEligible = fixture.jitterOnlyCatalog.filter((r) => isEligibleBounty(r as unknown as Record<string, unknown>))
  const noiseFilteredCount = fixture.jitterOnlyCatalog.length - jitterEligible.length

  const jitterDiff = diffCatalogRecords(baselineEligible, jitterEligible, {
    jsonPaths: ['$.status', '$.maxBounty', '$.scope[*]'],
    ignoreFields: ['updatedDate', 'description'],
  })
  const jitterAlerts = jitterDiff.added.length + jitterDiff.removed.length + jitterDiff.updated.length

  checks.push(
    makeCheck(
      'raydium_updatedDate_and_keyorder_zero_fp',
      jitterAlerts === 0 && jitterDiff.unchangedCount === baselineEligible.length,
      `jitter alerts=${jitterAlerts}, unchanged=${jitterDiff.unchangedCount}/${baselineEligible.length}`,
      { jitterAlerts, unchangedCount: jitterDiff.unchangedCount },
    ),
  )

  checks.push(
    makeCheck(
      'noise_gate_blocks_paused_invite_pay_deposit',
      noiseFilteredCount === 4 && jitterDiff.added.length === 0,
      `blocked ${noiseFilteredCount}/4 noise entries (isPaused, inviteOnly, Pay to Submit, deposit pool)`,
      { noiseFilteredCount },
    ),
  )

  // 2. 4 high-value catalog deltas + 1 security-path GitHub commit (TP=5/5, FP=0)
  const mutatedEligible = fixture.mutatedCatalog.filter((r) => isEligibleBounty(r as unknown as Record<string, unknown>))
  const catalogDiff = diffCatalogRecords(baselineEligible, mutatedEligible, {
    jsonPaths: ['$.status', '$.maxBounty', '$.scope[*]'],
    ignoreFields: ['updatedDate', 'description'],
  })

  // Also verify explicit paused -> live status diff against the full status-tracked baseline
  const statusTrackedDiff = diffCatalogRecords(
    fixture.baselineCatalog.filter((r) => r.id === 'sherlock:hyperbridge-v2'),
    fixture.mutatedCatalog.filter((r) => r.id === 'sherlock:hyperbridge-v2'),
    { jsonPaths: ['$.status', '$.isPaused'], ignoreFields: ['updatedDate', 'description'] },
  )

  const addedIds = catalogDiff.added.map((r) => (r as BountyEntry).id)
  const updatedById = new Map(catalogDiff.updated.map((u) => [u.key, u]))

  const tp1NewCompetition = addedIds.includes('cantina:zero-knowledge-rollup-audit')
  const tp2MaxBountyRaise =
    updatedById.has('immunefi:aether-vault') &&
    (updatedById.get('immunefi:aether-vault')!.after as BountyEntry).maxBounty === 250000
  const tp3PausedToLive =
    addedIds.includes('sherlock:hyperbridge-v2') &&
    statusTrackedDiff.updated.length === 1 &&
    statusTrackedDiff.updated[0].changedFields.some((f) => f.includes('status'))
  const tp4NewContractScope =
    updatedById.has('codehawks:lending-core') &&
    (updatedById.get('codehawks:lending-core')!.after as BountyEntry).scope.length === 2
  const raydiumUntouched = !addedIds.includes('immunefi:raydium') && !updatedById.has('immunefi:raydium')

  const caughtCommits = fixture.githubCommits.filter(isSecurityRelevantCommit)
  const ignoredCommits = fixture.githubCommits.filter((c) => !isSecurityRelevantCommit(c))
  const tp5SecurityCommit =
    caughtCommits.length === 1 &&
    caughtCommits[0].files.includes('contracts/Vault.sol') &&
    ignoredCommits.length === 2

  const tpCount = [
    tp1NewCompetition,
    tp2MaxBountyRaise,
    tp3PausedToLive,
    tp4NewContractScope,
    tp5SecurityCommit,
  ].filter(Boolean).length
  const fpCount =
    (raydiumUntouched ? 0 : 1) +
    Math.max(0, catalogDiff.added.length + catalogDiff.updated.length - 4) +
    Math.max(0, caughtCommits.length - 1)

  checks.push(
    makeCheck(
      'five_real_deltas_tp5_fp0',
      tpCount === 5 && fpCount === 0 && raydiumUntouched,
      `TP=${tpCount}/5 (newComp=${tp1NewCompetition}, maxBounty=${tp2MaxBountyRaise}, pausedToLive=${tp3PausedToLive}, newScope=${tp4NewContractScope}, secCommit=${tp5SecurityCommit}), FP=${fpCount}`,
      { tpCount, fpCount, addedCount: catalogDiff.added.length, updatedCount: catalogDiff.updated.length },
    ),
  )

  // 3. 0-token precheck cursor on ephemeral local Stream HTTP server
  const server = await startEphemeralStreamServer()
  let precheckZeroRecords = false
  let deltaCursorCount = 0
  let replayDuplicateInserts = -1
  try {
    const regRes = await fetch(`${server.baseUrl}/api/v1/schemas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schemaId: 'bug_hunter_bounty_delta',
        name: 'Bug Hunter Bounty Deltas',
        primaryKey: 'record_key',
        updatePolicy: 'upsert',
        jsonSchema: BOUNTY_DELTA_JSON_SCHEMA,
      }),
    })
    if (!regRes.ok) throw new Error(`Schema register failed: HTTP ${regRes.status}`)

    const baselineRows = baselineEligible.map((b) => ({
      record_key: b.id,
      platform: b.platform,
      delta_type: 'baseline',
      max_bounty: b.maxBounty,
      status: b.status,
      summary: `${b.project} baseline ($${b.maxBounty})`,
    }))

    const writeBaseRes = await fetch(`${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: baselineRows, sourceId: 'bug-hunter-cron' }),
    })
    const writeBaseJson = (await writeBaseRes.json()) as {
      ok: boolean
      data: { inserted: number; rows: Array<{ updatedAt: string }> }
    }
    const cursor = writeBaseJson.data.rows.map((r) => r.updatedAt).sort().at(-1)!

    // Re-write identical baseline -> 0 changes -> cursor query returns 0 records (0 LLM wakeup!)
    const replayBaseRes = await fetch(`${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: baselineRows, sourceId: 'bug-hunter-cron' }),
    })
    const replayBaseJson = (await replayBaseRes.json()) as {
      ok: boolean
      data: { inserted: number; updated: number; unchanged: number }
    }

    const unchangedQueryRes = await fetch(
      `${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records?since=${encodeURIComponent(cursor)}`,
    )
    const unchangedQueryJson = (await unchangedQueryRes.json()) as { ok: boolean; data: unknown[] }
    precheckZeroRecords =
      replayBaseJson.data.inserted === 0 &&
      replayBaseJson.data.updated === 0 &&
      unchangedQueryJson.data.length === 0

    // Inject the 5 real delta records
    const deltaRecords = [
      {
        record_key: 'cantina:zero-knowledge-rollup-audit',
        platform: 'cantina',
        delta_type: 'new_competition',
        max_bounty: 400000,
        status: 'upcoming',
        summary: 'New UPCOMING ZK Rollup Prover Competition ($400k)',
      },
      {
        record_key: 'immunefi:aether-vault',
        platform: 'immunefi',
        delta_type: 'max_bounty_raised',
        max_bounty: 250000,
        status: 'live',
        summary: 'Aether Vault maxBounty increased $100k -> $250k',
      },
      {
        record_key: 'sherlock:hyperbridge-v2',
        platform: 'sherlock',
        delta_type: 'status_paused_to_live',
        max_bounty: 150000,
        status: 'live',
        summary: 'Hyperbridge V2 flipped paused -> live',
      },
      {
        record_key: 'codehawks:lending-core',
        platform: 'codehawks',
        delta_type: 'scope_expanded',
        max_bounty: 75000,
        status: 'live',
        summary: 'Lending Core added new VaultProxy contract address',
      },
      {
        record_key: `github:${caughtCommits[0].sha}`,
        platform: 'github',
        delta_type: 'security_commit',
        max_bounty: 0,
        status: 'committed',
        summary: `Security commit touching ${caughtCommits[0].files.join(', ')}`,
      },
    ]

    const writeDeltaRes = await fetch(`${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: deltaRecords, sourceId: 'bug-hunter-cron' }),
    })
    if (!writeDeltaRes.ok) throw new Error(`Delta write failed: HTTP ${writeDeltaRes.status}`)

    const sinceRes = await fetch(
      `${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records?since=${encodeURIComponent(cursor)}`,
    )
    const sinceJson = (await sinceRes.json()) as { ok: boolean; data: unknown[] }
    deltaCursorCount = sinceJson.data.length

    // Replay identical delta batch -> 0 duplicate inserts
    const replayDeltaRes = await fetch(`${server.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: deltaRecords, sourceId: 'bug-hunter-cron' }),
    })
    const replayDeltaJson = (await replayDeltaRes.json()) as {
      ok: boolean
      data: { inserted: number; updated: number; unchanged: number }
    }
    replayDuplicateInserts = replayDeltaJson.data.inserted + replayDeltaJson.data.updated
  } finally {
    await server.close()
  }

  checks.push(
    makeCheck(
      'zero_token_precheck_cursor_and_idempotent_replay',
      precheckZeroRecords && deltaCursorCount === 5 && replayDuplicateInserts === 0,
      `unchanged since-query=0 (${precheckZeroRecords}), after delta since-query=${deltaCursorCount}/5, replay dup writes=${replayDuplicateInserts}`,
      { precheckZeroRecords, deltaCursorCount, replayDuplicateInserts },
    ),
  )

  const liveProbes = opts.live ? await runLiveProbes(opts.liveTimeoutMs ?? 12_000) : undefined
  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-1-bug-hunter',
    title: 'Bug Hunter Bounty & Security Repo Catalog Diff',
    consumer: 'Bug Hunter',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      tp: tpCount,
      fp: fpCount,
      noiseFilteredCount,
      deltaCursorCount,
      replayDuplicateInserts,
    },
    ...(liveProbes ? { liveProbes } : {}),
  }
}
