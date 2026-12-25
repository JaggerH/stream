import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeMiddlewareStore } from '../../knowledge/index.ts'
import { verifyWebhookSignature } from '../../webhooks/index.ts'
import {
  computeMarkdownLineDiff,
  runCatalogDiffMonitor,
  runPageDiffMonitor,
  type SafeFetchResponseFn,
} from './poller.ts'

describe('runCatalogDiffMonitor', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-catalog-poller-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('initializes silent baseline on first run and persists only real add/remove/modify diffs on second run', async () => {
    const baseline = {
      items: [
        { slug: 'alpha', name: 'Alpha Model', price: 10, fetchedAt: '2026-01-01T00:00:00Z' },
        { slug: 'beta', name: 'Beta Model', price: 20, fetchedAt: '2026-01-01T00:00:00Z' },
        { slug: 'gamma', name: 'Gamma Model', price: 30, fetchedAt: '2026-01-01T00:00:00Z' },
      ],
    }
    const updated = {
      items: [
        // alpha unchanged except ignored fetchedAt
        { slug: 'alpha', name: 'Alpha Model', price: 10, fetchedAt: '2026-01-02T00:00:00Z' },
        // beta modified
        { slug: 'beta', name: 'Beta Model', price: 25, fetchedAt: '2026-01-02T00:00:00Z' },
        // gamma removed, delta added
        { slug: 'delta', name: 'Delta Model', price: 40, fetchedAt: '2026-01-02T00:00:00Z' },
      ],
    }

    const seenUserAgents: Array<string | undefined> = []
    let currentPayload: unknown = baseline
    const fetchResponse: SafeFetchResponseFn = async (_url, opts) => {
      seenUserAgents.push(opts?.userAgent)
      return new Response(JSON.stringify(currentPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const config = {
      id: 'model-pricing',
      url: 'https://catalog.example.com/models.json',
      schemaId: 'model_pricing_diff',
      idField: 'slug',
      jsonPath: '$.items',
      ignoreFields: ['fetchedAt'],
      userAgent: 'ExampleIntel/1.0 (ops@example.com)',
      emitWebhook: true,
    }

    // Round 1: baseline initialization (no flood into knowledge.db)
    const r1 = await runCatalogDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-01-01T00:00:00.000Z',
    })
    expect(r1.status).toBe('baseline_initialized')
    expect(r1.totalRecords).toBe(3)
    expect(r1.added).toBe(0)
    expect(r1.removed).toBe(0)
    expect(r1.modified).toBe(0)
    expect(r1.recordsWritten).toBe(0)
    expect(existsSync(r1.snapshotPath)).toBe(true)
    expect(seenUserAgents[0]).toBe('ExampleIntel/1.0 (ops@example.com)')

    // Register a webhook subscriber before round 2
    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db, { allowPrivateHosts: true })
    const sub = knowledge.webhooks.store.createSubscription({
      name: 'pricing-watch',
      webhookUrl: 'https://hooks.example.com/pricing',
      filter: { schemaId: 'model_pricing_diff', eventTypes: ['records.changed'] },
    })
    db.close()

    // Round 1b: unchanged payload produces zero diff
    const rUnchanged = await runCatalogDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-01-01T06:00:00.000Z',
    })
    expect(rUnchanged.status).toBe('unchanged')
    expect(rUnchanged.recordsWritten).toBe(0)

    // Round 2: 1 added, 1 removed, 1 modified -> persisted + webhook delivered
    currentPayload = updated
    const deliveries: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    const webhookFetch = vi.fn(async (url: string, init: RequestInit) => {
      deliveries.push({
        url,
        headers: init.headers as Record<string, string>,
        body: String(init.body ?? ''),
      })
      return { status: 200, ok: true, text: async () => 'ok' }
    })

    const r2 = await runCatalogDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      webhookFetch,
      allowPrivateHosts: true,
      now: () => '2026-01-02T00:00:00.000Z',
    })
    expect(r2.status).toBe('changed')
    expect(r2.totalRecords).toBe(3)
    expect(r2.added).toBe(1)
    expect(r2.removed).toBe(1)
    expect(r2.modified).toBe(1)
    expect(r2.unchanged).toBe(1)
    expect(r2.recordsWritten).toBe(3)
    expect(r2.webhooksDispatched).toBe(1)

    // Verify records landed in knowledge.db
    const verifyDb = new Database(join(dir, 'knowledge.db'))
    const verifyStore = new KnowledgeMiddlewareStore(verifyDb)
    const rows = verifyStore.schemas.queryRecords('model_pricing_diff')
    expect(rows).toHaveLength(3)
    const actions = rows.map((row) => row.data.action).sort()
    expect(actions).toEqual(['added', 'removed', 'updated'])
    verifyDb.close()

    // Verify HMAC webhook signature
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.url).toBe('https://hooks.example.com/pricing')
    expect(
      verifyWebhookSignature({
        rawBody: deliveries[0]!.body,
        secret: sub.signingSecret,
        timestampSec: deliveries[0]!.headers['X-Stream-Timestamp']!,
        signature: deliveries[0]!.headers['X-Stream-Signature']!,
        nowSec: Number(deliveries[0]!.headers['X-Stream-Timestamp']!),
      }),
    ).toBe(true)
  })
})

