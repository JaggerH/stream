import { randomBytes, randomUUID } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import type Database from 'better-sqlite3'
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from './envelope.ts'
import { bootstrapWebhookSchema } from './sqlite-schema.ts'

// ── Filter model ─────────────────────────────────────────────────────────────

export interface WebhookFilter {
  schemaId?: string
  sourceIds?: string[]
  namespace?: string
  campTags?: string[]
  eventTypes?: WebhookEventType[]
  minBridgingMultiplier?: number
  blindspotOnly?: boolean
}

export interface WebhookCandidateEvent {
  eventType: WebhookEventType
  schemaId?: string
  sourceId?: string
  namespace?: string
  campTag?: string
  bridgingMultiplier?: number
  isBlindspot?: boolean
}

// ── Subscription model ───────────────────────────────────────────────────────

export interface WebhookSubscription {
  id: string
  name: string
  webhookUrl: string
  /**
   * Raw secret only on `createSubscription`; masked (`whsec_****abcd`) on list/get/update.
   */
  signingSecret: string
  enabled: boolean
  filter: WebhookFilter
  createdAt: string
  updatedAt: string
}

export type WebhookSubscriptionView = WebhookSubscription

export interface CreateWebhookSubscriptionInput {
  id?: string
  name: string
  webhookUrl: string
  /** Optional caller-provided secret; generated (`whsec_...`) when omitted. */
  signingSecret?: string
  enabled?: boolean
  filter?: WebhookFilter
}

export interface UpdateWebhookSubscriptionInput {
  name?: string
  webhookUrl?: string
  signingSecret?: string
  enabled?: boolean
  filter?: WebhookFilter
}

export interface WebhookSubscriptionStoreOptions {
  /** Permit localhost / RFC1918 / link-local targets (for local Tailscale or tests). */
  allowPrivateHosts?: boolean
  /** Injectable clock for deterministic tests; defaults to `new Date()`. */
  now?: () => Date | string | number
  generateId?: () => string
  generateSecret?: () => string
}

// ── Secret helpers ───────────────────────────────────────────────────────────

export function generateWebhookSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

/** Mask a signing secret for list/get/update responses. */
export function maskWebhookSecret(secret: string): string {
  if (typeof secret !== 'string' || secret.length === 0) return 'whsec_****'
  const prefix = secret.startsWith('whsec_') ? 'whsec_' : ''
  const tail = secret.length >= 8 ? secret.slice(-4) : ''
  return `${prefix}****${tail}`
}

// ── URL validation / SSRF guard ──────────────────────────────────────────────

const PRIVATE_IPV4_BLOCKS = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_IPV4_BLOCKS.addSubnet(network, prefix, 'ipv4')
}

// Kept separate from the IPv4 block list: Node's BlockList matches IPv4 queries against IPv6
// `::ffff:0:0/96` entries, which would flag every public IPv4 address.
const PRIVATE_IPV6_BLOCKS = new BlockList()
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['::ffff:0:0', 96],
] as const) {
  PRIVATE_IPV6_BLOCKS.addSubnet(network, prefix, 'ipv6')
}

const INTERNAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan']

export interface ValidateWebhookUrlOptions {
  allowPrivateHosts?: boolean
}

/** True for loopback, private, link-local, multicast/reserved IPs and internal hostnames. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '')
  if (!host) return true
  if (host.includes('%')) return true
  if (host === 'localhost' || INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  const ipKind = isIP(host)
  if (ipKind === 4) return PRIVATE_IPV4_BLOCKS.check(host, 'ipv4')
  if (ipKind === 6) return PRIVATE_IPV6_BLOCKS.check(host, 'ipv6')
  // Single-label hostnames (e.g. `metadata`, `intranet`) are internal by construction.
  if (!host.includes('.')) return true
  return false
}

/**
 * Validate a subscription webhook URL. Accepts only `http://` / `https://`, rejects embedded
 * credentials and (unless `allowPrivateHosts` is set) private/loopback/internal hosts.
 * Returns the trimmed URL string that should be persisted.
 */
