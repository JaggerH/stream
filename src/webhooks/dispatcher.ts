import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  WEBHOOK_ENVELOPE_SCHEMA,
  WEBHOOK_EVENT_TYPES,
  signWebhookPayload,
  type WebhookDeliveryEnvelope,
  type WebhookEventType,
} from './envelope.ts'
import type {
  WebhookCandidateEvent,
  WebhookSubscription,
  WebhookSubscriptionStore,
} from './subscription-store.ts'

export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'delivered', 'failed', 'retrying'] as const
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number]

export interface WebhookDeliveryRecord {
  deliveryId: string
  subscriptionId: string
  eventType: WebhookEventType
  status: WebhookDeliveryStatus
  attempts: number
  httpStatus: number | null
  lastError: string | null
  payloadJson: string
  payload: WebhookDeliveryEnvelope
  createdAt: string
  deliveredAt: string | null
}

export interface DispatchWebhookEventInput {
  eventType: WebhookEventType
  items: Array<Record<string, unknown>>
  schemaId?: string
  sourceId?: string
  namespace?: string
  campTag?: string
  bridgingMultiplier?: number
  isBlindspot?: boolean
}

export interface DispatchWebhookEventResult {
  eventType: WebhookEventType
  /** Number of enabled subscriptions whose filter matched the event. */
  matched: number
  deliveries: WebhookDeliveryRecord[]
}

export interface ListWebhookDeliveriesOptions {
  status?: WebhookDeliveryStatus
  limit?: number
}

/** Minimal response shape accepted from an injected fetch (real `Response` satisfies it). */
export interface WebhookFetchResponse {
  status: number
  ok?: boolean
  text?: () => Promise<string>
}

export type WebhookFetch = (url: string, init: RequestInit) => Promise<WebhookFetchResponse>

export interface WebhookDispatcherOptions {
  fetch?: WebhookFetch
  maxAttempts?: number
  baseBackoffMs?: number
  timeoutMs?: number
  now?: () => Date | number | string
  sleep?: (ms: number) => Promise<void>
  generateDeliveryId?: () => string
}

interface DeliveryRow {
  delivery_id: string
  subscription_id: string
  event_type: string
  status: string
  attempts: number
  http_status: number | null
  last_error: string | null
  payload_json: string
  created_at: string
  delivered_at: string | null
}

function resolveNowMs(now?: () => Date | number | string): number {
  if (!now) return Date.now()
  const value = now()
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function responseStatus(response: WebhookFetchResponse | null | undefined): number | null {
  if (!response || typeof response !== 'object') return null
  if (typeof response.status === 'number' && Number.isFinite(response.status)) return response.status
  if (typeof response.ok === 'boolean') return response.ok ? 200 : 500
  return null
}

function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return `request timed out after ${timeoutMs}ms${error.message ? `: ${error.message}` : ''}`
    }
    return error.message || error.name
  }
  return String(error)
}

async function readResponseSnippet(response: WebhookFetchResponse): Promise<string> {
  if (!response || typeof response.text !== 'function') return ''
  try {
    const text = await response.text()
    return text.trim().slice(0, 200)
  } catch {
    return ''
  }
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300
}

/** Retry network failures / 5xx / 429; never retry other 4xx (or unexpected 3xx). */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

export class WebhookDispatcher {
  private readonly store: WebhookSubscriptionStore
  private readonly fetchImpl: WebhookFetch
  private readonly maxAttempts: number
  private readonly baseBackoffMs: number
  private readonly timeoutMs: number
  private readonly now?: () => Date | number | string
  private readonly sleep: (ms: number) => Promise<void>
  private readonly generateDeliveryId: () => string
  private readonly insertDeliveryStmt: Database.Statement
  private readonly updateDeliveryStmt: Database.Statement

  constructor(store: WebhookSubscriptionStore, opts: WebhookDispatcherOptions = {}) {
    this.store = store
    const fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as WebhookFetch | undefined)
    if (typeof fetchImpl !== 'function') {
      throw new Error('WebhookDispatcher requires a fetch implementation')
    }
    this.fetchImpl = fetchImpl

    const maxAttempts = opts.maxAttempts ?? 3
    if (!Number.isFinite(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('maxAttempts must be a finite number >= 1')
    }
    this.maxAttempts = Math.floor(maxAttempts)

    const baseBackoffMs = opts.baseBackoffMs ?? 100
    this.baseBackoffMs = Number.isFinite(baseBackoffMs) && baseBackoffMs > 0 ? baseBackoffMs : 0

    const timeoutMs = opts.timeoutMs ?? 10_000
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError('timeoutMs must be a finite number >= 0')
    }
    this.timeoutMs = timeoutMs

