import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createKernel, quiesceKernel } from '../context.ts'
import { verifyWebhookSignature, type WebhookFetch } from '../../webhooks/index.ts'
import { knowledgePlugin } from './knowledge.ts'

describe('knowledgePlugin', () => {
  it('supports an in-memory database and disposes its SQLite handle with the kernel', async () => {
    const kernel = createKernel()
    await kernel.plugin(knowledgePlugin, { dbPath: ':memory:' })
    const store = kernel.knowledge
    const belief = store.beliefs.insert({
      entityId: 'org:example',
      entityName: 'Example',
      claimText: 'In-memory belief',
    })
    expect(store.beliefs.get(belief.id)?.claimText).toBe('In-memory belief')
    await quiesceKernel(kernel)
    // The connection was closed by the registered effect; touching it now throws cleanly.
    expect(() => store.beliefs.get(belief.id)).toThrow(/not open|closed/i)
  })

  it('persists schemas, records, and beliefs across restarts under knowledge.db', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-knowledge-plugin-'))
    const dbPath = join(dir, 'knowledge.db')
    try {
      const first = createKernel()
      await first.plugin(knowledgePlugin, { dbPath })
      first.knowledge.schemas.registerSchema({
        schemaId: 'persisted_schema',
        name: 'Persisted',
        primaryKey: 'id',
        updatePolicy: 'upsert',
        jsonSchema: {
          type: 'object',
          required: ['id', 'value'],
          properties: { id: { type: 'string' }, value: { type: 'number' } },
          additionalProperties: false,
        },
      })
      first.knowledge.schemas.writeRecords('persisted_schema', [{ id: 'r1', value: 42 }])
      first.knowledge.beliefs.insert({
        entityId: 'org:persisted',
        entityName: 'Persisted',
        claimText: 'Survives restart',
      })
      await quiesceKernel(first)

      const second = createKernel()
      await second.plugin(knowledgePlugin, { dbPath })
      expect(second.knowledge.schemas.getSchema('persisted_schema')?.name).toBe('Persisted')
      expect(second.knowledge.schemas.queryRecords('persisted_schema')).toMatchObject([
        { recordKey: 'r1', data: { id: 'r1', value: 42 } },
      ])
      expect(second.knowledge.beliefs.queryGraph({ entityId: 'org:persisted' })).toMatchObject([
        { claimText: 'Survives restart' },
      ])
      await quiesceKernel(second)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('co-locates intelligence and webhook stores with injectable fetch and allowPrivateHosts', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mockFetch: WebhookFetch = async (url, init) => {
      calls.push({ url, init })
      return { status: 200, ok: true, text: async () => 'ok' }
    }
    const kernel = createKernel()
    await kernel.plugin(knowledgePlugin, { dbPath: ':memory:', fetch: mockFetch, allowPrivateHosts: true })
    const store = kernel.knowledge
    expect(store.intelligence).toBeDefined()
    expect(store.webhooks.store).toBeDefined()
    expect(store.webhooks.dispatcher).toBeDefined()

    const feedback = store.intelligence.reputation.recordFeedback({ sourceId: 'src:plugin', action: 'cite' })
    expect(feedback.mean).toBeCloseTo(4 / 6)
    const sub = store.webhooks.store.createSubscription({
      name: 'plugin hook',
      webhookUrl: 'http://127.0.0.1:9999/hook',
    })
    const dispatched = await store.webhooks.dispatcher.dispatchEvent({
      eventType: 'signals.batch',
      items: [{ signalId: 's1' }],
    })
    expect(dispatched.matched).toBe(1)
    expect(dispatched.deliveries[0].status).toBe('delivered')
    expect(calls).toHaveLength(1)
    const headers = calls[0].init.headers as Record<string, string>
    expect(verifyWebhookSignature({
      rawBody: String(calls[0].init.body),
      secret: sub.signingSecret,
      timestampSec: headers['X-Stream-Timestamp'],
      signature: headers['X-Stream-Signature'],
    })).toBe(true)

    await quiesceKernel(kernel)
    expect(() => store.intelligence.reputation.listSourceHealth()).toThrow(/not open|closed/i)
    expect(() => store.webhooks.store.listSubscriptions()).toThrow(/not open|closed/i)
  })

  it('persists intelligence reputation and webhook subscriptions across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-knowledge-m3-'))
    const dbPath = join(dir, 'knowledge.db')
    try {
      const first = createKernel()
      await first.plugin(knowledgePlugin, { dbPath })
      first.knowledge.intelligence.reputation.recordFeedback({ sourceId: 'src:persisted', action: 'save' })
      first.knowledge.webhooks.store.createSubscription({
        name: 'persisted hook',
        webhookUrl: 'https://hooks.example.com/persisted',
      })
      await quiesceKernel(first)

      const second = createKernel()
      await second.plugin(knowledgePlugin, { dbPath })
      expect(second.knowledge.intelligence.reputation.getSourceHealth('src:persisted')).toMatchObject({
        alpha: 3.5,
        beta: 2,
      })
      expect(second.knowledge.webhooks.store.listSubscriptions()).toMatchObject([
        { name: 'persisted hook', webhookUrl: 'https://hooks.example.com/persisted' },
      ])
      await quiesceKernel(second)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
