import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InterventionRunStore } from './run-store.ts'
import { createUnifiedDiff } from './unified-diff.ts'
import { mountInterventionRoutes } from '../http/intervention-routes.ts'
import { mountLocalRecipeRoutes } from '../http/local-recipes-routes.ts'
import { createHttpApiFixture } from '../http/__fixtures__/app-harness.ts'
import { StateGraphStore } from '../replay/state-graph-store.ts'
import { RepairLedger } from '../replay/repair-ledger.ts'
import { loadRecipePackages, mountRecipePackages } from '../replay/recipe-package.ts'
import type { Recipe } from '../replay/recipe.ts'
import { WebhookSubscriptionStore, WebhookDispatcher, verifyWebhookSignature } from '../webhooks/index.ts'
import { runActionRecipe } from '../mcp/action-recipe.ts'
import type { DesktopRecipe } from '../replay/desktop-recipe.ts'
import type { DesktopDriver } from '../replay/desktop-driver.ts'
import { parseCliArgs } from '../install/cli.ts'
import { runExportHotfixCommand } from '../install/middleware-cli.ts'

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

function makeHttpRecipe(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind: 'http',
    sourceId: 'feed',
    request: { url: 'https://example.com/api/v1/list?page=1', method: 'GET' },
    pagination: { mode: 'increment', param: 'page', start: 1, step: 1, itemsAt: 'data.items', maxPages: 1 },
    assert: [{ path: 'data.items', desc: 'list endpoint returned data.items' }],
    mapping: { guid: 'id', title: 'title', link: 'url' },
    meta: { normalizer: 'generic', type: 'post', description: 'demo feed' },
    ...over,
  }
}