export function validateWebhookUrl(rawUrl: string, opts: ValidateWebhookUrlOptions = {}): string {
  if (typeof rawUrl !== 'string') throw new TypeError('webhookUrl must be a string')
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('webhookUrl is required')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('webhookUrl must be a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('webhookUrl must use http:// or https://')
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('webhookUrl must not contain credentials')
  }
  if (!url.hostname) throw new Error('webhookUrl must include a host')
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname
  if (!opts.allowPrivateHosts && isPrivateHostname(host)) {
    throw new Error('webhookUrl host must be a public address (set allowPrivateHosts to permit local targets)')
  }
  return trimmed
}

// ── Filter normalization / matching ──────────────────────────────────────────

function normalizeStringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError(`filter.${field} must be an array of strings`)
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new TypeError(`filter.${field} must contain only strings`)
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

/** Validate + canonicalize a filter object (drops undefined/unknown fields, trims strings). */
export function normalizeWebhookFilter(input: unknown): WebhookFilter {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('filter must be an object')
  const raw = input as Record<string, unknown>
  const filter: WebhookFilter = {}

  if (raw.schemaId !== undefined) {
    if (typeof raw.schemaId !== 'string') throw new TypeError('filter.schemaId must be a string')
    const trimmed = raw.schemaId.trim()
    if (trimmed) filter.schemaId = trimmed
  }
  if (raw.namespace !== undefined) {
    if (typeof raw.namespace !== 'string') throw new TypeError('filter.namespace must be a string')
    const trimmed = raw.namespace.trim()
    if (trimmed) filter.namespace = trimmed
  }
  const sourceIds = normalizeStringList(raw.sourceIds, 'sourceIds')
  if (sourceIds !== undefined) filter.sourceIds = sourceIds
  const campTags = normalizeStringList(raw.campTags, 'campTags')
  if (campTags !== undefined) filter.campTags = campTags
  if (raw.eventTypes !== undefined) {
    if (!Array.isArray(raw.eventTypes)) throw new TypeError('filter.eventTypes must be an array')
    const types: WebhookEventType[] = []
    for (const value of raw.eventTypes) {
      if (typeof value !== 'string' || !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(value)) {
        throw new TypeError(`filter.eventTypes contains unsupported event type: ${String(value)}`)
      }
      const eventType = value as WebhookEventType
      if (!types.includes(eventType)) types.push(eventType)
    }
    filter.eventTypes = types
  }
  if (raw.minBridgingMultiplier !== undefined) {
    if (typeof raw.minBridgingMultiplier !== 'number' || !Number.isFinite(raw.minBridgingMultiplier)) {
      throw new TypeError('filter.minBridgingMultiplier must be a finite number')
    }
    filter.minBridgingMultiplier = raw.minBridgingMultiplier
  }
  if (raw.blindspotOnly !== undefined) {
    if (typeof raw.blindspotOnly !== 'boolean') throw new TypeError('filter.blindspotOnly must be a boolean')
    filter.blindspotOnly = raw.blindspotOnly
  }
  return filter
}

function extractFilter(subscription: { filter?: WebhookFilter } | WebhookFilter): WebhookFilter {
  if (subscription && typeof subscription === 'object' && 'filter' in subscription) {
    const maybe = (subscription as { filter?: unknown }).filter
    if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) return maybe as WebhookFilter
    return {}
  }
  return (subscription ?? {}) as WebhookFilter
}

/**
 * Pure, deterministic filter match: every configured criterion ANDs together. Empty arrays are
 * treated as "no restriction" (same as omitting the field).
 */
export function matchesWebhookFilter(
  subscription: { filter?: WebhookFilter } | WebhookFilter,
  candidate: WebhookCandidateEvent,
): boolean {
  const filter = extractFilter(subscription)
  if (filter.eventTypes && filter.eventTypes.length > 0 && !filter.eventTypes.includes(candidate.eventType)) {
    return false
  }
  if (filter.schemaId !== undefined && candidate.schemaId !== filter.schemaId) return false
  if (filter.sourceIds && filter.sourceIds.length > 0) {
    if (candidate.sourceId === undefined || !filter.sourceIds.includes(candidate.sourceId)) return false
  }
  if (filter.namespace !== undefined && candidate.namespace !== filter.namespace) return false
  if (filter.campTags && filter.campTags.length > 0) {
    if (candidate.campTag === undefined || !filter.campTags.includes(candidate.campTag)) return false
  }
  if (filter.minBridgingMultiplier !== undefined) {
    if (typeof candidate.bridgingMultiplier !== 'number' || !Number.isFinite(candidate.bridgingMultiplier)) {
      return false
    }
    if (candidate.bridgingMultiplier < filter.minBridgingMultiplier) return false
  }
  if (filter.blindspotOnly === true && candidate.isBlindspot !== true) return false
  return true
}

