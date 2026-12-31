import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyRecipeFailure } from './triage.ts'
import { resolveRecipeEffectClass } from '../replay/recipe.ts'
import { validateRecipe } from '../replay/recipe-store.ts'
import { InterventionBroker } from './broker.ts'
import { InterventionRunStore } from './run-store.ts'
import { RepairManager } from './repair-manager.ts'
import { ObservationLedger } from '../replay/observation-ledger.ts'
import type { RecipeDriftAlertPayload } from '../webhooks/envelope.ts'

describe('resolveRecipeEffectClass & validateRecipe effectClass', () => {
  it('returns explicit effectClass when set on top-level or meta', () => {
    expect(resolveRecipeEffectClass({ effectClass: 'write_draft', meta: { effects: [] } })).toBe('write_draft')
    expect(resolveRecipeEffectClass({ meta: { effectClass: 'write_external' } })).toBe('write_external')
    expect(resolveRecipeEffectClass({ effectClass: 'read_only', effects: ['write'] })).toBe('read_only')
  })

  it('derives read_only when effects is absent, empty, or only read; defaults write effects to write_external', () => {
    expect(resolveRecipeEffectClass({})).toBe('read_only')
    expect(resolveRecipeEffectClass({ effects: [] })).toBe('read_only')
    expect(resolveRecipeEffectClass({ effects: ['read'] })).toBe('read_only')
    expect(resolveRecipeEffectClass({ meta: { effects: [] } })).toBe('read_only')
    expect(resolveRecipeEffectClass({ meta: { effects: ['write'] } })).toBe('write_external')
    expect(resolveRecipeEffectClass({ meta: { effects: ['send'] } })).toBe('write_external')
    expect(resolveRecipeEffectClass({ effects: ['write'] })).toBe('write_external')
  })

  it('validates optional effectClass in validateRecipe and remains backwards-compatible when omitted', () => {
    const base = {
      version: 1,
      kind: 'http',
      sourceId: 'demo',
      request: { url: 'https://example.com/api', method: 'GET' },
      pagination: { mode: 'increment', param: 'page', start: 1, step: 1, itemsAt: 'items', maxPages: 1 },
      assert: [{ path: 'items', desc: 'items present' }],
      mapping: { guid: 'id', title: 'title' },
    }
    expect(() => validateRecipe('demo', base)).not.toThrow()
    expect(() => validateRecipe('demo', { ...base, effectClass: 'read_only' })).not.toThrow()
    expect(() => validateRecipe('demo', { ...base, effectClass: 'write_draft' })).not.toThrow()
    expect(() => validateRecipe('demo', { ...base, meta: { effectClass: 'write_external' } })).not.toThrow()
    expect(() => validateRecipe('demo', { ...base, effectClass: 'bogus_class' })).toThrow(/effectClass/)
    expect(() => validateRecipe('demo', { ...base, meta: { effectClass: 'invalid' } })).toThrow(/meta\.effectClass/)
  })
})

describe('classifyRecipeFailure pre-repair triage gate', () => {
  it('blocks auto-repair and auto-rerun for auth/challenge blockers', () => {
    for (const errorCode of ['needs_login', 'challenge_detected', 'captcha']) {
      const res = classifyRecipeFailure({ errorCode, effectClass: 'read_only' })
      expect(res.triage).toBe('auth_or_challenge')
      expect(res.autoRepairAllowed).toBe(false)
      expect(res.autoRerunAllowed).toBe(false)
      expect(res.sideEffectDelivered).toBe('no')
    }
    const byMsg = classifyRecipeFailure({ message: 'Cloudflare Turnstile challenge_detected on page', effectClass: 'read_only' })
    expect(byMsg.triage).toBe('auth_or_challenge')
    expect(byMsg.autoRepairAllowed).toBe(false)
    expect(byMsg.autoRerunAllowed).toBe(false)
  })

  it('blocks auto-repair and auto-rerun for environment blockers', () => {
    for (const errorCode of ['background_unavailable', 'window_not_focused', 'target_offline', 'session_conflict']) {
      const res = classifyRecipeFailure({ errorCode, effectClass: 'read_only' })
      expect(res.triage).toBe('environment_blocker')
      expect(res.autoRepairAllowed).toBe(false)
      expect(res.autoRerunAllowed).toBe(false)
    }
  })

  it('blocks auto-repair and auto-rerun for transient network / 429 / 5xx failures', () => {
    expect(classifyRecipeFailure({ httpStatus: 429, effectClass: 'read_only' })).toMatchObject({
      triage: 'transient_network',
      autoRepairAllowed: false,
      autoRerunAllowed: false,
    })
    expect(classifyRecipeFailure({ httpStatus: 503, effectClass: 'read_only' })).toMatchObject({
      triage: 'transient_network',
      autoRepairAllowed: false,
      autoRerunAllowed: false,
    })
    expect(classifyRecipeFailure({ message: 'fetch failed: ECONNRESET', effectClass: 'read_only' })).toMatchObject({
      triage: 'transient_network',
      autoRepairAllowed: false,
      autoRerunAllowed: false,
    })
    expect(classifyRecipeFailure({ message: 'connect ETIMEDOUT 1.2.3.4:443', effectClass: 'read_only' })).toMatchObject({
      triage: 'transient_network',
      autoRepairAllowed: false,
      autoRerunAllowed: false,
    })
  })

  it('allows repair and auto-rerun ONLY for read_only true recipe drift', () => {
    for (const errorCode of ['not_found', 'stale_ref', 'covered']) {
      const res = classifyRecipeFailure({ errorCode, effectClass: 'read_only', failedStep: 'click-next' })
      expect(res).toMatchObject({
        triage: 'locator_drift',
        effectClass: 'read_only',
        autoRepairAllowed: true,
        autoRerunAllowed: true,
        sideEffectDelivered: 'no',
        failedStep: 'click-next',
      })
    }
    for (const errorCode of ['wait_timeout', 'verification_failed', 'download_not_triggered']) {
      const res = classifyRecipeFailure({ errorCode, effectClass: 'read_only' })
      expect(res).toMatchObject({
        triage: 'flow_or_contract_drift',
        autoRepairAllowed: true,
        autoRerunAllowed: true,
        sideEffectDelivered: 'no',
      })
    }
  })

  it('strictly disables autoRerunAllowed and defaults sideEffectDelivered=maybe for write tracks', () => {
    const draft = classifyRecipeFailure({ errorCode: 'stale_ref', effectClass: 'write_draft' })
    expect(draft).toMatchObject({
      triage: 'locator_drift',
      effectClass: 'write_draft',
      autoRepairAllowed: true,
      autoRerunAllowed: false,
      sideEffectDelivered: 'maybe',
    })

    const external = classifyRecipeFailure({ errorCode: 'verification_failed', effectClass: 'write_external' })
    expect(external).toMatchObject({
      triage: 'flow_or_contract_drift',
      effectClass: 'write_external',
      autoRepairAllowed: true,
      autoRerunAllowed: false,
      sideEffectDelivered: 'maybe',
    })

    const provedNo = classifyRecipeFailure({
      errorCode: 'not_found',
      effectClass: 'write_external',
      sideEffectDelivered: 'no',
    })
    expect(provedNo.sideEffectDelivered).toBe('no')
    expect(provedNo.autoRerunAllowed).toBe(false)
  })
})