describe('Recipe Drift Governance — 4-gate validation, dual-track auto-apply, zero-restart reload & hotfix export', () => {
  let root: string
  let builtinDir: string
  let userDir: string
  let pkgDir: string
  let recipePath: string
  let store: InterventionRunStore
  let graphs: StateGraphStore
  let ledger: RepairLedger
  let webhookDb: Database.Database
  let webhookStore: WebhookSubscriptionStore
  let webhookDispatcher: WebhookDispatcher
  let deliveredWebhooks: Array<{ url: string; headers: Record<string, string>; rawBody: string; parsed: Record<string, unknown> }>
  let liveRecipes: Map<string, Recipe>
  let reloadCount: number
  let app: Hono

  const sourceId = 'local/acme/feed'
  const pkgName = 'acme'

  function writePkgRecipe(recipe: Record<string, unknown>) {
    writeFileSync(recipePath, JSON.stringify(recipe, null, 2) + '\n', 'utf8')
  }

  function reloadNow() {
    reloadCount++
    const mounted = mountRecipePackages(builtinDir, userDir)
    liveRecipes = mounted.recipes
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'drift-gov-'))
    builtinDir = join(root, 'builtin')
    userDir = join(root, 'recipes')
    pkgDir = join(userDir, pkgName)
    mkdirSync(builtinDir, { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ stream: { type: 'recipe', name: pkgName, facility: pkgName, schemaVersion: 1 } }),
    )
    recipePath = join(pkgDir, 'feed.recipe.json')
    writePkgRecipe(makeHttpRecipe())

    store = new InterventionRunStore(join(root, 'interventions.db'))
    graphs = new StateGraphStore(join(root, 'state-graphs'), () => undefined)
    ledger = new RepairLedger(join(root, 'repair-ledger.json'), { driftK: 2 })
    liveRecipes = new Map()
    reloadCount = 0
    reloadNow()

    webhookDb = new Database(':memory:')
    webhookStore = new WebhookSubscriptionStore(webhookDb, { allowPrivateHosts: true })
    deliveredWebhooks = []
    webhookDispatcher = new WebhookDispatcher(webhookStore, {
      fetch: async (url, init) => {
        const rawBody = String(init.body ?? '')
        deliveredWebhooks.push({
          url,
          headers: (init.headers ?? {}) as Record<string, string>,
          rawBody,
          parsed: JSON.parse(rawBody) as Record<string, unknown>,
        })
        return { status: 200, ok: true, text: async () => 'ok' }
      },
      baseBackoffMs: 0,
    })

    app = new Hono()
    mountLocalRecipeRoutes(app, {
      recipesDir: userDir,
      mounted: (id) => liveRecipes.has(id),
      reloadRecipes: reloadNow,
      listPackages: () => {
        const loaded = loadRecipePackages(userDir)
        return loaded.descriptors.map((d) => ({
          pkgName: d.name ?? d.facility,
          version: d.version ?? '1.0.0',
          layer: 'user' as const,
          recipeNames: d.sources.map((s) => s.id.split('/').pop()!),
          dir: d.dir,
        }))
      },
      reconcileHotfixes: (readFile) => store.reconcileHotfixes(readFile),
      dirtyPackages: () => store.dirtyPackages(),
      dirtyRecipePaths: () => store.dirtyRecipePaths(),
    })

    mountInterventionRoutes(app, {
      store,
      graphs,
      resolveRecipe: (sid, rName) => {
        if (sid !== sourceId && rName !== 'feed') return undefined
        const rawContent = readFileSync(recipePath, 'utf8')
        return {
          sourceId,
          localSourceId: 'feed',
          pkgName,
          facility: pkgName,
          recipePath,
          recipe: JSON.parse(rawContent) as Recipe,
          rawContent,
        }
      },
      pkgNameFor: () => pkgName,
      reloadRecipes: reloadNow,
      clearQuarantine: (sid, newVer) => {
        ledger.shouldRun(sid, newVer)
        ledger.recordSuccess(sid)
      },
      onAutoHealed: async (payload) => {
        await webhookDispatcher.dispatchEvent({
          eventType: 'recipe.auto_healed',
          items: [payload as unknown as Record<string, unknown>],
          sourceId: payload.sourceId,
        })
      },
    })
  })

  afterEach(() => {
    store.close()
    webhookDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('rejects candidate that mutates assertionSnapshot with HTTP 422 and NEVER writes to disk', async () => {
    const before = readFileSync(recipePath, 'utf8')
    const mutatedCandidate = makeHttpRecipe({
      version: 2,
      assert: [{ path: 'data.other', desc: 'weakened assertion' }],
    })
    const res = await app.request('/api/interventions/proposals/external', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceId,
        candidateRecipe: mutatedCandidate,
        probePassed: true,
        autoApplyIfReadOnlyProbed: true,
      }),
    })
    expect(res.status).toBe(422)
    const body = (await res.json()) as { ok: boolean; error: string; gates: Record<string, string>; mutatedAssertions: string[] }
    expect(body.ok).toBe(false)
    expect(body.error).toBe('validation_failed')
    expect(body.gates.assertions).not.toBe('ok')
    expect(body.mutatedAssertions).toContain('assert')
    expect(readFileSync(recipePath, 'utf8')).toBe(before)
    expect(store.listHotfixes({ all: true })).toHaveLength(0)
  })

  it('rejects candidate with non-incremented version with HTTP 422', async () => {
    const badVersion = makeHttpRecipe({ version: 5 })
    const res = await app.request('/api/interventions/proposals/external', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId, candidateRecipe: badVersion, probePassed: true }),
    })
    expect(res.status).toBe(422)
    const body = (await res.json()) as { gates: Record<string, string> }
    expect(body.gates.version).not.toBe('ok')
  })

  it('forces write_external and write_draft recipes to pending (201) even when autoApplyIfReadOnlyProbed=true & probePassed=true', async () => {
    for (const effectClass of ['write_external', 'write_draft'] as const) {
      writePkgRecipe(makeHttpRecipe({ effectClass, meta: { normalizer: 'generic', type: 'post', effects: ['write'] } }))
      const before = readFileSync(recipePath, 'utf8')
      const candidate = makeHttpRecipe({
        version: 2,
        effectClass,
        request: { url: 'https://example.com/api/v2/list?page=1', method: 'GET' },
        meta: { normalizer: 'generic', type: 'post', effects: ['write'] },
      })
      const res = await app.request('/api/interventions/proposals/external', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceId,
          candidateRecipe: candidate,
          summary: 'update endpoint',
          author: 'repair-bot',
          probePassed: true,
          autoApplyIfReadOnlyProbed: true,
        }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        ok: boolean
        proposalId: string
        status: string
        effectClass: string
        autoApplied: boolean
        requiresApproval: boolean
      }
      expect(body).toMatchObject({
        ok: true,
        status: 'pending',
        effectClass,
        autoApplied: false,
        requiresApproval: true,
      })
      // Disk MUST NOT have been touched
      expect(readFileSync(recipePath, 'utf8')).toBe(before)
      expect(store.getProposal(body.proposalId)!.status).toBe('pending')
    }
  })

  it('auto-applies read_only probed proposal, hot-reloads synchronously, clears quarantine, records hotfixDirty, and emits signed recipe.auto_healed webhook', async () => {
    const sub = webhookStore.createSubscription({
      name: 'drift-watcher',
      webhookUrl: 'http://127.0.0.1:9999/hook',
      filter: { eventTypes: ['recipe.auto_healed'] },
    })

    // Quarantine source at v1
    ledger.recordDrift(sourceId, 'stale_ref', 1)
    ledger.recordDrift(sourceId, 'stale_ref', 1)
    expect(ledger.get(sourceId)!.status).toBe('quarantined')
    expect(ledger.shouldRun(sourceId, 1)).toBe(false)

    const beforeRaw = readFileSync(recipePath, 'utf8')
    const candidate = makeHttpRecipe({
      version: 2,
      request: { url: 'https://example.com/api/v2/list?page=1', method: 'GET' },
    })
    const reloadsBefore = reloadCount

    const res = await app.request('/api/interventions/proposals/external', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceId,
        candidateRecipe: candidate,
        summary: 'migrate to v2 endpoint',
        author: 'auto-healer',
        probePassed: true,
        autoApplyIfReadOnlyProbed: true,
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      proposalId: string
      hotfixId: string
      status: string
      effectClass: string
      autoApplied: boolean
      hotfixDirty: boolean
      rerunRecommended: boolean
      previousVersion: number
      newVersion: number
      baseSha256: string
      patchedSha256: string
    }
    expect(body).toMatchObject({
      ok: true,
      status: 'accepted',
      effectClass: 'read_only',
      autoApplied: true,
      hotfixDirty: true,
      rerunRecommended: true,
      previousVersion: 1,
      newVersion: 2,
      baseSha256: sha256(beforeRaw),
    })

    // Synchronous hot-reload happened immediately (zero restart)
    expect(reloadCount).toBe(reloadsBefore + 1)
    expect((liveRecipes.get(sourceId) as { version: number; request: { url: string } }).version).toBe(2)
    expect((liveRecipes.get(sourceId) as { request: { url: string } }).request.url).toBe('https://example.com/api/v2/list?page=1')

    // Quarantine cleared in RepairLedger
    expect(ledger.get(sourceId)!.status).toBe('ok')
    expect(ledger.shouldRun(sourceId, 2)).toBe(true)

    // Webhook emitted & cryptographically verifiable
    await vi.waitFor(() => expect(deliveredWebhooks).toHaveLength(1))
    const delivery = deliveredWebhooks[0]!
    expect(delivery.parsed.eventType).toBe('recipe.auto_healed')
    const item = (delivery.parsed.items as Array<Record<string, unknown>>)[0]!
    expect(item).toMatchObject({
      sourceId,
      recipeName: 'feed',
      effectClass: 'read_only',
      proposalId: body.proposalId,
      previousVersion: 1,
      newVersion: 2,
      baseSha256: body.baseSha256,
      patchedSha256: body.patchedSha256,
      hotfixDirty: true,
      rerunTriggered: true,
    })
    expect(
      verifyWebhookSignature({
        rawBody: delivery.rawBody,
        secret: sub.signingSecret,
        timestampSec: delivery.headers['X-Stream-Timestamp']!,
        signature: delivery.headers['X-Stream-Signature']!,
        nowSec: Number(delivery.headers['X-Stream-Timestamp']!),
      }),
    ).toBe(true)

    // GET /api/recipes/local surfaces hotfixDirty: true
    const localBody = (await (await app.request('/api/recipes/local')).json()) as {
      packages: Array<{ id: string; hotfixDirty?: boolean }>
    }
    expect(localBody.packages[0]!.hotfixDirty).toBe(true)

    // Hotfix ledger endpoints: list, patch, mark-synced
    const listRes = await app.request('/api/interventions/hotfixes')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { ok: boolean; count: number; hotfixes: Array<{ id: string; status: string }> }
    expect(listBody.count).toBe(1)
    expect(listBody.hotfixes[0]!.id).toBe(body.hotfixId)

    const patchRes = await app.request(`/api/interventions/hotfixes/${body.hotfixId}/patch`)
    expect(patchRes.status).toBe(200)
    const patchBody = (await patchRes.json()) as {
      ok: boolean
      id: string
      unifiedDiff: string
      patchedJson: string
      baseSha256: string
      patchedSha256: string
    }
    expect(patchBody.unifiedDiff).toContain('--- a/acme/feed.recipe.json')
    expect(patchBody.unifiedDiff).toContain('+++ b/acme/feed.recipe.json')
    expect(patchBody.unifiedDiff).toContain('-    "url": "https://example.com/api/v1/list?page=1"')
    expect(patchBody.unifiedDiff).toContain('+    "url": "https://example.com/api/v2/list?page=1"')
    expect(JSON.parse(patchBody.patchedJson).version).toBe(2)

    // CLI export-hotfix pulls patch + recipe JSON into outDir and marks synced
    const outDir = join(root, 'exported-patches')
    const cliStdout: string[] = []
    const cliStderr: string[] = []
    const parsedCli = parseCliArgs([
      'export-hotfix',
      '--base-url', 'http://127.0.0.1:8900',
      '--out-dir', outDir,
      '--mark-synced',
      '--json',
    ])
    expect(parsedCli.error).toBeUndefined()
    expect(parsedCli.command?.kind).toBe('export-hotfix')

    const exitCode = await runExportHotfixCommand(parsedCli.command as Extract<typeof parsedCli.command, { kind: 'export-hotfix' }>, {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url))
        return app.request(`${u.pathname}${u.search}`, init)
      }) as typeof globalThis.fetch,
      io: {
        stdout: (line) => cliStdout.push(line),
        stderr: (line) => cliStderr.push(line),
      },
    })
    expect(exitCode).toBe(0)
    expect(cliStderr).toEqual([])
    expect(existsSync(join(outDir, `${body.hotfixId}.patch`))).toBe(true)
    expect(existsSync(join(outDir, `${body.hotfixId}.recipe.json`))).toBe(true)
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true)
    expect(readFileSync(join(outDir, `${body.hotfixId}.patch`), 'utf8')).toContain('api/v2/list')

    // After mark-synced, active dirty list is empty and ?all=1 still shows history
    const afterDirty = (await (await app.request('/api/interventions/hotfixes')).json()) as { count: number }
    expect(afterDirty.count).toBe(0)
    const afterAll = (await (await app.request('/api/interventions/hotfixes?all=1')).json()) as {
      count: number
      hotfixes: Array<{ status: string; syncedAt: string | null }>
    }
    expect(afterAll.count).toBe(1)
    expect(afterAll.hotfixes[0]!.status).toBe('synced')
    expect(afterAll.hotfixes[0]!.syncedAt).toBeTruthy()
  })

  it('POST /api/recipes/reload picks up live disk edits without restart and reconciles hotfixDirty when replaced cleanly', async () => {
    // 1. Create a dirty hotfix via external auto-apply
    const v2 = makeHttpRecipe({ version: 2, request: { url: 'https://example.com/api/v2/list?page=1', method: 'GET' } })
    const applyRes = await app.request('/api/interventions/proposals/external', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceId,
        candidateRecipe: v2,
        probePassed: true,
        autoApplyIfReadOnlyProbed: true,
      }),
    })
    expect(applyRes.status).toBe(200)

    // Reload while disk still matches hotfix -> hotfixDirty stays true
    const r1 = (await (await app.request('/api/recipes/reload', { method: 'POST' })).json()) as {
      ok: boolean
      reloadedAt: string
      packageCount: number
      packages: Array<{ pkgName: string; layer: string; recipeNames: string[]; hotfixDirty: boolean }>
    }
    expect(r1.ok).toBe(true)
    expect(r1.packageCount).toBe(1)
    expect(r1.packages[0]).toMatchObject({
      pkgName,
      layer: 'user',
      recipeNames: ['feed'],
      hotfixDirty: true,
    })

    // 2. Simulate normal Git deploy writing v3 to disk directly -> POST /api/recipes/reload picks up v3 & reconciles hotfixDirty to false!
    writePkgRecipe(makeHttpRecipe({ version: 3, request: { url: 'https://example.com/api/v3/list?page=1', method: 'GET' } }))
    const r2 = (await (await app.request('/api/recipes/reload', { method: 'POST' })).json()) as {
      ok: boolean
      reconciledHotfixes: number
      packages: Array<{ pkgName: string; hotfixDirty: boolean }>
    }
    expect(r2.ok).toBe(true)
    expect(r2.reconciledHotfixes).toBe(1)
    expect(r2.packages[0]!.hotfixDirty).toBe(false)
    expect((liveRecipes.get(sourceId) as { version: number; request: { url: string } }).version).toBe(3)
    expect((liveRecipes.get(sourceId) as { request: { url: string } }).request.url).toBe('https://example.com/api/v3/list?page=1')
  })

  it('POST /api/interventions/proposals/:pid/accept triggers synchronous hot-reload and records hotfixDirty', async () => {
    // Submit write_external proposal -> forced pending
    writePkgRecipe(makeHttpRecipe({ effectClass: 'write_external' }))
    const v2 = makeHttpRecipe({
      version: 2,
      effectClass: 'write_external',
      request: { url: 'https://example.com/api/v2/submit', method: 'POST' },
    })
    const extRes = await app.request('/api/interventions/proposals/external', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId, candidateRecipe: v2, probePassed: true, autoApplyIfReadOnlyProbed: true }),
    })
    expect(extRes.status).toBe(201)
    const { proposalId } = (await extRes.json()) as { proposalId: string }

    // Human explicitly approves via accept -> atomic write + hot-reload + hotfixDirty ledger
    const reloadsBefore = reloadCount
    const accRes = await app.request(`/api/interventions/proposals/${proposalId}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(accRes.status).toBe(200)
    const accBody = (await accRes.json()) as { applied: boolean; hotfixId: string; hotfixDirty: boolean; reloaded: boolean }
    expect(accBody).toMatchObject({ applied: true, hotfixDirty: true, reloaded: true })
    expect(reloadCount).toBe(reloadsBefore + 1)
    expect((liveRecipes.get(sourceId) as { version: number }).version).toBe(2)
    expect(store.getHotfix(accBody.hotfixId)!.status).toBe('dirty')
  })

  it('surfaces hotfixDirty on GET /api/packages when hotfixDirtyPackages dep is wired', async () => {
    const fixture = createHttpApiFixture()
    try {
      const httpApp = fixture.build(undefined, {
        packageInventory: () => [
          { id: 'acme', name: 'Acme', pkgName: '@streamapp/acme', layer: 'user', slots: { recipes: 1 }, hosted: false },
          { id: 'clean', name: 'Clean', pkgName: '@streamapp/clean', layer: 'builtin', slots: { recipes: 1 }, hosted: false },
        ],
        hotfixDirtyPackages: () => new Set(['@streamapp/acme']),
      })
      const body = (await (await httpApp.request('/api/packages')).json()) as {
        packages: Array<{ id: string; hotfixDirty?: boolean }>
      }
      expect(body.packages.find((p) => p.id === 'acme')!.hotfixDirty).toBe(true)
      expect(body.packages.find((p) => p.id === 'clean')!.hotfixDirty).toBe(false)
    } finally {
      fixture.close()
    }
  })

  it('attaches structured drift triage and sideEffectDelivered receipt to action recipe failures', async () => {
    const recipe: DesktopRecipe = {
      version: 1,
      kind: 'desktop',
      sourceId: 'send-msg',
      effectClass: 'write_external',
      app: { process: 'Chat.exe' },
      steps: [],
      allowEmpty: true,
      meta: { description: 'send message', action: true, effects: ['write'], params_schema: {} },
    }
    const res = await runActionRecipe(
      {
        findRecipe: () => recipe,
        desktopDriver: () => ({} as DesktopDriver),
        runDesktop: async () => ({ outcome: 'drift', driftReason: 'verification_failed: message bubble not observed', items: [] }),
      },
      { sourceId: 'send-msg', params: {}, confirmed: true },
    )
    expect(res).toMatchObject({
      status: 'blocked',
      effectClass: 'write_external',
      triage: 'flow_or_contract_drift',
      sideEffectDelivered: 'maybe',
      autoRepairAllowed: true,
      autoRerunAllowed: false,
    })
  })

  it('createUnifiedDiff produces valid standard unified diff hunks', () => {
    const diff = createUnifiedDiff('pkg/demo.recipe.json', '{\n  "version": 1\n}\n', '{\n  "version": 2\n}\n')
    expect(diff).toContain('--- a/pkg/demo.recipe.json')
    expect(diff).toContain('+++ b/pkg/demo.recipe.json')
    expect(diff).toContain('@@ -1,3 +1,3 @@')
    expect(diff).toContain('-  "version": 1')
    expect(diff).toContain('+  "version": 2')
    expect(createUnifiedDiff('pkg/same.json', 'a\n', 'a\n')).toBe('')
  })
})