/** Alias for the common standalone import name. */
export const matchesFilter = matchesWebhookFilter

// ── SQLite store ─────────────────────────────────────────────────────────────

interface SubscriptionRow {
  id: string
  name: string
  webhook_url: string
  signing_secret: string
  enabled: number
  filter_json: string
  created_at: string
  updated_at: string
}

export class WebhookSubscriptionStore {
  private readonly db: Database.Database
  private readonly allowPrivateHosts: boolean
  private readonly now: () => Date | string | number
  private readonly generateId: () => string
  private readonly generateSecret: () => string
  private readonly insertStmt: Database.Statement
  private readonly getStmt: Database.Statement
  private readonly listStmt: Database.Statement
  private readonly listEnabledStmt: Database.Statement
  private readonly updateStmt: Database.Statement
  private readonly deleteStmt: Database.Statement

  constructor(db: Database.Database, opts: WebhookSubscriptionStoreOptions = {}) {
    this.db = db
    this.allowPrivateHosts = opts.allowPrivateHosts === true
    this.now = opts.now ?? (() => new Date())
    this.generateId = opts.generateId ?? (() => `sub_${randomUUID()}`)
    this.generateSecret = opts.generateSecret ?? generateWebhookSigningSecret
    bootstrapWebhookSchema(db)

    this.insertStmt = db.prepare(`
      INSERT INTO webhook_subscriptions
        (id, name, webhook_url, signing_secret, enabled, filter_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.getStmt = db.prepare(`SELECT * FROM webhook_subscriptions WHERE id = ?`)
    this.listStmt = db.prepare(`SELECT * FROM webhook_subscriptions ORDER BY created_at ASC, rowid ASC`)
    this.listEnabledStmt = db.prepare(`
      SELECT * FROM webhook_subscriptions WHERE enabled = 1 ORDER BY created_at ASC, rowid ASC
    `)
    this.updateStmt = db.prepare(`
      UPDATE webhook_subscriptions
         SET name = ?, webhook_url = ?, signing_secret = ?, enabled = ?, filter_json = ?, updated_at = ?
       WHERE id = ?
    `)
    this.deleteStmt = db.prepare(`DELETE FROM webhook_subscriptions WHERE id = ?`)
  }

  private nowIso(): string {
    const value = this.now()
    if (value instanceof Date) return value.toISOString()
    if (typeof value === 'number') return new Date(value).toISOString()
    return value
  }

  private rowToSubscription(row: SubscriptionRow): WebhookSubscription {
    let filter: WebhookFilter = {}
    try {
      filter = normalizeWebhookFilter(JSON.parse(row.filter_json))
    } catch {
      filter = {}
    }
    return {
      id: row.id,
      name: row.name,
      webhookUrl: row.webhook_url,
      signingSecret: row.signing_secret,
      enabled: row.enabled === 1,
      filter,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private toView(subscription: WebhookSubscription): WebhookSubscriptionView {
    return {
      ...subscription,
      signingSecret: maskWebhookSecret(subscription.signingSecret),
    }
  }

  /**
   * Create a subscription. The returned object is the only one that carries the raw signing
   * secret — persist/copy it now; later list/get/update calls return a masked view.
   */
  createSubscription(input: CreateWebhookSubscriptionInput): WebhookSubscription {
    if (!input || typeof input !== 'object') throw new TypeError('subscription input is required')
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
      throw new Error('subscription name is required')
    }
    const name = input.name.trim()
    const webhookUrl = validateWebhookUrl(input.webhookUrl, { allowPrivateHosts: this.allowPrivateHosts })

    let signingSecret: string
    if (input.signingSecret !== undefined) {
      if (typeof input.signingSecret !== 'string' || input.signingSecret.trim().length === 0) {
        throw new Error('signingSecret must be a non-empty string')
      }
      signingSecret = input.signingSecret
    } else {
      signingSecret = this.generateSecret()
    }

    const enabled = input.enabled === undefined ? true : input.enabled
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    const filter = normalizeWebhookFilter(input.filter)

    let id: string
    if (input.id !== undefined) {
      if (typeof input.id !== 'string' || input.id.trim().length === 0) {
        throw new Error('id must be a non-empty string')
      }
      id = input.id.trim()
    } else {
      id = this.generateId()
    }

    const now = this.nowIso()
    this.insertStmt.run(
      id,
      name,
      webhookUrl,
      signingSecret,
      enabled ? 1 : 0,
      JSON.stringify(filter),
      now,
      now,
    )
    return { id, name, webhookUrl, signingSecret, enabled, filter, createdAt: now, updatedAt: now }
  }

  /** Sanitized list (secrets masked). */
  listSubscriptions(): WebhookSubscriptionView[] {
    return this.listRawSubscriptions().map((subscription) => this.toView(subscription))
  }

  /** @internal trusted engine use only — includes raw signing secrets. */
  listRawSubscriptions(opts: { enabledOnly?: boolean } = {}): WebhookSubscription[] {
    const stmt = opts.enabledOnly ? this.listEnabledStmt : this.listStmt
    const rows = stmt.all() as SubscriptionRow[]
    return rows.map((row) => this.rowToSubscription(row))
  }

  /** Sanitized get (secret masked), or `null` when absent. */
  getSubscription(id: string): WebhookSubscriptionView | null {
    const raw = this.getRawSubscription(id)
    return raw ? this.toView(raw) : null
  }

  /** @internal trusted engine use only — includes the raw signing secret. */
  getRawSubscription(id: string): WebhookSubscription | null {
    if (typeof id !== 'string') return null
    const row = this.getStmt.get(id) as SubscriptionRow | undefined
    return row ? this.rowToSubscription(row) : null
  }

  /** Patch a subscription; returns the masked view or `null` when absent. */
  updateSubscription(id: string, patch: UpdateWebhookSubscriptionInput): WebhookSubscriptionView | null {
    const existing = this.getRawSubscription(id)
    if (!existing) return null
    if (!patch || typeof patch !== 'object') throw new TypeError('update patch must be an object')

    let name = existing.name
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || patch.name.trim().length === 0) {
        throw new Error('subscription name must be a non-empty string')
      }
      name = patch.name.trim()
    }

    let webhookUrl = existing.webhookUrl
    if (patch.webhookUrl !== undefined) {
      webhookUrl = validateWebhookUrl(patch.webhookUrl, { allowPrivateHosts: this.allowPrivateHosts })
    }

    let enabled = existing.enabled
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
      enabled = patch.enabled
    }

    let filter = existing.filter
    if (patch.filter !== undefined) filter = normalizeWebhookFilter(patch.filter)

    let signingSecret = existing.signingSecret
    if (patch.signingSecret !== undefined) {
      if (typeof patch.signingSecret !== 'string' || patch.signingSecret.trim().length === 0) {
        throw new Error('signingSecret must be a non-empty string')
      }
      signingSecret = patch.signingSecret
    }

    const updatedAt = this.nowIso()
    this.updateStmt.run(
      name,
      webhookUrl,
      signingSecret,
      enabled ? 1 : 0,
      JSON.stringify(filter),
      updatedAt,
      id,
    )
    return this.toView({
      id,
      name,
      webhookUrl,
      signingSecret,
      enabled,
      filter,
      createdAt: existing.createdAt,
      updatedAt,
    })
  }

  /** Delete a subscription. Returns true when a row was removed. Delivery audit rows are kept. */
  deleteSubscription(id: string): boolean {
    if (typeof id !== 'string') return false
    const result = this.deleteStmt.run(id)
    return result.changes > 0
  }

  matchesFilter(
    subscription: { filter?: WebhookFilter } | WebhookFilter,
    candidate: WebhookCandidateEvent,
  ): boolean {
    return matchesWebhookFilter(subscription, candidate)
  }

  /** @internal shared SQLite handle for the delivery dispatcher. */
  database(): Database.Database {
    return this.db
  }
}