describe('triage gate enforcement in RepairManager & InterventionBroker', () => {
  it('never spawns a repair session for auth/challenge/environment/network failures and emits recipe.drift_alert', async () => {
    const root = mkdtempSync(join(tmpdir(), 'triage-gate-'))
    const pkg = join(root, 'pkg')
    mkdirSync(pkg)
    writeFileSync(join(pkg, 'demo.recipe.json'), JSON.stringify({
      version: 1,
      kind: 'http',
      sourceId: 'demo',
      request: { url: 'https://example.com/api', method: 'GET' },
      pagination: { mode: 'increment', param: 'page', start: 1, step: 1, itemsAt: 'items', maxPages: 1 },
      assert: [{ path: 'items', desc: 'items' }],
      mapping: { guid: 'id', title: 'title' },
    }))
    const store = new InterventionRunStore(':memory:')
    const observations = new ObservationLedger(join(root, 'obs'))
    const alerts: RecipeDriftAlertPayload[] = []
    const openAgent = vi.fn()
    const manager = new RepairManager({
      store,
      notify: () => {},
      log: () => {},
      agentConfig: () => ({ command: { command: 'fake', args: [] }, limits: { turns: 5, tokens: 1000, wallMs: 5000 } }),
      packageFor: () => ({ dir: pkg, facility: 'pkg' }),
      mcpEndpoint: () => undefined,
      mcpToolNames: () => [],
      failureShotsFor: () => [],
      openAgent,
      workRoot: join(root, 'work'),
    })
    const startSpy = vi.spyOn(manager, 'start')
    const broker = new InterventionBroker({
      store,
      observations,
      llm: () => undefined,
      notify: () => {},
      log: () => {},
      onDriftAlert: (p) => { alerts.push(p) },
      repairs: manager,
    })

    // Direct RepairManager call is also blocked
    expect(manager.start({ sourceId: '@s/pkg/demo', reason: 'needs_login wall', errorCode: 'needs_login' })).toBe('blocked-by-triage')
    expect(manager.start({ sourceId: '@s/pkg/demo', reason: 'HTTP 503 Service Unavailable' })).toBe('blocked-by-triage')
    expect(openAgent).not.toHaveBeenCalled()

    // Broker blocks before calling repairs.start and emits structured drift alert
    startSpy.mockClear()
    await broker.requestRepair({
      sourceId: '@s/pkg/demo',
      reason: 'challenge_detected captcha',
      errorCode: 'challenge_detected',
      effectClass: 'write_external',
      failedStep: 'submit-form',
    })
    expect(startSpy).not.toHaveBeenCalled()
    expect(openAgent).not.toHaveBeenCalled()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      sourceId: '@s/pkg/demo',
      recipeName: 'demo',
      effectClass: 'write_external',
      triage: 'auth_or_challenge',
      failedStep: 'submit-form',
      sideEffectDelivered: 'maybe',
      autoRepairAllowed: false,
      autoRerunAllowed: false,
    })
  })
})
