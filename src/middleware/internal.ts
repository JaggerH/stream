import { createHash } from 'node:crypto'

/** Plain non-array object check. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

/** Full lowercase SHA-256 hex digest. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Truncated SHA-256 hex prefix (16 chars by default), matching repo id conventions. */
export function shortHash(value: string, length = 16): string {
  return sha256Hex(value).slice(0, length)
}

/** Lowercase ASCII slug; always returns a non-empty, stable identifier component. */
export function slugify(value: string, fallback = 'source'): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || fallback
}

function isValidHostname(hostname: string): boolean {
  if (!hostname) return false
  if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return false
  return /^[a-z0-9.\-:\[\]]+$/i.test(hostname)
}

/** True when `value` parses as an http(s) URL with a valid hostname and no embedded credentials. */
export function isSafeHttpUrl(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (!isValidHostname(url.hostname)) return false
  if (url.username || url.password) return false
  return true
}

/** Stronger check for simple http(s) authority URLs; rejects embedded credentials. */
export function parseSafeHttpUrl(value: string): URL | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (!isValidHostname(url.hostname)) return undefined
  if (url.username || url.password) return undefined
  return url
}

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'igshid',
  'yclid',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'vero_id',
  'ref',
  'ref_src',
  'ref_url',
  'source',
  'spm',
  'scm',
  'share',
  'share_token',
  'si',
  'trk',
  'trkcampaign',
  'ncid',
  'cmpid',
  'wt.mc_id',
])

function isTrackingParam(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower.startsWith('utm_') ||
    lower.startsWith('pk_') ||
    lower.startsWith('mtm_') ||
    lower.startsWith('mc_') ||
    TRACKING_PARAMS.has(lower)
  )
}

/**
 * Canonical URL used for identity/dedupe: http(s) only, lowercase host, no fragment,
 * tracking params stripped, remaining query sorted, trailing slash removed on non-root paths.
 */
export function normalizeUrlForIdentity(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const url = parseSafeHttpUrl(raw)
  if (!url) return undefined

  url.hash = ''
  const kept: Array<[string, string]> = []
  for (const [key, value] of url.searchParams) {
    if (isTrackingParam(key)) continue
    kept.push([key, value])
  }
  kept.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1
    return 0
  })

  const params = new URLSearchParams()
  for (const [key, value] of kept) params.append(key, value)
  const query = params.toString()

  let pathname = url.pathname || ''
  if (pathname === '/') pathname = ''
  else if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '')

  return `${url.protocol}//${url.host}${pathname}${query ? `?${query}` : ''}`
}

/** Non-empty trimmed string or undefined. */
export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** Valid credibility tier (1-4) or undefined. */
export function asCredibilityTier(value: unknown): 1 | 2 | 3 | 4 | undefined {
  return value === 1 || value === 2 || value === 3 || value === 4 ? value : undefined
}
