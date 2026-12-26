import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ItemStore } from '../item-store.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { detectCrossDayContradictions } from './contradiction.ts'
import { runMiddlewareCycle } from './cycle.ts'

describe('L3 cross-day contradiction detection & upsertBelief camp_tag backfill', () => {
  let dir: string
  let db: Database.Database
  let store: KnowledgeMiddlewareStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-contradiction-'))
    db = new Database(join(dir, 'knowledge.db'))
    store = new KnowledgeMiddlewareStore(db)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('upsertBelief backfills camp_tag via COALESCE(excluded.camp_tag, knowledge_beliefs.camp_tag) and preserves existing camp_tag on NULL', () => {
    const first = store.beliefs.upsertBelief({
      id: 'b-camp-1',
      entityId: 'entity:acme',
      entityName: 'acme.example.com',
      claimText: 'Acme launches enterprise inference API.',
      campTag: null,
      recordedAt: '2026-05-01T00:00:00.000Z',
    })
    expect(first.campTag).toBeNull()

    // Re-verify with a newly mapped campTag -> NULL becomes 'frontier_labs'
    const backfilled = store.beliefs.upsertBelief({
      id: 'b-camp-1',
      entityId: 'entity:acme',
      entityName: 'acme.example.com',
      claimText: 'Acme launches enterprise inference API.',
      campTag: 'frontier_labs',
      recordedAt: '2026-05-02T00:00:00.000Z',
    })
    expect(backfilled.campTag).toBe('frontier_labs')
    expect(backfilled.reuseCount).toBe(1)

    // Re-verify with NULL campTag -> existing 'frontier_labs' is NOT wiped
    const preserved = store.beliefs.upsertBelief({
      id: 'b-camp-1',
      entityId: 'entity:acme',
      entityName: 'acme.example.com',
      claimText: 'Acme launches enterprise inference API.',
      campTag: null,
      recordedAt: '2026-05-03T00:00:00.000Z',
    })
    expect(preserved.campTag).toBe('frontier_labs')
    expect(preserved.reuseCount).toBe(2)
  })

  it('detects cross-day contradiction via LLM, writes superseded_by + valid_to in SQLite, preserves evidence chain, and leaves unrelated updates untouched', async () => {
    const priorPolicy = store.beliefs.insert({
      id: 'b-prior-policy',
      namespace: 'default',
      entityId: 'entity:cloud-example',
      entityName: 'cloud.example.com',
      claimText: 'Cloud Example confirms free API tier will remain open indefinitely for developers.',
      recordedAt: '2026-05-01T10:00:00.000Z',
      validFrom: '2026-05-01T10:00:00.000Z',
    })
    const priorUnrelated = store.beliefs.insert({
      id: 'b-prior-unrelated',
      namespace: 'default',
      entityId: 'entity:cloud-example',
      entityName: 'cloud.example.com',
      claimText: 'Cloud Example opens a new European regional datacenter in Frankfurt.',
      recordedAt: '2026-05-01T12:00:00.000Z',
      validFrom: '2026-05-01T12:00:00.000Z',
    })
    const newReversal = store.beliefs.insert({
      id: 'b-new-reversal',
      namespace: 'default',
      entityId: 'entity:cloud-example',
      entityName: 'cloud.example.com',
      claimText: 'Cloud Example cancels free API tier and moves all developers to paid plans.',
      recordedAt: '2026-05-03T10:00:00.000Z',
      validFrom: '2026-05-03T10:00:00.000Z',
    })

    const llmFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  contradicts: true,
                  confidence: 0.94,
                  reason: 'Company reversed its commitment to keep the free API tier open.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const result = await detectCrossDayContradictions(store, [newReversal], {
      llm: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: llmFetch as unknown as typeof fetch,
      },
    })

    expect(result.mode).toBe('llm')
    expect(result.contradictions).toHaveLength(1)
    expect(result.contradictions[0]!.priorBeliefId).toBe(priorPolicy.id)
    expect(result.contradictions[0]!.newBeliefId).toBe(newReversal.id)
    expect(result.contradictions[0]!.confidence).toBe(0.94)

    // Verify SQLite state directly
    const updatedPrior = store.beliefs.get(priorPolicy.id)!
    expect(updatedPrior.supersededBy).toBe(newReversal.id)
    expect(updatedPrior.validTo).toBe('2026-05-03T10:00:00.000Z')
    expect(updatedPrior.lifecycle).toBe('superseded')

    // Unrelated belief stays active and untouched
    const untouched = store.beliefs.get(priorUnrelated.id)!
    expect(untouched.supersededBy).toBeNull()
    expect(untouched.lifecycle).toBe('active')

    // Structured evidence chain preserved on new belief metadata
    const updatedNew = store.beliefs.get(newReversal.id)!
    expect((updatedNew.metadata.contradiction as { priorBeliefId: string }).priorBeliefId).toBe(priorPolicy.id)
    expect(Array.isArray(updatedNew.metadata.contradictions)).toBe(true)
  })

  it('heuristic fallback detects pricing changes and stance flips with zero false positives on unrelated updates', async () => {
    const priorPrice = store.beliefs.insert({
      id: 'b-price-1',
      entityId: 'entity:model-co',
      entityName: 'modelco.example.com',
      claimText: 'ModelCo Pro API subscription pricing set at $20 per month.',
      recordedAt: '2026-05-01T00:00:00.000Z',
    })
    const newPrice = store.beliefs.insert({
      id: 'b-price-2',
      entityId: 'entity:model-co',
      entityName: 'modelco.example.com',
      claimText: 'ModelCo Pro API subscription pricing raised to $40 per month.',
      recordedAt: '2026-05-03T00:00:00.000Z',
    })
    const unrelatedNew = store.beliefs.insert({
      id: 'b-unrelated-2',
      entityId: 'entity:model-co',
      entityName: 'modelco.example.com',
      claimText: 'ModelCo hires new Chief Financial Officer in Tokyo office.',
      recordedAt: '2026-05-03T01:00:00.000Z',
    })

    const res = await detectCrossDayContradictions(store, [newPrice, unrelatedNew])
    expect(res.mode).toBe('heuristic')
    expect(res.contradictions).toHaveLength(1)
    expect(res.contradictions[0]!.priorBeliefId).toBe(priorPrice.id)
    expect(res.contradictions[0]!.newBeliefId).toBe(newPrice.id)
    expect(store.beliefs.get(priorPrice.id)!.supersededBy).toBe(newPrice.id)
  })

  it('wires cross-day contradiction detection into runMiddlewareCycle and reports contradictionsDetected', async () => {
    // Seed a prior belief 2 days earlier in knowledge.db
    store.beliefs.insert({
      id: 'b-day1-launch',
      namespace: 'default',
      entityId: 'entity:alpha-example-com',
      entityName: 'alpha.example.com',
      claimText: 'Alpha announces open-source desktop agent launch scheduled for June.',
      recordedAt: '2026-05-01T09:00:00.000Z',
      validFrom: '2026-05-01T09:00:00.000Z',
    })

    // Seed cache.db with a contradicting Day-3 item from the same entity
    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        {
          id: 'item-day3-cancel',
          stream_id: 'stream-alpha',
          source_id: 'alpha-official',
          source_type: 'rsshub-bridge',
          source_route: '/feed',
          title: 'Alpha cancels open-source desktop agent launch and discontinues program',
          url: 'https://alpha.example.com/blog/desktop-agent-canceled',
          body_text: 'Alpha officially cancels its open-source desktop agent launch.',
          fetched_at: '2026-05-03T09:00:00.000Z',
          timestamp: '2026-05-03T08:30:00.000Z',
          raw: {},
        },
      ],
      'post',
    )
    itemStore.close()

    const report = await runMiddlewareCycle({
      dataDir: dir,
      sinceHours: 24,
      now: () => '2026-05-03T10:00:00.000Z',
    })

    expect(report.contradictionsDetected).toBe(1)
    const superseded = store.beliefs.get('b-day1-launch')!
    expect(superseded.supersededBy).toBeTruthy()
    expect(superseded.lifecycle).toBe('superseded')
  })
})
