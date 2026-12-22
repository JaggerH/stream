import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BeliefGraphStore,
  TIER_DEFAULTS,
  classifyLifecycle,
  computeActivation,
  type Belief,
} from './index.ts'

function makeStore(): { db: Database.Database; store: BeliefGraphStore } {
  const db = new Database(':memory:')
  return { db, store: new BeliefGraphStore(db) }
}

describe('belief-formula', () => {
  it('exposes the three forgetting tiers aligned with StreamLine / brain-wiki', () => {
    expect(TIER_DEFAULTS.ephemeral.halfLifeDays).toBe(3)
    expect(TIER_DEFAULTS.tactical.halfLifeDays).toBe(60)
    expect(TIER_DEFAULTS.structural.halfLifeDays).toBe(365)
  })

  it('decays exponentially with half-life and applies a bounded reuse boost', () => {
    const atBirth = computeActivation({
      baseWeight: 1,
      confidence: 0.8,
      reuseCount: 0,
      halfLifeDays: 10,
      ageDays: 0,
    })
    expect(atBirth).toBeCloseTo(0.8, 10)

    const oneHalfLife = computeActivation({
      baseWeight: 1,
      confidence: 0.8,
      reuseCount: 0,
      halfLifeDays: 10,
      ageDays: 10,
    })
    expect(oneHalfLife).toBeCloseTo(0.4, 10)

    const reused = computeActivation({
      baseWeight: 1,
      confidence: 0.8,
      reuseCount: 4,
      halfLifeDays: 10,
      ageDays: 10,
    })
    expect(reused).toBeGreaterThan(oneHalfLife)
    expect(reused).toBeCloseTo(0.4 * 1.2, 10)

    const heavilyReused = computeActivation({
      baseWeight: 1,
      confidence: 1,
      reuseCount: 1000,
      halfLifeDays: 10,
      ageDays: 0,
    })
    expect(heavilyReused).toBeCloseTo(1.5, 10)
  })

  it('classifies thresholds: stale at 0.25 / 2x, archived at 0.10 / 3.5x', () => {
    expect(
      classifyLifecycle({ activation: 0.5, ageDays: 0, halfLifeDays: 10 }),
    ).toBe('active')
    expect(
      classifyLifecycle({ activation: 0.249, ageDays: 0, halfLifeDays: 10 }),
    ).toBe('stale')
    expect(
      classifyLifecycle({ activation: 0.099, ageDays: 0, halfLifeDays: 10 }),
    ).toBe('archived')
    expect(
      classifyLifecycle({ activation: 0.9, ageDays: 20, halfLifeDays: 10 }),
    ).toBe('stale')
    expect(
      classifyLifecycle({ activation: 0.9, ageDays: 35, halfLifeDays: 10 }),
    ).toBe('archived')
  })

  it('never overrides superseded or retracted terminal states', () => {
    expect(
      classifyLifecycle({
        activation: 1,
        ageDays: 0,
        halfLifeDays: 60,
        currentLifecycle: 'superseded',
      }),
    ).toBe('superseded')
    expect(
      classifyLifecycle({
        activation: 1,
        ageDays: 0,
        halfLifeDays: 60,
        currentLifecycle: 'retracted',
      }),
    ).toBe('retracted')
  })
})

