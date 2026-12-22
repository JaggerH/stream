import { z } from 'zod'
import {
  computeRawSignalId,
  type CredibilityTier,
  type RawSignal,
} from '../raw-signal.ts'
import {
  asCredibilityTier,
  isPlainObject,
  isSafeHttpUrl,
  nonEmptyString,
  normalizeUrlForIdentity,
  sha256Hex,
  shortHash,
} from '../internal.ts'

/**
 * Apache-2.0 clean interoperability with `dgtlmoon/changedetection.io`:
 * - parse its JSON webhook notification into a standard L1 `RawSignal`
 * - build clean `POST /api/v1/watch` payloads for delegating HTML/DOM/price/regex watches
 *
 * Only the public webhook/API JSON contracts are implemented here.
 */

export const CHANGEDETECTION_WATCH_PATH = '/api/v1/watch'
export const CHANGEDETECTION_WATCH_METHOD = 'POST'

/** Zod schema for a changedetection.io webhook notification payload. */
export const changeDetectionWebhookSchema = z.object({
  watch_url: z.string().min(1),
  watch_title: z.string().optional(),
  watch_uuid: z.string().optional(),
  current_snapshot: z.string().optional(),
  diff: z.string().optional(),
  diff_added: z.string().optional(),
  diff_removed: z.string().optional(),
  triggered_text: z.string().optional(),
  ts: z.union([z.number(), z.string()]).optional(),
}).passthrough()

export type ChangeDetectionWebhookPayload = z.infer<typeof changeDetectionWebhookSchema>

export interface ParseChangeDetectionWebhookOptions {
  sourceId?: string
  ingestedAt?: string
  credibilityTier?: CredibilityTier
  campTag?: string
  targetSchema?: string
}

export interface ChangeDetectionTimeBetweenCheck {
  weeks?: number
  days?: number
  hours?: number
  minutes?: number
  seconds?: number
}

export interface ChangeDetectionWatchRequestOptions {
  url: string
  title?: string
  include_filters?: string[] | string
  subtractive_selectors?: string[] | string
  ignore_text?: string[] | string
  time_between_check?: ChangeDetectionTimeBetweenCheck
  notification_urls?: string[] | string
}

export interface ChangeDetectionWatchRequest {
  url: string
  title?: string
  include_filters?: string[]
  subtractive_selectors?: string[]
  ignore_text?: string[]
  time_between_check?: ChangeDetectionTimeBetweenCheck
  notification_urls?: string[]
}

function parseWebhookTimestamp(value: number | string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Invalid changedetection.io webhook timestamp: non-finite number')
    }
    const milliseconds = Math.abs(value) < 1e12 ? value * 1000 : value
    const date = new Date(milliseconds)
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid changedetection.io webhook timestamp: ${String(value)}`)
    }
    return date.toISOString()
  }

  const trimmed = value.trim()
  if (!trimmed) throw new Error('Invalid changedetection.io webhook timestamp: empty string')
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return parseWebhookTimestamp(Number(trimmed))
  }
  const date = new Date(trimmed)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid changedetection.io webhook timestamp: ${value}`)
  }
  return date.toISOString()
}

function firstLine(value: string | undefined, maxLength = 200): string | undefined {
  if (!value) return undefined
  const line = value
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean)
  if (!line) return undefined
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line
}

