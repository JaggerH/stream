import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { runMiddlewareCycle } from './cycle.ts'
import type { SafeFetchResponseFn } from './diff/poller.ts'
import {
  enrichCatalogAdditions,
  PRIMARY_EVENT_CARDS_SCHEMA_ID,
  type CatalogAdditionInput,
} from './enrich.ts'

describe('5-field plain-Chinese primary-event enrichment', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-enrich-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('batches LLM calls (max 10 per call) and validates/clamps all 5+ required fields', async () => {
    const additions: CatalogAdditionInput[] = Array.from({ length: 12 }, (_, idx) => ({
      investor: 'Frontier Capital',
      company: `Silicon Co ${idx + 1}`,
      sourceMonitorId: 'monitor-frontier',
      firstSeenAt: '2026-05-05T10:00:00.000Z',
      companyUrl: `https://co${idx + 1}.example.com`,
      evidence: `Series B $120M investment in custom AI chip interconnect ${idx + 1}`,
    }))

    const batchSizes: number[] = []
    const llmFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> }
      const userPayload = JSON.parse(body.messages[1]!.content) as { additions: Array<{ idx: number; company: string }> }
      batchSizes.push(userPayload.additions.length)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: userPayload.additions.map((a) => ({
                    idx: a.idx,
                    company: a.company,
                    roundAndAmount: 'Series B $120M',
                    instrumentType: a.idx === 0 ? 'invalid_enum_should_clamp' : 'equity',
                    plainSummaryZh: `做数据中心光互连芯片，解决多卡集群通信瓶颈（${a.company}）。`,
                    supplyChainLayer: a.idx === 1 ? 'bogus_layer' : 'chip_infra',
                  })),
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const res = await enrichCatalogAdditions(additions, {
      llm: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'test-key',
        model: 'test-model',
        fetchImpl: llmFetch as unknown as typeof fetch,
      },
      now: '2026-05-05T10:00:00.000Z',
    })

    expect(batchSizes).toEqual([10, 2])
    expect(res.llmCalls).toBe(2)
    expect(res.mode).toBe('llm')
    expect(res.cards).toHaveLength(12)
    expect(res.cards[0]!.investor).toBe('Frontier Capital')
    expect(res.cards[0]!.roundAndAmount).toBe('Series B $120M')
    expect(res.cards[0]!.instrumentType).toBe('unknown') // clamped invalid enum
    expect(res.cards[0]!.supplyChainLayer).toBe('chip_infra')
    expect(res.cards[1]!.instrumentType).toBe('equity')
    expect(res.cards[1]!.supplyChainLayer).toBe('other') // clamped invalid enum
    expect(res.cards[0]!.plainSummaryZh).toContain('数据中心光互连芯片')
    expect(res.cards[0]!.companyUrl).toBe('https://co1.example.com')
  })

  it('falls back cleanly to deterministic rule-based extraction when LLM is absent or errors', async () => {
    const additions: CatalogAdditionInput[] = [
      {
        investor: 'Infra Fund',
        company: 'CryoGrid Thermal',
        sourceMonitorId: 'monitor-infra',
        firstSeenAt: '2026-05-05T10:00:00.000Z',
        evidence: 'Direct-to-chip liquid cooling and substation power systems for GPU clusters.',
      },
      {
        investor: 'Infra Fund',
        company: 'Mystery Labs',
        sourceMonitorId: 'monitor-infra',
        firstSeenAt: '2026-05-05T10:00:00.000Z',
        evidence: 'New portfolio entry listed.',
      },
    ]

    const noLlm = await enrichCatalogAdditions(additions)
    expect(noLlm.mode).toBe('deterministic')
    expect(noLlm.llmCalls).toBe(0)
    expect(noLlm.cards[0]!.supplyChainLayer).toBe('power_cooling')
    expect(noLlm.cards[0]!.roundAndAmount).toBe('未披露')
    expect(noLlm.cards[0]!.instrumentType).toBe('unknown')
    expect(noLlm.cards[1]!.supplyChainLayer).toBe('other')
    expect(noLlm.cards[1]!.plainSummaryZh).toContain('Mystery Labs')

    // Failing LLM also falls back cleanly without throwing
    const failingFetch = vi.fn(async () => new Response('boom', { status: 503 }))
    const failed = await enrichCatalogAdditions(additions, {
      llm: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'test-key',
        model: 'test-model',
        fetchImpl: failingFetch as unknown as typeof fetch,
      },
    })
    expect(failed.mode).toBe('deterministic')
    expect(failed.cards).toHaveLength(2)
    expect(failed.warnings.length).toBe(1)
  })

  it('skips enrichment during baseline initialization in runMiddlewareCycle, and enriches genuine additions on subsequent cycles', async () => {
    let companies = [
      { id: 'c1', name: 'Existing Silicon', url: 'https://existing.example.com' },
      { id: 'c2', name: 'Existing Robotics', url: 'https://robotics.example.com' },
    ]
    const fetchResponse: SafeFetchResponseFn = async () =>
      new Response(JSON.stringify(companies), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })

    const llmFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      idx: 0,
                      company: 'Nova Compute Cloud',
                      roundAndAmount: 'Series A $45M',
                      instrumentType: 'compute_lock',
                      plainSummaryZh: '提供按需 GPU 推理集群托管，帮助中小团队降低算力采购门槛。',
                      supplyChainLayer: 'cloud_compute',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const monitorCfg = {
      catalogMonitors: [
        {
          id: 'fund-alpha',
          label: 'Alpha Ventures',
          url: 'https://alpha.example.com/portfolio.json',
          schemaId: 'primary_portfolios',
          idField: 'id',
        },
      ],
    }

    // Cycle 1: baseline init -> 0 LLM enrichment calls, 0 primary_event_cards written
    const r1 = await runMiddlewareCycle({
      dataDir: dir,
      fetchResponse,
      monitorsConfig: monitorCfg,
      llmConfig: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: llmFetch as unknown as typeof fetch,
      },
      now: () => '2026-05-01T00:00:00.000Z',
    })
    expect(r1.catalogMonitors[0]!.status).toBe('baseline_initialized')
    expect(r1.enrichedPrimaryEvents).toBe(0)
    expect(llmFetch).not.toHaveBeenCalled()

    // Cycle 2: 1 real addition -> enriched & written into primary_event_cards
    companies = [
      ...companies,
      { id: 'c3', name: 'Nova Compute Cloud', url: 'https://nova.example.com' },
    ]
    const r2 = await runMiddlewareCycle({
      dataDir: dir,
      fetchResponse,
      monitorsConfig: monitorCfg,
      llmConfig: {
        baseUrl: 'https://llm.example.com/v1',
        apiKey: 'k',
        model: 'm',
        fetchImpl: llmFetch as unknown as typeof fetch,
      },
      now: () => '2026-05-02T00:00:00.000Z',
    })
    expect(r2.catalogMonitors[0]!.status).toBe('changed')
    expect(r2.enrichedPrimaryEvents).toBe(1)
    expect(llmFetch).toHaveBeenCalledTimes(1)

    const db = new Database(join(dir, 'knowledge.db'))
    const store = new KnowledgeMiddlewareStore(db)
    const cards = store.schemas.queryRecords(PRIMARY_EVENT_CARDS_SCHEMA_ID)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.data.investor).toBe('Alpha Ventures')
    expect(cards[0]!.data.company).toBe('Nova Compute Cloud')
    expect(cards[0]!.data.roundAndAmount).toBe('Series A $45M')
    expect(cards[0]!.data.instrumentType).toBe('compute_lock')
    expect(cards[0]!.data.supplyChainLayer).toBe('cloud_compute')
    db.close()
  })
})