describe('BeliefGraphStore', () => {
  let db: Database.Database
  let store: BeliefGraphStore

  beforeEach(() => {
    ;({ db, store } = makeStore())
  })

  afterEach(() => {
    db.close()
  })

  it('inserts beliefs with tier defaults and fetches them by id', () => {
    const inserted = store.insert({
      entityId: 'org:openai',
      entityName: 'OpenAI',
      claimText: 'Released GPT-5',
      tier: 'ephemeral',
      validFrom: '2026-01-01T00:00:00.000Z',
      recordedAt: '2026-01-01T01:00:00.000Z',
      sourceSignalIds: ['sig-1', 'sig-1', 'sig-2'],
      campTag: 'bigtech_labs',
      metadata: { confidenceSource: 'wire' },
    })
    expect(inserted.id).toBeTruthy()
    expect(inserted.namespace).toBe('default')
    expect(inserted.relation).toBe('claim')
    expect(inserted.halfLifeDays).toBe(3)
    expect(inserted.baseWeight).toBe(1)
    expect(inserted.confidence).toBeCloseTo(0.7)
    expect(inserted.reuseCount).toBe(0)
    expect(inserted.lifecycle).toBe('active')
    expect(inserted.validTo).toBeNull()
    expect(inserted.supersededBy).toBeNull()
    expect(inserted.sourceSignalIds).toEqual(['sig-1', 'sig-2'])
    expect(inserted.campTag).toBe('bigtech_labs')
    expect(inserted.metadata).toEqual({ confidenceSource: 'wire' })

    const fetched = store.get(inserted.id)
    expect(fetched).toEqual(inserted)
    expect(store.get('does-not-exist')).toBeNull()
  })

  it('applies the structural half-life default', () => {
    const structural = store.insert({
      entityId: 'market:ai',
      entityName: 'AI capex',
      claimText: 'Hyperscalers keep expanding datacenter capex',
      tier: 'structural',
    })
    expect(structural.halfLifeDays).toBe(365)
  })

  it('supersedes atomically and preserves history for bi-temporal time travel', () => {
    const oldBelief = store.insert({
      id: 'belief-old',
      namespace: 'tenant-a',
      entityId: 'org:acme',
      entityName: 'Acme Corp',
      relation: 'ceo',
      claimText: 'Acme CEO is Alice',
      tier: 'structural',
      recordedAt: '2026-01-01T00:00:00.000Z',
      validFrom: '2026-01-01T00:00:00.000Z',
    })

    const validAt = '2026-03-01T00:00:00.000Z'
    const result = store.applySupersede({
      oldId: oldBelief.id,
      validAt,
      next: {
        id: 'belief-new',
        claimText: 'Acme CEO is Bob',
        recordedAt: '2026-03-02T00:00:00.000Z',
        sourceSignalIds: ['sig-new'],
      },
    })

    // Old row is invalidated, not deleted.
    const oldAfter = store.get(oldBelief.id)
    expect(oldAfter).not.toBeNull()
    expect(oldAfter?.lifecycle).toBe('superseded')
    expect(oldAfter?.validTo).toBe(validAt)
    expect(oldAfter?.supersededBy).toBe('belief-new')
    expect(oldAfter?.claimText).toBe('Acme CEO is Alice')

    const nextAfter = store.get('belief-new')
    expect(nextAfter).not.toBeNull()
    expect(nextAfter?.lifecycle).toBe('active')
    expect(nextAfter?.validFrom).toBe(validAt)
    expect(nextAfter?.namespace).toBe('tenant-a')
    expect(nextAfter?.entityId).toBe('org:acme')
    expect(nextAfter?.entityName).toBe('Acme Corp')
    expect(nextAfter?.relation).toBe('ceo')
    expect(nextAfter?.tier).toBe('structural')
    expect(nextAfter?.halfLifeDays).toBe(365)
    expect(result.old.supersededBy).toBe('belief-new')
    expect(result.previous.lifecycle).toBe('superseded')
    expect(result.next.claimText).toBe('Acme CEO is Bob')

    // Default query hides superseded rows.
    expect(store.queryGraph({ namespace: 'tenant-a' }).map((b) => b.id)).toEqual(['belief-new'])
    expect(
      store.queryGraph({ namespace: 'tenant-a', includeSuperseded: true })
        .map((b) => b.id)
        .sort(),
    ).toEqual(['belief-new', 'belief-old'])

    // Valid-time travel: what was true on Feb 1? Alice. What about Apr 1? Bob.
    expect(store.queryGraph({ asOfValidAt: '2026-02-01T00:00:00.000Z' }).map((b) => b.id)).toEqual([
      'belief-old',
    ])
    expect(store.queryGraph({ asOfValidAt: '2026-04-01T00:00:00.000Z' }).map((b) => b.id)).toEqual([
      'belief-new',
    ])

    // Recorded-time travel: on Feb 1 we only knew the old claim.
    expect(
      store.queryGraph({ asOfRecordedAt: '2026-02-01T00:00:00.000Z' }).map((b) => b.id),
    ).toEqual(['belief-old'])
    // After the supersede was recorded, the current view only surfaces the replacement.
    expect(
      store.queryGraph({ asOfRecordedAt: '2026-03-05T00:00:00.000Z' }).map((b) => b.id),
    ).toEqual(['belief-new'])
    expect(
      store
        .queryGraph({
          asOfValidAt: '2026-02-01T00:00:00.000Z',
          asOfRecordedAt: '2026-02-01T00:00:00.000Z',
        })
        .map((b) => b.id),
    ).toEqual(['belief-old'])
  })

  it('rolls back the supersede transaction if inserting the replacement fails', () => {
    const oldBelief = store.insert({
      id: 'dup-old',
      entityId: 'e',
      entityName: 'Entity',
      claimText: 'old claim',
    })
    expect(() =>
      store.applySupersede({
        oldId: oldBelief.id,
        validAt: '2026-02-01T00:00:00.000Z',
        next: { id: 'dup-old', claimText: 'new claim' },
      }),
    ).toThrow()
    const after = store.get(oldBelief.id)
    expect(after?.lifecycle).toBe('active')
    expect(after?.validTo).toBeNull()
    expect(after?.supersededBy).toBeNull()
    expect(after?.claimText).toBe('old claim')
  })

  it('runs 3-tier decay accurately across 0d → 730d', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    const at = (days: number) => new Date(base + days * 86_400_000).toISOString()

    const ephemeral = store.insert({
      id: 'ephemeral',
      entityId: 'e1',
      entityName: 'E1',
      claimText: 'flash news',
      tier: 'ephemeral',
      recordedAt: at(0),
      validFrom: at(0),
      lastVerifiedAt: at(0),
    })
    const tactical = store.insert({
      id: 'tactical',
      entityId: 'e2',
      entityName: 'E2',
      claimText: 'quarterly trend',
      tier: 'tactical',
      recordedAt: at(0),
      validFrom: at(0),
      lastVerifiedAt: at(0),
    })
    const structural = store.insert({
      id: 'structural',
      entityId: 'e3',
      entityName: 'E3',
      claimText: 'long-term structure',
      tier: 'structural',
      recordedAt: at(0),
      validFrom: at(0),
      lastVerifiedAt: at(0),
    })

    expect(store.runDecay(at(0))).toMatchObject({
      evaluated: 3,
      active: 3,
      stale: 0,
      archived: 0,
      transitioned: 0,
    })

    // Day 4: ephemeral still active (activation ≈ 0.277); others active.
    let result = store.runDecay(at(4))
    expect(result.transitioned).toBe(0)
    expect(store.get(ephemeral.id)?.lifecycle).toBe('active')

    // Day 5: ephemeral activation drops below 0.25 → stale.
    result = store.runDecay(at(5))
    expect(result.toStale).toBe(1)
    expect(store.get(ephemeral.id)?.lifecycle).toBe('stale')
    expect(store.get(tactical.id)?.lifecycle).toBe('active')
    expect(store.get(structural.id)?.lifecycle).toBe('active')

    // Day 11: ephemeral archived (age >= 3 * 3.5 = 10.5 and activation < 0.10).
    result = store.runDecay(at(11))
    expect(result.toArchived).toBe(1)
    expect(store.get(ephemeral.id)?.lifecycle).toBe('archived')

    // Day 130: tactical stale (age >= 2 * 60 = 120).
    result = store.runDecay(at(130))
    expect(result.toStale).toBe(1)
    expect(store.get(tactical.id)?.lifecycle).toBe('stale')
    expect(store.get(structural.id)?.lifecycle).toBe('active')

    // Day 220: tactical archived (age >= 3.5 * 60 = 210).
    result = store.runDecay(at(220))
    expect(result.toArchived).toBe(1)
    expect(store.get(tactical.id)?.lifecycle).toBe('archived')

    // Day 365: structural still active.
    result = store.runDecay(at(365))
    expect(result.transitioned).toBe(0)
    expect(store.get(structural.id)?.lifecycle).toBe('active')

    // Day 700: structural activation ~0.185 (stale), though age < 2x (730).
    result = store.runDecay(at(700))
    expect(result.toStale).toBe(1)
    expect(store.get(structural.id)?.lifecycle).toBe('stale')

    // Day 1300: structural archived (age >= 3.5 * 365 = 1277.5).
    result = store.runDecay(at(1300))
    expect(result.toArchived).toBe(1)
    expect(store.get(structural.id)?.lifecycle).toBe('archived')
    // The now-archived row is no longer scanned on subsequent runs.
    expect(store.runDecay(at(1400)).evaluated).toBe(0)
  })

  it('reinforces a stale belief: reactivates, bumps reuse/confidence, dedupes signals', () => {
    const belief = store.insert({
      entityId: 'org:x',
      entityName: 'Org X',
      claimText: 'Ships product Y',
      tier: 'ephemeral',
      recordedAt: '2026-01-01T00:00:00.000Z',
      validFrom: '2026-01-01T00:00:00.000Z',
      lastVerifiedAt: '2026-01-01T00:00:00.000Z',
      sourceSignalIds: ['sig-a'],
      confidence: 0.7,
    })
    store.runDecay('2026-01-07T00:00:00.000Z')
    expect(store.get(belief.id)?.lifecycle).toBe('stale')

    const reinforced = store.reinforce(belief.id, {
      verifiedAt: '2026-01-08T00:00:00.000Z',
      signalId: 'sig-b',
      boostConfidence: 0.1,
    })
    expect(reinforced).not.toBeNull()
    expect(reinforced?.lifecycle).toBe('active')
    expect(reinforced?.reuseCount).toBe(1)
    expect(reinforced?.lastVerifiedAt).toBe('2026-01-08T00:00:00.000Z')
    expect(reinforced?.confidence).toBeCloseTo(0.8, 10)
    expect(reinforced?.sourceSignalIds).toEqual(['sig-a', 'sig-b'])

    const again = store.reinforce(belief.id, {
      verifiedAt: '2026-01-09T00:00:00.000Z',
      signalId: 'sig-b',
      boostConfidence: true,
    })
    expect(again?.reuseCount).toBe(2)
    expect(again?.sourceSignalIds).toEqual(['sig-a', 'sig-b'])
    expect(again?.confidence).toBeCloseTo(0.85, 10)
    expect(again?.lifecycle).toBe('active')
    expect(store.reinforce('missing')).toBeNull()
  })

  it('queries by namespace, entity, camp tag, activation and limit', () => {
    store.insert({
      id: 'b1',
      namespace: 'ns-a',
      entityId: 'org:acme',
      entityName: 'Acme Corporation',
      claimText: 'raises Series C',
      tier: 'tactical',
      campTag: 'primary_vc',
      confidence: 0.9,
      validFrom: '2026-01-01T00:00:00.000Z',
      lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    })
    store.insert({
      id: 'b2',
      namespace: 'ns-a',
      entityId: 'org:beta',
      entityName: 'Beta Labs',
      claimText: 'launches model',
      tier: 'ephemeral',
      campTag: 'bigtech_labs',
      confidence: 0.2,
      validFrom: '2026-01-01T00:00:00.000Z',
      lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    })
    store.insert({
      id: 'b3',
      namespace: 'ns-b',
      entityId: 'org:acme',
      entityName: 'Acme Corporation',
      claimText: 'other tenant',
      tier: 'tactical',
      validFrom: '2026-01-01T00:00:00.000Z',
      lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    })

    expect(store.queryGraph({ namespace: 'ns-a' }).map((b) => b.id).sort()).toEqual(['b1', 'b2'])
    expect(store.queryGraph({ entityId: 'org:acme' }).map((b) => b.id).sort()).toEqual(['b1', 'b3'])
    expect(store.queryGraph({ entityQuery: 'acme' }).map((b) => b.id).sort()).toEqual(['b1', 'b3'])
    expect(store.queryGraph({ campTag: 'primary_vc' }).map((b) => b.id)).toEqual(['b1'])
    expect(store.queryGraph({ namespace: 'ns-a', limit: 1 })).toHaveLength(1)
    const minActivation = store.queryGraph({
      namespace: 'ns-a',
      minActivation: 0.5,
      nowIso: '2026-01-01T00:00:00.000Z',
    })
    expect(minActivation.map((b) => b.id)).toEqual(['b1'])
  })

  it('renders clean Markdown bullets with zero internal ID leakage', () => {
    const beliefs: Belief[] = [
      store.insert({
        id: '550e8400-e29b-41d4-a716-446655440000',
        entityId: 'hidden-entity-42',
        entityName: 'Acme Corp',
        relation: 'ceo',
        claimText: 'CEO is Bob',
        confidence: 0.92,
        validFrom: '2026-03-01T00:00:00.000Z',
        supersededBy: '99999999-9999-4999-8999-999999999999',
        sourceSignalIds: ['abcdef12-3456-4789-8abc-def012345678'],
        campTag: 'neutral',
      }),
    ]
    const rendered = store.renderForInjection(beliefs)
    expect(rendered).toContain('- **Acme Corp** — ceo: CEO is Bob')
    expect(rendered).toContain('confidence 0.92')
    expect(rendered).toContain('valid from 2026-03-01')
    expect(rendered).not.toContain('550e8400-e29b-41d4-a716-446655440000')
    expect(rendered).not.toContain('hidden-entity-42')
    expect(rendered).not.toContain('99999999-9999-4999-8999-999999999999')
    expect(rendered).not.toContain('abcdef12-3456-4789-8abc-def012345678')
    expect(rendered).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    expect(store.renderForInjection([])).toBe('')
  })
})