function parseWebhookInput(payload: unknown): unknown {
  if (typeof payload !== 'string') return payload
  try {
    return JSON.parse(payload)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid changedetection.io webhook JSON: ${msg}`)
  }
}

/**
 * Parse a changedetection.io webhook notification into the standardized L1 `RawSignal`.
 * Throws on malformed JSON, missing `watch_url`, unsafe target URLs, or invalid `ts`.
 */
export function parseChangeDetectionWebhook(
  payload: unknown,
  opts: ParseChangeDetectionWebhookOptions = {},
): RawSignal {
  const raw = parseWebhookInput(payload)
  if (!isPlainObject(raw)) {
    throw new Error('Invalid changedetection.io webhook: payload must be a JSON object')
  }
  const parsed = changeDetectionWebhookSchema.parse(raw) as ChangeDetectionWebhookPayload & Record<string, unknown>

  const watchUrl = parsed.watch_url.trim()
  if (!isSafeHttpUrl(watchUrl)) {
    throw new Error('Invalid changedetection.io webhook: watch_url must be an http(s) URL')
  }
  const canonicalUrl = normalizeUrlForIdentity(watchUrl) ?? watchUrl
  const tsIso = parsed.ts !== undefined ? parseWebhookTimestamp(parsed.ts) : undefined
  const ingestedAt = opts.ingestedAt ?? new Date().toISOString()
  const publishedAt = tsIso ?? ingestedAt

  const watchUuid = nonEmptyString(parsed.watch_uuid)
  const watchTitle = nonEmptyString(parsed.watch_title)
  const triggeredText = nonEmptyString(parsed.triggered_text)
  const currentSnapshot = nonEmptyString(parsed.current_snapshot)
  const diff = nonEmptyString(parsed.diff)
  const diffAdded = nonEmptyString(parsed.diff_added)
  const diffRemoved = nonEmptyString(parsed.diff_removed)

  const bodyText =
    triggeredText ??
    currentSnapshot ??
    diff ??
    diffAdded ??
    diffRemoved ??
    `Change detected on ${canonicalUrl}`

  let host = canonicalUrl
  try {
    host = new URL(canonicalUrl).hostname.replace(/^www\./, '')
  } catch {
    // canonicalUrl already validated as an http(s) URL
  }
  const title =
    watchTitle ??
    firstLine(triggeredText) ??
    firstLine(currentSnapshot) ??
    `Change detected: ${host}`

  const sourceId =
    nonEmptyString(opts.sourceId) ??
    `changedetection:${watchUuid ?? shortHash(canonicalUrl, 12)}`
  const contentFingerprint = sha256Hex(
    [
      parsed.watch_uuid ?? '',
      canonicalUrl,
      parsed.ts === undefined ? '' : String(parsed.ts),
      triggeredText ?? '',
      currentSnapshot ?? '',
      diff ?? '',
      diffAdded ?? '',
      diffRemoved ?? '',
    ].join('\u0000'),
  )
  const signalId = computeRawSignalId(
    sourceId,
    `${watchUuid ?? ''}|${canonicalUrl}|${parsed.ts === undefined ? '' : String(parsed.ts)}|${contentFingerprint}`,
  )

  const tier = asCredibilityTier(opts.credibilityTier)
  const campTag = nonEmptyString(opts.campTag)
  const targetSchema = opts.targetSchema?.trim() || 'graphiti'

  // Preserve every webhook field, including the raw diff lines, in rawPayload.
  const rawPayload: Record<string, unknown> = { ...parsed }

  return {
    signalId,
    sourceId,
    adapter: 'changedetection',
    title,
    bodyText,
    canonicalUrl,
    publishedAt,
    ingestedAt,
    ...(tier !== undefined ? { credibilityTier: tier } : {}),
    ...(campTag ? { campTag } : {}),
    rawPayload,
    targetSchema,
  }
}

function normalizeStringList(
  value: string[] | string | undefined,
  field: string,
): string[] | undefined {
  if (value === undefined) return undefined
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : undefined
  if (!Array.isArray(list)) throw new Error(`${field} must be a string or an array of strings`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (typeof item !== 'string') throw new Error(`${field} entries must be strings`)
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

function normalizeTimeBetweenCheck(
  value: ChangeDetectionTimeBetweenCheck | undefined,
): ChangeDetectionTimeBetweenCheck | undefined {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) {
    throw new Error('time_between_check must be an object')
  }
  const out: ChangeDetectionTimeBetweenCheck = {}
  for (const field of ['weeks', 'days', 'hours', 'minutes', 'seconds'] as const) {
    const raw = (value as Record<string, unknown>)[field]
    if (raw === undefined) continue
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || !Number.isInteger(raw)) {
      throw new Error(`time_between_check.${field} must be a non-negative integer`)
    }
    out[field] = raw
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Build a clean request body for `POST /api/v1/watch` on a changedetection.io instance.
 * Target URL semantics are preserved verbatim (only trimmed); unsafe schemes are rejected.
 */
export function buildChangeDetectionWatchRequest(
  opts: ChangeDetectionWatchRequestOptions,
): ChangeDetectionWatchRequest {
  if (!isPlainObject(opts)) throw new Error('Invalid changedetection.io watch request: options required')
  if (typeof opts.url !== 'string') throw new Error('Invalid changedetection.io watch request: url is required')
  const url = opts.url.trim()
  if (!isSafeHttpUrl(url)) {
    throw new Error('Invalid changedetection.io watch request: url must be an http(s) URL')
  }

  const payload: ChangeDetectionWatchRequest = { url }

  if (opts.title !== undefined) {
    if (typeof opts.title !== 'string') throw new Error('title must be a string')
    const title = opts.title.trim()
    if (title) payload.title = title
  }

  const includeFilters = normalizeStringList(opts.include_filters, 'include_filters')
  if (includeFilters) payload.include_filters = includeFilters

  const subtractiveSelectors = normalizeStringList(opts.subtractive_selectors, 'subtractive_selectors')
  if (subtractiveSelectors) payload.subtractive_selectors = subtractiveSelectors

  const ignoreText = normalizeStringList(opts.ignore_text, 'ignore_text')
  if (ignoreText) payload.ignore_text = ignoreText

  const timeBetween = normalizeTimeBetweenCheck(opts.time_between_check)
  if (timeBetween) payload.time_between_check = timeBetween

  const notificationUrls = normalizeStringList(opts.notification_urls, 'notification_urls')
  if (notificationUrls) payload.notification_urls = notificationUrls

  return payload
}
