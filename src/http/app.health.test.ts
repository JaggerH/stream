import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHttpApp, type HealthInfo } from './app.ts'
import { StreamService } from '../mcp/tools.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { ItemStore } from '../item-store.ts'
import { UserStore } from '../store/user-store.ts'
import { readCommit, repoRoot } from './build-identity.ts'

/**
 * `/api/health` 带上「我跑的是哪一份代码」。它是免鉴权探针（MCP spawn 靠它判存活），
 * 所以这里钉两件事：字段确实回了，以及**取字段的过程炸了也不许影响探活**。
 */
describe('GET /api/health', () => {
  let dir: string
  let dedup: DedupStore
  let itemStore: ItemStore
  let channels: UserStore
  const health: () => Promise<HealthInfo> = async () => ({
    cookies: { domains: [], updatedAt: null },
    manifests: 0,
    streams: 0,
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'app-health-'))
    dedup = new DedupStore(join(dir, 'dedup.db'))
    itemStore = new ItemStore(join(dir, 'items.db'))
    channels = new UserStore(join(dir, 'stream.db'))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    channels.close()
    dedup.close()
    itemStore.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function makeApp(extra?: { extHealth?: () => { connected: boolean; extVersion: string | null; extBuildCommit: string | null } }) {
    const scheduler = new Scheduler({
      registry: new Registry([]),
      streams: [],
      adapters: new Map(),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      dedup,
    })
    const service = new StreamService({ registry: new Registry([]), scheduler, channels })
    return createHttpApp({ service, itemStore, health, ...extra })
  }

  it('回 commit / started_at / dirty_since_start,好让人核对活体跑的是哪一份代码', async () => {
    const res = await makeApp().request('/api/health')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    // 发布归档没有 `.git`，健康检查应如实省略 commit，而不是把探针变成 500。
    expect(body.commit).toBe(readCommit(repoRoot))
    expect(typeof body.started_at).toBe('string')
    expect(Number.isFinite(body.dirty_since_start)).toBe(true)
  })

  it('取身份的那步整个抛了,探活仍然 200——只是少几个字段', async () => {
    const mod = await import('./build-identity.ts')
    vi.spyOn(mod, 'buildIdentity').mockImplementation(() => {
      throw new Error('boom')
    })
    const res = await makeApp().request('/api/health')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.commit).toBeUndefined()
  })

  it('extension 漂移摘要：匹配 commit → stale:false，不匹配 / 缺失 build_commit → stale:true，未连 → stale:false', async () => {
    const serverCommit = readCommit(repoRoot) ?? '489538d'
    const mod = await import('./build-identity.ts')
    vi.spyOn(mod, 'buildIdentity').mockReturnValue({
      started_at: '2026-12-14T15:00:00.000Z',
      commit: serverCommit,
      dirty_since_start: 0,
    })

    // 1. 匹配 commit → stale: false
    const matching = await makeApp({
      extHealth: () => ({ connected: true, extVersion: '0.2.0', extBuildCommit: serverCommit }),
    }).request('/api/health')
    expect((await matching.json() as { extension: unknown }).extension).toEqual({
      connected: true,
      version: '0.2.0',
      build_commit: serverCommit,
      stale: false,
    })

    // 2. 不匹配 commit → stale: true
    const mismatched = await makeApp({
      extHealth: () => ({ connected: true, extVersion: '0.2.0', extBuildCommit: '0000000' }),
    }).request('/api/health')
    expect((await mismatched.json() as { extension: unknown }).extension).toEqual({
      connected: true,
      version: '0.2.0',
      build_commit: '0000000',
      stale: true,
    })

    // 3. 老扩展缺 build_commit → stale: true
    const legacy = await makeApp({
      extHealth: () => ({ connected: true, extVersion: null, extBuildCommit: null }),
    }).request('/api/health')
    expect((await legacy.json() as { extension: unknown }).extension).toEqual({
      connected: true,
      version: null,
      build_commit: null,
      stale: true,
    })

    // 4. build_commit === 'unknown' → stale: true
    const unknownBuild = await makeApp({
      extHealth: () => ({ connected: true, extVersion: '0.2.0', extBuildCommit: 'unknown' }),
    }).request('/api/health')
    expect((await unknownBuild.json() as { extension: unknown }).extension).toEqual({
      connected: true,
      version: '0.2.0',
      build_commit: 'unknown',
      stale: true,
    })

    // 5. 未连接 → stale: false
    const disconnected = await makeApp({
      extHealth: () => ({ connected: false, extVersion: null, extBuildCommit: null }),
    }).request('/api/health')
    expect((await disconnected.json() as { extension: unknown }).extension).toEqual({
      connected: false,
      version: null,
      build_commit: null,
      stale: false,
    })

    // 6. extHealth 抛错不影响 /api/health 200
    const broken = await makeApp({
      extHealth: () => { throw new Error('ext boom') },
    }).request('/api/health')
    expect(broken.status).toBe(200)
    const brokenBody = (await broken.json()) as Record<string, unknown>
    expect(brokenBody.ok).toBe(true)
    expect(brokenBody.extension).toBeUndefined()
  })
})