describe('runPageDiffMonitor', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-page-poller-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('initializes markdown baseline on first run and persists changedetection diff record on update', async () => {
    const htmlV1 = `<!DOCTYPE html><html><head><title>Pricing Changelog</title></head><body>
      <article>
        <h1>API Pricing</h1>
        <p>Standard tier costs $10 per million tokens across all regions with guaranteed uptime and full SLA coverage.</p>
        <p>Batch tier costs $5 per million tokens for asynchronous processing workloads.</p>
      </article>
    </body></html>`
    const htmlV2 = `<!DOCTYPE html><html><head><title>Pricing Changelog</title></head><body>
      <article>
        <h1>API Pricing</h1>
        <p>Standard tier costs $8 per million tokens across all regions with guaranteed uptime and full SLA coverage.</p>
        <p>Batch tier costs $5 per million tokens for asynchronous processing workloads.</p>
        <p>Priority tier is now available at $18 per million tokens.</p>
      </article>
    </body></html>`

    let currentHtml = htmlV1
    const fetchResponse: SafeFetchResponseFn = async () =>
      new Response(currentHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })

    const config = {
      id: 'api-pricing-page',
      url: 'https://docs.example.com/pricing',
      schemaId: 'page_changes',
      title: 'Example API Pricing',
      userAgent: 'ExampleIntel/1.0 (ops@example.com)',
      emitWebhook: false,
    }

    // Round 1: baseline
    const r1 = await runPageDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-02-01T00:00:00.000Z',
    })
    expect(r1.status).toBe('baseline_initialized')
    expect(r1.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(r1.recordsWritten).toBe(0)
    expect(existsSync(r1.snapshotPath)).toBe(true)
    expect(readFileSync(r1.snapshotPath, 'utf8')).toContain('$10 per million tokens')

    // Round 1b: unchanged
    const rSame = await runPageDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-02-01T12:00:00.000Z',
    })
    expect(rSame.status).toBe('unchanged')
    expect(rSame.recordsWritten).toBe(0)

    // Round 2: updated HTML
    currentHtml = htmlV2
    const r2 = await runPageDiffMonitor(config, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-02-02T00:00:00.000Z',
    })
    expect(r2.status).toBe('changed')
    expect(r2.previousHash).toBe(r1.contentHash)
    expect(r2.contentHash).not.toBe(r1.contentHash)
    expect(r2.addedLines).toBeGreaterThan(0)
    expect(r2.removedLines).toBeGreaterThan(0)
    expect(r2.diffSummary).toContain('$8 per million tokens')
    expect(r2.recordsWritten).toBe(1)
    expect(r2.signal?.adapter).toBe('changedetection')

    const verifyDb = new Database(join(dir, 'knowledge.db'))
    const verifyStore = new KnowledgeMiddlewareStore(verifyDb)
    const rows = verifyStore.schemas.queryRecords('page_changes')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.data.title).toBe('Example API Pricing')
    expect(rows[0]!.data.diff).toContain('Priority tier')
    verifyDb.close()
  })

  it('computeMarkdownLineDiff produces exact added/removed line counts', () => {
    const diff = computeMarkdownLineDiff('line-a\nline-b\nline-c', 'line-a\nline-b-new\nline-c\nline-d')
    expect(diff.addedLines).toBe(2)
    expect(diff.removedLines).toBe(1)
    expect(diff.unified).toContain('- line-b')
    expect(diff.unified).toContain('+ line-b-new')
    expect(diff.unified).toContain('+ line-d')
  })
})
