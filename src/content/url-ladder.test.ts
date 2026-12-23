import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { UrlReaderLadder } from './url-ladder.ts'
import {
  DEFAULT_AUTO_PARK_AFTER_MS,
  DEFAULT_COOLDOWN_STEPS_MS,
  UrlPluginHealthStore,
} from './url-plugin-health.ts'
import type { UrlReaderPlugin, UrlReaderResult } from './url-plugin.ts'

const GOOD_BODY =
  'A complete technical summary explaining how tiered URL extraction avoids brittle scrapers and maintains resilient fallback guarantees across diverse web publishers.'

function makePlugin(overrides: Partial<UrlReaderPlugin> & { id: string }): UrlReaderPlugin {
  return {
    tier: 0,
    urlPatterns: [/^https:\/\/posts\.example\.com\/item\/\d+/],
    read: async () => ({
      text: GOOD_BODY,
      title: 'Example Post',
    }),
    ...overrides,
  }
}

describe('UrlReaderLadder + UrlPluginHealthStore (anti-rot circuit breaker & 7-day auto-park)', () => {
  it('executes matching plugins in ascending tier order (0 → 1 → 2) and falls through on error, 404/500, empty body, timeout, and boilerplate rejection', async () => {
    const order: string[] = []

    const tier2: UrlReaderPlugin = makePlugin({
      id: 'tier2-browser',
      tier: 2,
      urlPatterns: [/^https:\/\//],
      read: async () => {
        order.push('tier2')
        return { text: `Tier 2 browser fallback recovered full content: ${GOOD_BODY}`, title: 'Recovered' }
      },
    })

    const tier0Error: UrlReaderPlugin = makePlugin({
      id: 'tier0-500',
      tier: 0,
      read: async () => {
        order.push('tier0-500')
        throw new Error('HTTP 500 upstream failure')
      },
    })

    const tier0Empty: UrlReaderPlugin = makePlugin({
      id: 'tier0-empty',
      tier: 0,
      read: async () => {
        order.push('tier0-empty')
        return { text: '   ' }
      },
    })

    const tier0Junk: UrlReaderPlugin = makePlugin({
      id: 'tier0-junk',
      tier: 0,
      read: async () => {
        order.push('tier0-junk')
        return { text: 'Attention Required! | Cloudflare. Please enable JavaScript and cookies to continue.' }
      },
    })

    const tier0Timeout: UrlReaderPlugin = makePlugin({
      id: 'tier0-timeout',
      tier: 0,
      timeoutMs: 25,
      read: async () => {
        order.push('tier0-timeout')
        return await new Promise<UrlReaderResult>(() => {
          // Never resolves — triggers timeout fallthrough
        })
      },
    })

    const tier1Decline: UrlReaderPlugin = makePlugin({
      id: 'tier1-static',
      tier: 1,
      urlPatterns: [/^https:\/\//],
      trackHealth: false,
      read: async () => {
        order.push('tier1')
        return null
      },
    })

    // Register out of order to prove ascending tier sorting
    const ladder = new UrlReaderLadder({
      plugins: [tier2, tier1Decline, tier0Error, tier0Empty, tier0Junk, tier0Timeout],
    })
    try {
      const outcome = await ladder.read('https://posts.example.com/item/42')
      expect(outcome.ok).toBe(true)
      expect(outcome.pluginId).toBe('tier2-browser')
      expect(outcome.tier).toBe(2)
      expect(outcome.result?.title).toBe('Recovered')
      expect(order).toEqual(['tier0-500', 'tier0-empty', 'tier0-junk', 'tier0-timeout', 'tier1', 'tier2'])
      expect(outcome.attempts.map((a) => [a.pluginId, a.status])).toEqual([
        ['tier0-500', 'error'],
        ['tier0-empty', 'declined'],
        ['tier0-junk', 'rejected_guard'],
        ['tier0-timeout', 'timeout'],
        ['tier1-static', 'declined'],
        ['tier2-browser', 'hit'],
      ])
    } finally {
      ladder.close()
    }
  })

  it('opens circuit after 3 consecutive failures (0ms skip), follows 10m → 1h → 6h → 24h exponential cooldown, and resets to healthy after 1 half-open probe success', async () => {
    let clock = Date.parse('2026-12-01T00:00:00.000Z')
    let shouldFail = true
    const tier0Spy = vi.fn(async () => {
      if (shouldFail) throw new Error('HTTP 503 service unavailable')
      return { text: GOOD_BODY, title: 'Recovered Tier 0' }
    })
    const tier1Spy = vi.fn(async () => ({
      text: `Tier 1 fallback body: ${GOOD_BODY}`,
      title: 'Tier 1 Fallback',
    }))

    const db = new Database(':memory:')
    const health = new UrlPluginHealthStore(db, { now: () => clock })
    const ladder = new UrlReaderLadder({
      healthStore: health,
      now: () => clock,
      plugins: [
        makePlugin({ id: 'tier0-api', tier: 0, read: tier0Spy }),
        makePlugin({ id: 'tier1-static', tier: 1, urlPatterns: [/^https:\/\//], trackHealth: false, read: tier1Spy }),
      ],
    })

    try {
      // Failures 1 & 2 keep circuit healthy (threshold is 3)
      for (let i = 1; i <= 2; i++) {
        const res = await ladder.read(`https://posts.example.com/item/${i}`)
        expect(res.pluginId).toBe('tier1-static')
        expect(health.getHealth('tier0-api')?.state).toBe('healthy')
        expect(health.getHealth('tier0-api')?.consecutiveFailures).toBe(i)
      }
      expect(tier0Spy).toHaveBeenCalledTimes(2)

      // Failure 3 opens circuit with step 0 cooldown = 10m
      await ladder.read('https://posts.example.com/item/3')
      expect(tier0Spy).toHaveBeenCalledTimes(3)
      const open1 = health.getHealth('tier0-api')!
      expect(open1.state).toBe('open')
      expect(open1.openCount).toBe(1)
      expect(Date.parse(open1.cooldownUntil!) - clock).toBe(DEFAULT_COOLDOWN_STEPS_MS[0]) // 10m

      // While open: 0ms skip, tier0Spy is NOT called
      clock += 5 * 60 * 1000 // +5m (still inside 10m cooldown)
      const skipped = await ladder.read('https://posts.example.com/item/4')
      expect(tier0Spy).toHaveBeenCalledTimes(3)
      expect(skipped.pluginId).toBe('tier1-static')
      expect(skipped.attempts[0]).toMatchObject({
        pluginId: 'tier0-api',
        status: 'skipped_open',
        durationMs: 0,
      })

      // Step 1 → Step 2 (1h): expire 10m cooldown, probe fails
      clock += 5 * 60 * 1000 // +10m total
      await ladder.read('https://posts.example.com/item/5')
      expect(tier0Spy).toHaveBeenCalledTimes(4)
      const open2 = health.getHealth('tier0-api')!
      expect(open2.state).toBe('open')
      expect(open2.openCount).toBe(2)
      expect(Date.parse(open2.cooldownUntil!) - clock).toBe(DEFAULT_COOLDOWN_STEPS_MS[1]) // 1h

      // Step 2 → Step 3 (6h): expire 1h cooldown, probe fails
      clock += DEFAULT_COOLDOWN_STEPS_MS[1]!
      await ladder.read('https://posts.example.com/item/6')
      expect(tier0Spy).toHaveBeenCalledTimes(5)
      const open3 = health.getHealth('tier0-api')!
      expect(open3.openCount).toBe(3)
      expect(Date.parse(open3.cooldownUntil!) - clock).toBe(DEFAULT_COOLDOWN_STEPS_MS[2]) // 6h

      // Step 3 → Step 4 (24h): expire 6h cooldown, probe fails
      clock += DEFAULT_COOLDOWN_STEPS_MS[2]!
      await ladder.read('https://posts.example.com/item/7')
      expect(tier0Spy).toHaveBeenCalledTimes(6)
      const open4 = health.getHealth('tier0-api')!
      expect(open4.openCount).toBe(4)
      expect(Date.parse(open4.cooldownUntil!) - clock).toBe(DEFAULT_COOLDOWN_STEPS_MS[3]) // 24h

      // Recovery: expire 24h cooldown, single half_open probe succeeds → resets to healthy
      clock += DEFAULT_COOLDOWN_STEPS_MS[3]!
      shouldFail = false
      const recovered = await ladder.read('https://posts.example.com/item/8')
      expect(recovered.ok).toBe(true)
      expect(recovered.pluginId).toBe('tier0-api')
      expect(recovered.tier).toBe(0)
      expect(recovered.result?.title).toBe('Recovered Tier 0')

      const healthy = health.getHealth('tier0-api')!
      expect(healthy.state).toBe('healthy')
      expect(healthy.consecutiveFailures).toBe(0)
      expect(healthy.openCount).toBe(0)
      expect(healthy.firstFailureAt).toBeNull()
      expect(healthy.cooldownUntil).toBeNull()
      expect(healthy.lastError).toBeNull()
      expect(healthy.totalSuccesses).toBe(1)
    } finally {
      db.close()
    }
  })

  it('auto-parks plugin after >= 7 days continuous failure, persists across SQLite reopen, and restores via unparkPlugin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'url-ladder-park-'))
    const dbPath = join(dir, 'knowledge.db')
    let clock = Date.parse('2026-12-01T00:00:00.000Z')
    let upstreamAlive = false

    const makeTier0 = () =>
      makePlugin({
        id: 'rot-prone-api',
        tier: 0,
        canaryUrl: 'https://posts.example.com/item/canary',
        read: async () => {
          if (!upstreamAlive) throw new Error('HTTP 410 Gone')
          return { text: GOOD_BODY, title: 'Canary Alive' }
        },
      })

    const tier1 = makePlugin({
      id: 'tier1-static',
      tier: 1,
      urlPatterns: [/^https:\/\//],
      trackHealth: false,
      read: async () => ({ text: `Fallback: ${GOOD_BODY}` }),
    })

    try {
      // Session 1: fail 3 times to open circuit, then advance >= 7 days and fail probe → auto-park
      const db1 = new Database(dbPath)
      const health1 = new UrlPluginHealthStore(db1, { now: () => clock })
      const ladder1 = new UrlReaderLadder({
        healthStore: health1,
        now: () => clock,
        plugins: [makeTier0(), tier1],
      })

      await ladder1.read('https://posts.example.com/item/1')
      await ladder1.read('https://posts.example.com/item/2')
      await ladder1.read('https://posts.example.com/item/3')
      expect(health1.getHealth('rot-prone-api')?.state).toBe('open')

      // Advance exactly 7 days from first failure; probe fails → transitions to parked
      clock += DEFAULT_AUTO_PARK_AFTER_MS
      await ladder1.read('https://posts.example.com/item/4')
      const parked = health1.getHealth('rot-prone-api')!
      expect(parked.state).toBe('parked')
      expect(parked.parkedAt).toBe(new Date(clock).toISOString())
      expect(parked.parkReason).toContain('Auto-parked')
      expect(parked.cooldownUntil).toBeNull()
      db1.close()

      // Session 2: reopen SQLite DB and verify parked state persists with 0ms skip
      const db2 = new Database(dbPath)
      const health2 = new UrlPluginHealthStore(db2, { now: () => clock })
      const spy = vi.fn(async () => ({ text: GOOD_BODY, title: 'Should Not Run While Parked' }))
      const ladder2 = new UrlReaderLadder({
        healthStore: health2,
        now: () => clock,
        plugins: [
          makePlugin({
            id: 'rot-prone-api',
            tier: 0,
            canaryUrl: 'https://posts.example.com/item/canary',
            read: async (u, c) => (upstreamAlive ? spy() : makeTier0().read(u, c)),
          }),
          tier1,
        ],
      })

      const skipped = await ladder2.read('https://posts.example.com/item/5')
      expect(spy).not.toHaveBeenCalled()
      expect(skipped.pluginId).toBe('tier1-static')
      expect(skipped.attempts[0]).toMatchObject({
        pluginId: 'rot-prone-api',
        status: 'skipped_parked',
        durationMs: 0,
      })

      // Canary probe while still dead refuses to unpark
      const failedCanary = await ladder2.unparkPlugin('rot-prone-api', { probeCanary: true })
      expect(failedCanary.restored).toBe(false)
      expect(health2.getHealth('rot-prone-api')?.state).toBe('parked')

      // Upstream recovers → canary probe restores plugin to healthy
      upstreamAlive = true
      clock += 60_000
      const restored = await ladder2.unparkPlugin('rot-prone-api', { probeCanary: true })
      expect(restored.restored).toBe(true)
      expect(restored.health?.state).toBe('healthy')
      expect(restored.health?.parkedAt).toBeNull()
      expect(restored.health?.parkReason).toBeNull()

      // Next read routes to restored Tier-0 plugin
      const active = await ladder2.read('https://posts.example.com/item/6')
      expect(active.ok).toBe(true)
      expect(active.pluginId).toBe('rot-prone-api')
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves bounded TTL cache hits without duplicate upstream calls and refreshes after expiry', async () => {
    let clock = Date.parse('2026-12-01T00:00:00.000Z')
    let calls = 0
    const ladder = new UrlReaderLadder({
      now: () => clock,
      maxCacheEntries: 2,
      plugins: [
        makePlugin({
          id: 'cached-tier0',
          tier: 0,
          cacheTtlMs: 60_000,
          read: async (url) => {
            calls += 1
            return { text: `Body #${calls} for ${url}: ${GOOD_BODY}`, title: `Call ${calls}` }
          },
        }),
      ],
    })

    try {
      const r1 = await ladder.read('https://posts.example.com/item/100')
      expect(r1.ok).toBe(true)
      expect(r1.cached).toBe(false)
      expect(calls).toBe(1)

      // Within TTL → cache hit, zero upstream call
      clock += 30_000
      const r2 = await ladder.read('https://posts.example.com/item/100')
      expect(r2.ok).toBe(true)
      expect(r2.cached).toBe(true)
      expect(r2.result?.title).toBe('Call 1')
      expect(r2.attempts[0]?.status).toBe('cache_hit')
      expect(calls).toBe(1)

      // Distinct pluginOptions get distinct cache entry
      const rOpt = await ladder.read('https://posts.example.com/item/100', {
        pluginOptions: { includeThread: true },
      })
      expect(rOpt.cached).toBe(false)
      expect(calls).toBe(2)

      // Past TTL → upstream re-fetched
      clock += 60_000
      const r3 = await ladder.read('https://posts.example.com/item/100')
      expect(r3.ok).toBe(true)
      expect(r3.cached).toBe(false)
      expect(r3.result?.title).toBe('Call 3')
      expect(calls).toBe(3)
    } finally {
      ladder.close()
    }
  })
})
