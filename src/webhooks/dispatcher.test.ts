import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WebhookDispatcher,
  type WebhookFetch,
  type WebhookFetchResponse,
} from './dispatcher.ts'
import { WEBHOOK_ENVELOPE_SCHEMA, verifyWebhookSignature } from './envelope.ts'
import { WebhookSubscriptionStore } from './subscription-store.ts'

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const NOW_ISO = new Date(NOW).toISOString()
const NOW_SEC = Math.floor(NOW / 1000)
const WEBHOOK_URL = 'https://hooks.example.com/stream'

type FetchCall = { url: string; init: RequestInit }

function headersOf(init: RequestInit): Record<string, string> {
  const headers = init.headers
  if (!headers) return {}
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return headers as Record<string, string>
}

describe('WebhookDispatcher', () => {
  let db: Database.Database
  let store: WebhookSubscriptionStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new WebhookSubscriptionStore(db, { now: () => NOW })
  })

  afterEach(() => {
    db.close()
  })

  function mockFetch(handler: (url: string, init: RequestInit, callIndex: number) => Promise<WebhookFetchResponse>) {
    const calls: FetchCall[] = []
    const fn = vi.fn(async (url: string, init: RequestInit) => {
      const callIndex = calls.length
      calls.push({ url, init })
      return handler(url, init, callIndex)
    })
    return { fn: fn as unknown as WebhookFetch, calls }
  }

  it('delivers a signed stream.webhook.delivery.v1 envelope with the required headers', async () => {
    const { fn, calls } = mockFetch(async () => new Response('ok', { status: 200 }))
    const subscription = store.createSubscription({
      name: 'StreamLine',
      webhookUrl: WEBHOOK_URL,
      filter: { eventTypes: ['records.changed'], schemaId: 'vulbox_project' },
    })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const items = [{ project_id: 'p1', name: 'Alpha' }, { project_id: 'p2', name: 'Beta' }]
    const result = await dispatcher.dispatchEvent({
      eventType: 'records.changed',
      schemaId: 'vulbox_project',
      sourceId: 'vulbox',
      namespace: 'default',
      campTag: 'camp-alpha',
      items,
    })

    expect(result.eventType).toBe('records.changed')
    expect(result.matched).toBe(1)
    expect(result.deliveries).toHaveLength(1)
    const record = result.deliveries[0]!
    expect(record.subscriptionId).toBe(subscription.id)
    expect(record.status).toBe('delivered')
    expect(record.attempts).toBe(1)
    expect(record.httpStatus).toBe(200)
    expect(record.lastError).toBeNull()
    expect(record.deliveryId).toMatch(/^dlv_/)
    expect(record.createdAt).toBe(NOW_ISO)
    expect(record.deliveredAt).toBe(NOW_ISO)

    expect(fn).toHaveBeenCalledTimes(1)
    const { url, init } = calls[0]!
    expect(url).toBe(WEBHOOK_URL)
    expect(init.method).toBe('POST')
    expect(typeof init.body).toBe('string')
    expect(init.body).toBe(record.payloadJson)

    const payload = JSON.parse(init.body as string)
    expect(payload).toEqual({
      schema: WEBHOOK_ENVELOPE_SCHEMA,
      deliveryId: record.deliveryId,
      subscriptionId: subscription.id,
      deliveredAt: NOW_ISO,
      eventType: 'records.changed',
      items,
      meta: {
        schemaId: 'vulbox_project',
        sourceId: 'vulbox',
        namespace: 'default',
        totalItems: 2,
      },
    })
    expect(payload).toEqual(record.payload)

    const headers = headersOf(init)
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['X-Stream-Delivery-Id']).toBe(record.deliveryId)
    expect(headers['X-Stream-Event']).toBe('records.changed')
    expect(headers['X-Stream-Timestamp']).toBe(String(NOW_SEC))
    expect(headers['X-Stream-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/)

    expect(
      verifyWebhookSignature({
        rawBody: init.body as string,
        secret: subscription.signingSecret,
        timestampSec: headers['X-Stream-Timestamp']!,
        signature: headers['X-Stream-Signature']!,
        nowSec: NOW_SEC,
      }),
    ).toBe(true)
    expect(
      verifyWebhookSignature({
        rawBody: init.body as string,
        secret: '{{NAMED_SECRET_9p6guxnh}}',
        timestampSec: headers['X-Stream-Timestamp']!,
        signature: headers['X-Stream-Signature']!,
        nowSec: NOW_SEC,
      }),
    ).toBe(false)

    const logged = dispatcher.listDeliveries(subscription.id)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatchObject({
      deliveryId: record.deliveryId,
      subscriptionId: subscription.id,
      eventType: 'records.changed',
      status: 'delivered',
      attempts: 1,
      httpStatus: 200,
      lastError: null,
      payloadJson: init.body,
      createdAt: NOW_ISO,
      deliveredAt: NOW_ISO,
    })
    expect(logged[0]!.payload).toEqual(payload)
  })

  it('retries a 503 transient failure and succeeds on attempt 2', async () => {
    const { fn, calls } = mockFetch(async (_url, _init, index) => {
      if (index === 0) return new Response('upstream unavailable', { status: 503 })
      return new Response('ok', { status: 200 })
    })
    const subscription = store.createSubscription({ name: 'retry', webhookUrl: WEBHOOK_URL })
    const sleeps: number[] = []
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({
      eventType: 'signals.batch',
      items: [{ id: 'signal-1' }],
    })

    expect(fn).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(2)
    expect(sleeps).toEqual([10])

    const record = result.deliveries[0]!
    expect(record.status).toBe('delivered')
    expect(record.attempts).toBe(2)
    expect(record.httpStatus).toBe(200)
    expect(record.lastError).toBeNull()
    expect(record.deliveredAt).toBe(NOW_ISO)

    // Same delivery id and body across retries; each attempt carries a valid signature.
    const headers1 = headersOf(calls[0]!.init)
    const headers2 = headersOf(calls[1]!.init)
    expect(headers1['X-Stream-Delivery-Id']).toBe(headers2['X-Stream-Delivery-Id'])
    expect(calls[0]!.init.body).toBe(calls[1]!.init.body)
    expect(
      verifyWebhookSignature({
        rawBody: calls[1]!.init.body as string,
        secret: subscription.signingSecret,
        timestampSec: headers2['X-Stream-Timestamp']!,
        signature: headers2['X-Stream-Signature']!,
        nowSec: NOW_SEC,
      }),
    ).toBe(true)

    expect(dispatcher.listDeliveries(subscription.id)[0]).toMatchObject({
      status: 'delivered',
      attempts: 2,
      httpStatus: 200,
      lastError: null,
    })
  })

  it('retries 429 and uses exponential backoff', async () => {
    const { fn } = mockFetch(async (_url, _init, index) => {
      if (index < 2) return new Response('rate limited', { status: 429 })
      return new Response('ok', { status: 200 })
    })
    store.createSubscription({ name: 'rate-limited', webhookUrl: WEBHOOK_URL })
    const sleeps: number[] = []
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 25,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({ eventType: 'beliefs.updated', items: [] })
    expect(fn).toHaveBeenCalledTimes(3)
    expect(sleeps).toEqual([25, 50])
    expect(result.deliveries[0]).toMatchObject({ status: 'delivered', attempts: 3, httpStatus: 200 })
  })

  it('does not retry a permanent 400 failure', async () => {
    const { fn } = mockFetch(async () => new Response('bad request payload', { status: 400 }))
    const subscription = store.createSubscription({ name: 'bad-req', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({
      eventType: 'records.changed',
      items: [{ id: 1 }],
    })

    expect(fn).toHaveBeenCalledTimes(1)
    const record = result.deliveries[0]!
    expect(record.status).toBe('failed')
    expect(record.attempts).toBe(1)
    expect(record.httpStatus).toBe(400)
    expect(record.lastError).toContain('HTTP 400')
    expect(record.lastError).toContain('bad request payload')
    expect(record.deliveredAt).toBeNull()

    expect(dispatcher.listDeliveries(subscription.id)[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      httpStatus: 400,
      deliveredAt: null,
    })
  })

  it('does not retry other non-429 4xx statuses', async () => {
    const { fn } = mockFetch(async () => new Response('gone', { status: 410 }))
    store.createSubscription({ name: 'gone', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 0,
      now: () => NOW,
    })
    const result = await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [] })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(result.deliveries[0]).toMatchObject({ status: 'failed', attempts: 1, httpStatus: 410 })
  })

  it('retries network errors up to maxAttempts and records the final failure', async () => {
    const { fn } = mockFetch(async () => {
      throw new Error('connect ECONNREFUSED')
    })
    const subscription = store.createSubscription({ name: 'offline', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [] })

    expect(fn).toHaveBeenCalledTimes(3)
    const record = result.deliveries[0]!
    expect(record.status).toBe('failed')
    expect(record.attempts).toBe(3)
    expect(record.httpStatus).toBeNull()
    expect(record.lastError).toBe('connect ECONNREFUSED')
    expect(record.deliveredAt).toBeNull()

    expect(dispatcher.listDeliveries(subscription.id)[0]).toMatchObject({
      status: 'failed',
      attempts: 3,
      httpStatus: null,
      lastError: 'connect ECONNREFUSED',
    })
  })

  it('recovers from a network error on a later attempt', async () => {
    const { fn } = mockFetch(async (_url, _init, index) => {
      if (index === 0) throw new Error('socket hang up')
      return new Response('ok', { status: 202 })
    })
    store.createSubscription({ name: 'flaky', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 0,
      now: () => NOW,
    })
    const result = await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [] })
    expect(fn).toHaveBeenCalledTimes(2)
    expect(result.deliveries[0]).toMatchObject({
      status: 'delivered',
      attempts: 2,
      httpStatus: 202,
      lastError: null,
    })
  })

  it('skips unmatched filters and disabled subscriptions without touching fetch', async () => {
    const { fn } = mockFetch(async () => new Response('ok', { status: 200 }))
    const otherSchema = store.createSubscription({
      name: 'other-schema',
      webhookUrl: WEBHOOK_URL,
      filter: { schemaId: 'product_snapshot' },
    })
    const disabled = store.createSubscription({
      name: 'disabled',
      webhookUrl: WEBHOOK_URL,
      enabled: false,
    })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({
      eventType: 'records.changed',
      schemaId: 'vulbox_project',
      items: [{ id: 1 }],
    })

    expect(result.matched).toBe(0)
    expect(result.deliveries).toEqual([])
    expect(fn).not.toHaveBeenCalled()
    expect(dispatcher.listDeliveries()).toEqual([])
    expect(dispatcher.listDeliveries(otherSchema.id)).toEqual([])
    expect(dispatcher.listDeliveries(disabled.id)).toEqual([])
  })

  it('filters candidates on every dimension before dispatch', async () => {
    const { fn } = mockFetch(async () => new Response('ok', { status: 200 }))
    store.createSubscription({
      name: 'strict',
      webhookUrl: WEBHOOK_URL,
      filter: {
        schemaId: 'vulbox_project',
        sourceIds: ['vulbox', 'bugcrowd'],
        namespace: 'default',
        campTags: ['camp-alpha'],
        eventTypes: ['blindspot.detected'],
        minBridgingMultiplier: 0.5,
        blindspotOnly: true,
      },
    })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      baseBackoffMs: 0,
      now: () => NOW,
    })
    const base = {
      eventType: 'blindspot.detected' as const,
      schemaId: 'vulbox_project',
      sourceId: 'vulbox',
      namespace: 'default',
      campTag: 'camp-alpha',
      bridgingMultiplier: 0.5,
      isBlindspot: true,
      items: [{ id: 'blindspot-1' }],
    }

    const mismatch = await dispatcher.dispatchEvent({ ...base, bridgingMultiplier: 0.49 })
    expect(mismatch.matched).toBe(0)
    const notBlindspot = await dispatcher.dispatchEvent({ ...base, isBlindspot: false })
    expect(notBlindspot.matched).toBe(0)
    const wrongType = await dispatcher.dispatchEvent({
      ...base,
      eventType: 'records.changed',
    })
    expect(wrongType.matched).toBe(0)
    expect(fn).not.toHaveBeenCalled()

    const matched = await dispatcher.dispatchEvent(base)
    expect(matched.matched).toBe(1)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(matched.deliveries[0]!.status).toBe('delivered')
  })

  it('delivers to multiple matched subscriptions with distinct delivery ids and records each', async () => {
    const { fn } = mockFetch(async (url) => {
      if (url === 'https://hooks2.example.com/stream') {
        return new Response('unauthorized', { status: 401 })
      }
      return new Response('ok', { status: 200 })
    })
    const first = store.createSubscription({ name: 'first', webhookUrl: WEBHOOK_URL })
    const second = store.createSubscription({
      name: 'second',
      webhookUrl: 'https://hooks2.example.com/stream',
    })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      maxAttempts: 3,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({
      eventType: 'beliefs.updated',
      items: [{ claim: 'changed' }],
    })

    expect(result.matched).toBe(2)
    expect(result.deliveries).toHaveLength(2)
    const firstDelivery = result.deliveries.find((d) => d.subscriptionId === first.id)!
    const secondDelivery = result.deliveries.find((d) => d.subscriptionId === second.id)!
    expect(firstDelivery.deliveryId).not.toBe(secondDelivery.deliveryId)
    expect(firstDelivery.status).toBe('delivered')
    expect(secondDelivery.status).toBe('failed')
    expect(secondDelivery.httpStatus).toBe(401)
    expect(secondDelivery.attempts).toBe(1)
    expect(fn).toHaveBeenCalledTimes(2)

    expect(firstDelivery.payload.subscriptionId).toBe(first.id)
    expect(secondDelivery.payload.subscriptionId).toBe(second.id)

    expect(dispatcher.listDeliveries()).toHaveLength(2)
    expect(dispatcher.listDeliveries(first.id)).toHaveLength(1)
    expect(dispatcher.listDeliveries(second.id)).toHaveLength(1)
    expect(dispatcher.listDeliveries({ status: 'delivered' })).toHaveLength(1)
    expect(dispatcher.listDeliveries({ status: 'failed' })).toHaveLength(1)
    expect(dispatcher.listDeliveries(first.id, { status: 'failed' })).toEqual([])
    expect(dispatcher.listDeliveries(undefined, { limit: 1 })).toHaveLength(1)
  })

  it('enforces timeoutMs and records a timeout error', async () => {
    const fetchFn = vi.fn((_url: string, init: RequestInit) => {
      return new Promise<WebhookFetchResponse>((_resolve, reject) => {
        const signal = init.signal
        if (!signal) {
          reject(new Error('missing abort signal'))
          return
        }
        signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })),
          { once: true },
        )
      })
    }) as unknown as WebhookFetch

    store.createSubscription({ name: 'slow', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fetchFn,
      maxAttempts: 1,
      timeoutMs: 20,
      baseBackoffMs: 0,
      now: () => NOW,
    })

    const result = await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [] })
    expect(result.deliveries[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      httpStatus: null,
    })
    expect(result.deliveries[0]!.lastError).toContain('timed out after 20ms')
  })

  it('supports minimal fetch response shapes without text()', async () => {
    const fn = vi.fn(async () => ({ status: 204 })) as unknown as WebhookFetch
    store.createSubscription({ name: 'minimal', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      baseBackoffMs: 0,
      now: () => NOW,
    })
    const result = await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [] })
    expect(result.deliveries[0]).toMatchObject({ status: 'delivered', httpStatus: 204 })
  })

  it('rejects invalid dispatch and listing input', async () => {
    const { fn } = mockFetch(async () => new Response('ok', { status: 200 }))
    const dispatcher = new WebhookDispatcher(store, { fetch: fn, baseBackoffMs: 0 })
    await expect(
      dispatcher.dispatchEvent({
        eventType: 'bogus.event' as unknown as 'records.changed',
        items: [],
      }),
    ).rejects.toThrow(/Unsupported webhook eventType/)
    await expect(
      dispatcher.dispatchEvent({
        eventType: 'records.changed',
        items: 'not-an-array' as unknown as Array<Record<string, unknown>>,
      }),
    ).rejects.toThrow(/items must be an array/)
    expect(() => dispatcher.listDeliveries({ status: 'bogus' as unknown as 'failed' })).toThrow(/delivery status/)
    expect(() => dispatcher.listDeliveries(undefined, { limit: 0 })).toThrow(/limit/)
    expect(() => new WebhookDispatcher(store, { maxAttempts: 0 })).toThrow(/maxAttempts/)
    expect(() => new WebhookDispatcher(store, { timeoutMs: -1 })).toThrow(/timeoutMs/)
  })

  it('lists delivery logs newest first and respects the limit', async () => {
    let n = 0
    const { fn } = mockFetch(async () => new Response('ok', { status: 200 }))
    store.createSubscription({ name: 'log', webhookUrl: WEBHOOK_URL })
    const dispatcher = new WebhookDispatcher(store, {
      fetch: fn,
      baseBackoffMs: 0,
      now: () => NOW + n++ * 1000,
      generateDeliveryId: (() => {
        let id = 0
        return () => `dlv_${++id}`
      })(),
    })

    await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [{ n: 1 }] })
    await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [{ n: 2 }] })
    await dispatcher.dispatchEvent({ eventType: 'records.changed', items: [{ n: 3 }] })

    const all = dispatcher.listDeliveries()
    expect(all.map((d) => d.deliveryId)).toEqual(['dlv_3', 'dlv_2', 'dlv_1'])
    expect(all.map((d) => d.payload.items[0])).toEqual([{ n: 3 }, { n: 2 }, { n: 1 }])
    expect(dispatcher.listDeliveries(undefined, { limit: 2 }).map((d) => d.deliveryId)).toEqual([
      'dlv_3',
      'dlv_2',
    ])
  })
})
