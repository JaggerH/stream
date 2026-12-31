import { createHmac, timingSafeEqual } from 'node:crypto'

/** Wire contract between `stream` (L1–L5) and one-way consumers (`StreamLine` / bots). */
export const WEBHOOK_ENVELOPE_SCHEMA = 'stream.webhook.delivery.v1' as const

export const WEBHOOK_EVENT_TYPES = [
  'records.changed',
  'beliefs.updated',
  'blindspot.detected',
  'signals.batch',
  'recipe.drift_alert',
  'recipe.auto_healed',
] as const

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]

export interface RecipeDriftAlertPayload {
  sourceId: string
  recipeName?: string
  effectClass: 'read_only' | 'write_draft' | 'write_external'
  triage:
    | 'auth_or_challenge'
    | 'environment_blocker'
    | 'transient_network'
    | 'locator_drift'
    | 'flow_or_contract_drift'
  failedStep?: string
  sideEffectDelivered: 'no' | 'maybe' | 'yes'
  autoRepairAllowed: boolean
  autoRerunAllowed: boolean
  driftContextUrl?: string
  proposalId?: string
  timestamp: string
}

export interface RecipeAutoHealedPayload {
  sourceId: string
  recipeName?: string
  effectClass: 'read_only'
  proposalId: string
  previousVersion: number
  newVersion: number
  baseSha256: string
  patchedSha256: string
  hotfixDirty: true
  rerunTriggered: boolean
  summary?: string
  timestamp: string
}

export interface WebhookDeliveryMeta {
  schemaId?: string
  sourceId?: string
  namespace?: string
  totalItems: number
}

export interface WebhookDeliveryEnvelope {
  schema: typeof WEBHOOK_ENVELOPE_SCHEMA
  /** Idempotency key, unique per (event, subscription) delivery. */
  deliveryId: string
  subscriptionId: string
  /** ISO timestamp when the envelope was created. */
  deliveredAt: string
  eventType: WebhookEventType
  items: Array<Record<string, unknown>>
  meta?: WebhookDeliveryMeta
}

export const WEBHOOK_SIGNATURE_PREFIX = 'sha256='

/** Canonical timestamp string used in the signed payload. Returns null for invalid input. */
function normalizeTimestamp(timestampSec: number | string): string | null {
  if (typeof timestampSec === 'number') {
    if (!Number.isFinite(timestampSec) || !Number.isInteger(timestampSec) || timestampSec < 0) return null
    return String(timestampSec)
  }
  if (typeof timestampSec === 'string') {
    return /^\d+$/.test(timestampSec) ? timestampSec : null
  }
  return null
}

/**
 * Compute the HTTP header signature for a webhook delivery.
 *
 * `sha256=` + hex(HMAC-SHA256(secret, `${timestampSec}.${rawBody}`)). Binding the timestamp into
 * the signed message lets consumers reject replayed deliveries without trusting the body alone.
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number | string,
): string {
  if (typeof rawBody !== 'string') throw new TypeError('rawBody must be a string')
  if (typeof secret !== 'string' || secret.length === 0) throw new TypeError('secret must be a non-empty string')
  const ts = normalizeTimestamp(timestampSec)
  if (ts === null) throw new TypeError('timestampSec must be a non-negative integer (seconds)')
  const digest = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')
  return `${WEBHOOK_SIGNATURE_PREFIX}${digest}`
}

export interface VerifyWebhookSignatureInput {
  rawBody: string
  secret: string
  timestampSec: number | string
  signature: string
  /** Maximum allowed clock skew (past or future) in seconds. Defaults to 300 (5 minutes). */
  maxAgeSec?: number
  /** Current epoch time in seconds; injectable for deterministic tests. */
  nowSec?: number
}

/**
 * Verify an incoming `X-Stream-Signature` + `X-Stream-Timestamp` pair with a constant-time
 * comparison and a replay window. Never throws: any malformed input yields `false`.
 */
export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): boolean {
  const {
    rawBody,
    secret,
    timestampSec,
    signature,
    maxAgeSec = 300,
    nowSec,
  } = input ?? ({} as VerifyWebhookSignatureInput)

  if (typeof rawBody !== 'string') return false
  if (typeof secret !== 'string' || secret.length === 0) return false
  if (typeof signature !== 'string') return false

  const ts = normalizeTimestamp(timestampSec)
  if (ts === null) return false
  const tsNum = Number(ts)
  if (!Number.isFinite(tsNum)) return false

  const now = nowSec ?? Math.floor(Date.now() / 1000)
  if (typeof now !== 'number' || !Number.isFinite(now)) return false
  if (typeof maxAgeSec !== 'number' || !Number.isFinite(maxAgeSec) || maxAgeSec < 0) return false
  if (Math.abs(now - tsNum) > maxAgeSec) return false

  if (!signature.startsWith(WEBHOOK_SIGNATURE_PREFIX)) return false
  const providedHex = signature.slice(WEBHOOK_SIGNATURE_PREFIX.length)
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) return false

  const expectedHex = createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`)
    .digest('hex')
  const expected = Buffer.from(expectedHex, 'hex')
  const provided = Buffer.from(providedHex.toLowerCase(), 'hex')
  if (expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}
