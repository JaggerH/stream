import type { RawSignal } from '../raw-signal.ts'
import { isPlainObject, normalizeUrlForIdentity, nonEmptyString, sha256Hex } from '../internal.ts'

/**
 * Pre-cluster `seen_key` ledger helpers.
 *
 * Repeated catalog entries / press items are filtered out before clustering or LLM steps,
 * keyed by canonical URL (tracking params stripped) or a SHA-256 hash of source + identity.
 */

export type SeenKeyInput = Pick<RawSignal, 'sourceId' | 'canonicalUrl' | 'title' | 'rawPayload'> &
  Partial<Pick<RawSignal, 'signalId'>> & {
    url?: string
    externalId?: string
  }

function payloadString(payload: unknown, keys: string[]): string | undefined {
  if (!isPlainObject(payload)) return undefined
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  }
  return undefined
}

function externalIdOf(signal: SeenKeyInput): string | undefined {
  const direct = nonEmptyString(signal.externalId)
  if (direct) return direct
  const raw = payloadString(signal.rawPayload, [
    'externalId',
    'external_id',
    'guid',
    'id',
    'uuid',
    'watch_uuid',
    'recordKey',
  ])
  if (raw) return raw
  return nonEmptyString(signal.signalId)
}

/**
 * Stable seen key for a signal:
 * - normalized canonical URL (tracking params stripped) when one is present;
 * - otherwise SHA-256 hex of `sourceId` and external id / title (NUL-separated).
 */
export function computeSignalSeenKey(signal: SeenKeyInput): string {
  const urlCandidates: unknown[] = [
    signal.canonicalUrl,
    signal.url,
    isPlainObject(signal.rawPayload) ? signal.rawPayload.canonicalUrl : undefined,
    isPlainObject(signal.rawPayload) ? signal.rawPayload.url : undefined,
  ]
  for (const candidate of urlCandidates) {
    if (typeof candidate !== 'string') continue
    const normalized = normalizeUrlForIdentity(candidate)
    if (normalized) return normalized
  }

  const sourceId = typeof signal.sourceId === 'string' ? signal.sourceId : ''
  const identity = externalIdOf(signal) ?? nonEmptyString(signal.title) ?? ''
  return sha256Hex(`${sourceId}\u0000${identity}`)
}

export interface FilterUnseenResult<T extends SeenKeyInput> {
  unseen: T[]
  blockedSeenCount: number
  newSeenKeys: string[]
}

/**
 * Drop signals whose seen key is already in `seenKeys`. Duplicate keys inside the same
 * batch are also collapsed: only the first occurrence is returned.
 */
export function filterUnseenSignals<T extends SeenKeyInput>(
  signals: readonly T[],
  seenKeys: ReadonlySet<string>,
): FilterUnseenResult<T> {
  const working = new Set<string>(seenKeys)
  const unseen: T[] = []
  const newSeenKeys: string[] = []
  let blockedSeenCount = 0

  for (const signal of signals) {
    const key = computeSignalSeenKey(signal)
    if (working.has(key)) {
      blockedSeenCount += 1
      continue
    }
    working.add(key)
    unseen.push(signal)
    newSeenKeys.push(key)
  }

  return { unseen, blockedSeenCount, newSeenKeys }
}
