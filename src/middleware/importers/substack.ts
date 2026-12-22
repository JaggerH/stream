import {
  importResultSchema,
  type CredibilityTier,
  type ImportResult,
} from '../raw-signal.ts'
import { isSafeHttpUrl, slugify } from '../internal.ts'

/**
 * Substack / publication RSS normalizer.
 *
 * Accepts a full URL (custom domain or `*.substack.com`), a bare domain such as
 * `interconnects.ai`, or a bare publication slug such as `interconnects`, and produces the
 * canonical `<origin>/feed` RSS URL. Unsafe schemes (`javascript:`, `file:`, `data:`, ...)
 * are rejected.
 */

export interface ImportSubstackFeedOptions {
  name?: string
  tags?: string[]
  credibilityTier?: CredibilityTier
  campTag?: string
  pollIntervalMinutes?: number
}

interface NormalizedPublication {
  slug: string
  host: string
  origin: string
  feedUrl: string
  name: string
}

/** Known custom-domain publications keyed by their conventional slug. */
const KNOWN_PUBLICATIONS: Record<string, { slug: string; origin: string; name: string }> = {
  oneusefulthing: { slug: 'oneusefulthing', origin: 'https://www.oneusefulthing.org', name: 'One Useful Thing' },
  interconnects: { slug: 'interconnects', origin: 'https://www.interconnects.ai', name: 'Interconnects' },
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function publicationSlugFromHost(host: string): string {
  const lower = host.toLowerCase().replace(/^www\./, '')
  if (lower.endsWith('.substack.com')) {
    const labels = lower.split('.')
    return labels[0] || lower
  }
  const first = lower.split('.')[0]
  return first || lower
}

function normalizeOrigin(url: URL): string {
  return `${url.protocol}//${url.host}`
}

function parseHttpUrl(input: string, value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Invalid Substack feed URL: ${input}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsafe Substack feed URL scheme: ${url.protocol}`)
  }
  if (!url.hostname) throw new Error(`Invalid Substack feed URL: ${input}`)
  if (url.username || url.password) throw new Error(`Unsafe Substack feed URL credentials: ${input}`)
  return url
}

function fromUrl(input: string, value: string): NormalizedPublication {
  const url = parseHttpUrl(input, value)
  url.hash = ''
  url.search = ''
  const origin = normalizeOrigin(url)
  const feedUrl = `${origin}/feed`
  const lowerHost = url.hostname.toLowerCase().replace(/^www\./, '')
  const slug = publicationSlugFromHost(lowerHost)
  const known = KNOWN_PUBLICATIONS[slug]
  const name = known?.name ?? titleCaseSlug(slug)
  return { slug, host: url.hostname.toLowerCase(), origin, feedUrl, name }
}

function fromBareInput(input: string): NormalizedPublication {
  const value = input.trim()
  if (!value) throw new Error('Substack feed input is empty')

  // Reject explicit URI schemes and protocol-relative URLs before anything else.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    const protocol = value.slice(0, value.indexOf(':') + 1).toLowerCase()
    if (protocol === 'http:' || protocol === 'https:') {
      return fromUrl(input, value)
    }
    throw new Error(`Unsafe Substack feed URL scheme: ${protocol}`)
  }
  if (value.startsWith('//')) {
    throw new Error('Unsafe Substack feed URL: protocol-relative URLs are not allowed')
  }
  if (/[\s\\]/.test(value) || value.startsWith('.') || value.startsWith('/')) {
    throw new Error(`Invalid Substack feed input: ${input}`)
  }

  const hostLike = value.includes('.')
  if (hostLike) {
    return fromUrl(input, `https://${value}`)
  }

  const slug = value.toLowerCase()
  if (!SLUG_RE.test(slug)) throw new Error(`Invalid Substack publication slug: ${input}`)
  const known = KNOWN_PUBLICATIONS[slug]
  if (known) {
    return {
      slug: known.slug,
      host: new URL(known.origin).hostname,
      origin: known.origin,
      feedUrl: `${known.origin}/feed`,
      name: known.name,
    }
  }
  const origin = `https://${slug}.substack.com`
  return {
    slug,
    host: `${slug}.substack.com`,
    origin,
    feedUrl: `${origin}/feed`,
    name: titleCaseSlug(slug),
  }
}

export function importSubstackFeed(
  urlOrSlug: string,
  opts: ImportSubstackFeedOptions = {},
): ImportResult {
  if (typeof urlOrSlug !== 'string') throw new Error('Substack feed input must be a string')
  const trimmed = urlOrSlug.trim()
  if (!trimmed) throw new Error('Substack feed input is empty')

  let normalized: NormalizedPublication
  if (/^https?:\/\//i.test(trimmed)) {
    normalized = fromUrl(trimmed, trimmed)
  } else {
    normalized = fromBareInput(trimmed)
  }

  if (!isSafeHttpUrl(normalized.feedUrl)) {
    throw new Error(`Invalid Substack feed URL: ${normalized.feedUrl}`)
  }

  const warnings: string[] = []
  const skipped: ImportResult['skipped'] = []
  const name = opts.name?.trim() || normalized.name || titleCaseSlug(normalized.slug)
  const tags = [...new Set(['substack', ...(opts.tags ?? []).map((t) => t.trim()).filter(Boolean)])]
  const source = {
    sourceId: `substack:${slugify(normalized.slug)}`,
    name,
    adapter: 'rss' as const,
    url: normalized.feedUrl,
    kind: 'rss' as const,
    ...(opts.credibilityTier !== undefined ? { credibilityTier: opts.credibilityTier } : {}),
    ...(opts.campTag ? { campTag: opts.campTag } : {}),
    tags,
    ...(opts.pollIntervalMinutes !== undefined
      ? { pollIntervalMinutes: opts.pollIntervalMinutes }
      : {}),
    meta: {
      origin: 'substack',
      publication: normalized.slug,
      domain: normalized.host,
      feedUrl: normalized.feedUrl,
    },
  }

  return importResultSchema.parse({
    format: 'substack',
    sources: [source],
    warnings,
    skipped,
  })
}