    this.now = opts.now
    this.sleep = opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    this.generateDeliveryId = opts.generateDeliveryId ?? (() => `dlv_${randomUUID()}`)

    const db = store.database()
    this.insertDeliveryStmt = db.prepare(`
      INSERT INTO webhook_deliveries
        (delivery_id, subscription_id, event_type, status, attempts, http_status, last_error, payload_json, created_at, delivered_at)
      VALUES (?, ?, ?, 'pending', 0, NULL, NULL, ?, ?, NULL)
    `)
    this.updateDeliveryStmt = db.prepare(`
      UPDATE webhook_deliveries
         SET status = ?, attempts = ?, http_status = ?, last_error = ?, delivered_at = ?
       WHERE delivery_id = ?
    `)
  }

  private nowMs(): number {
    return resolveNowMs(this.now)
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString()
  }

  /**
   * Fan an event out to every enabled subscription whose filter matches. Delivers sequentially,
   * persisting each attempt's state in `webhook_deliveries`, and never throws for target errors.
   */
  async dispatchEvent(input: DispatchWebhookEventInput): Promise<DispatchWebhookEventResult> {
    if (!input || typeof input !== 'object') throw new TypeError('dispatch input is required')
    if (!(WEBHOOK_EVENT_TYPES as readonly string[]).includes(input.eventType)) {
      throw new Error(`Unsupported webhook eventType: ${String(input.eventType)}`)
    }
    if (!Array.isArray(input.items)) throw new TypeError('items must be an array')

    const candidate: WebhookCandidateEvent = {
      eventType: input.eventType,
      schemaId: input.schemaId,
      sourceId: input.sourceId,
      namespace: input.namespace,
      campTag: input.campTag,
      bridgingMultiplier: input.bridgingMultiplier,
      isBlindspot: input.isBlindspot,
    }

    const subscriptions = this.store
      .listRawSubscriptions({ enabledOnly: true })
      .filter((subscription) => this.store.matchesFilter(subscription, candidate))

    const deliveries: WebhookDeliveryRecord[] = []
    for (const subscription of subscriptions) {
      deliveries.push(await this.deliverToSubscription(subscription, input))
    }
    return { eventType: input.eventType, matched: subscriptions.length, deliveries }
  }

  private buildEnvelope(
    subscription: WebhookSubscription,
    input: DispatchWebhookEventInput,
    deliveryId: string,
    deliveredAt: string,
  ): WebhookDeliveryEnvelope {
    const meta: NonNullable<WebhookDeliveryEnvelope['meta']> = {
      totalItems: input.items.length,
    }
    if (input.schemaId !== undefined) meta.schemaId = input.schemaId
    if (input.sourceId !== undefined) meta.sourceId = input.sourceId
    if (input.namespace !== undefined) meta.namespace = input.namespace
    return {
      schema: WEBHOOK_ENVELOPE_SCHEMA,
      deliveryId,
      subscriptionId: subscription.id,
      deliveredAt,
      eventType: input.eventType,
      items: input.items,
      meta,
    }
  }

  private async deliverToSubscription(
    subscription: WebhookSubscription,
    input: DispatchWebhookEventInput,
  ): Promise<WebhookDeliveryRecord> {
    const deliveryId = this.generateDeliveryId()
    const createdAt = this.nowIso()
    const envelope = this.buildEnvelope(subscription, input, deliveryId, createdAt)
    const rawBody = JSON.stringify(envelope)

    this.insertDeliveryStmt.run(
      deliveryId,
      subscription.id,
      input.eventType,
      rawBody,
      createdAt,
    )

    let attempts = 0
    let httpStatus: number | null = null
    let lastError: string | null = null
    let delivered = false

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      attempts = attempt
      const timestampStr = String(Math.floor(this.nowMs() / 1000))
      const signature = signWebhookPayload(rawBody, subscription.signingSecret, timestampStr)
      const init: RequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Stream-Signature': signature,
          'X-Stream-Timestamp': timestampStr,
          'X-Stream-Delivery-Id': deliveryId,
          'X-Stream-Event': input.eventType,
        },
        body: rawBody,
      }
      if (this.timeoutMs > 0) {
        init.signal = AbortSignal.timeout(this.timeoutMs)
      }

      let retryable = false
      try {
        const response = await this.fetchImpl(subscription.webhookUrl, init)
        const status = responseStatus(response)
        if (status === null) {
          httpStatus = null
          lastError = 'Invalid HTTP response from webhook target'
          retryable = true
        } else if (isSuccessStatus(status)) {
          await readResponseSnippet(response)
          httpStatus = status
          lastError = null
          delivered = true
        } else {
          const snippet = await readResponseSnippet(response)
          httpStatus = status
          lastError = `HTTP ${status}${snippet ? `: ${snippet}` : ''}`
          retryable = isRetryableStatus(status)
        }
      } catch (error) {
        httpStatus = null
        lastError = describeFetchError(error, this.timeoutMs)
        retryable = true
      }

      if (delivered) break
      if (!retryable || attempt >= this.maxAttempts) break

      this.updateDeliveryStmt.run('retrying', attempts, httpStatus, lastError, null, deliveryId)
      await this.backoffBeforeRetry(attempt)
    }

    const status: WebhookDeliveryStatus = delivered ? 'delivered' : 'failed'
    const deliveredAt = delivered ? this.nowIso() : null
    this.updateDeliveryStmt.run(
      status,
      attempts,
      httpStatus,
      delivered ? null : lastError,
      deliveredAt,
      deliveryId,
    )

    return {
      deliveryId,
      subscriptionId: subscription.id,
      eventType: input.eventType,
      status,
      attempts,
      httpStatus,
      lastError: delivered ? null : lastError,
      payloadJson: rawBody,
      payload: envelope,
      createdAt,
      deliveredAt,
    }
  }

  private async backoffBeforeRetry(attempt: number): Promise<void> {
    if (this.baseBackoffMs <= 0) return
    const delay = Math.min(this.baseBackoffMs * 2 ** (attempt - 1), 30_000)
    if (delay > 0) await this.sleep(delay)
  }

  /**
   * Inspect the delivery audit log, newest first. Supports either
   * `listDeliveries(subscriptionId?, opts)` or `listDeliveries(opts)`.
   */
  listDeliveries(
    subscriptionId?: string | ListWebhookDeliveriesOptions,
    opts: ListWebhookDeliveriesOptions = {},
  ): WebhookDeliveryRecord[] {
    let subId: string | undefined
    let options: ListWebhookDeliveriesOptions
    if (typeof subscriptionId === 'object' && subscriptionId !== null) {
      options = subscriptionId
      subId = undefined
    } else {
      subId = subscriptionId
      options = opts
    }

    const where: string[] = []
    const params: Array<string | number> = []
    if (subId !== undefined) {
      where.push('subscription_id = ?')
      params.push(subId)
    }
    if (options.status !== undefined) {
      if (!(WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(options.status)) {
        throw new Error(`Unsupported delivery status: ${String(options.status)}`)
      }
      where.push('status = ?')
      params.push(options.status)
    }
    const rawLimit = options.limit ?? 50
    if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
      throw new RangeError('limit must be a positive integer')
    }
    const limit = Math.min(Math.floor(rawLimit), 1000)
    params.push(limit)

    const sql = `
      SELECT delivery_id, subscription_id, event_type, status, attempts, http_status,
             last_error, payload_json, created_at, delivered_at
        FROM webhook_deliveries
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?
    `
    const rows = this.store.database().prepare(sql).all(...params) as DeliveryRow[]
    return rows.map((row) => this.rowToRecord(row))
  }

  private rowToRecord(row: DeliveryRow): WebhookDeliveryRecord {
    let payload: WebhookDeliveryEnvelope
    try {
      payload = JSON.parse(row.payload_json) as WebhookDeliveryEnvelope
    } catch {
      payload = {
        schema: WEBHOOK_ENVELOPE_SCHEMA,
        deliveryId: row.delivery_id,
        subscriptionId: row.subscription_id,
        deliveredAt: row.created_at,
        eventType: row.event_type as WebhookEventType,
        items: [],
        meta: { totalItems: 0 },
      }
    }
    return {
      deliveryId: row.delivery_id,
      subscriptionId: row.subscription_id,
      eventType: row.event_type as WebhookEventType,
      status: row.status as WebhookDeliveryStatus,
      attempts: row.attempts,
      httpStatus: row.http_status,
      lastError: row.last_error,
      payloadJson: row.payload_json,
      payload,
      createdAt: row.created_at,
      deliveredAt: row.delivered_at,
    }
  }
}
