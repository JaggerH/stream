/**
 * L2 primary-source attribution, aggregator outbound-link penetration, extensible
 * industry domain registry, and echo folding (Stream M3-A / P1-5).
 *
 * Given all signals covering one event, pick the primary (first-party) source:
 *   1. official_domain    — direct or penetrated outbound host matches an official domain
 *                           (exact or dot-boundary subdomain), preferring direct official
 *                           signals over aggregator-penetrated relays
 *   2. first_party_author — signal is explicitly first-party, authored by a configured
 *                           first-party author, or its author URL/domain is official
 *   3. outbound_primary   — aggregator/relay signal (HN/Reddit/Telegram/RSS aggregator)
 *                           whose outbound link penetrates to a verifiable non-aggregator
 *                           primary page, or a direct non-aggregator publisher preferred
 *                           over aggregator discussion threads in the same cluster
 *   4. earliest           — earliest published signal (`primaryInferred = true`), used ONLY
 *                           when no official domain, first-party author, or verifiable
 *                           non-aggregator primary outbound link is present
 *
 * Every remaining signal is folded as a secondary echo: `echoCount = signals.length - 1`.
 */

import { HACKERNEWS_SOURCE_KIND } from '../middleware/raw-signal.ts'

/** Official domains shipped by default (preserved 100% for backward compatibility). */
export const DEFAULT_OFFICIAL_DOMAINS = [
  'blogs.nvidia.com',
  'nvidianews.nvidia.com',
  'openai.com',
  'anthropic.com',
  'deepmind.google',
  'ai.meta.com',
  'huggingface.co',
  'pytorch.org',
  'arxiv.org',
  'sec.gov',
  'group.softbank',
  'research.google',
  'microsoft.com',
  'apple.com',
  'aws.amazon.com',
  'github.com',
] as const

export type OfficialDomainPresetName = 'ai-labs' | 'oss-infra' | 'security' | 'finance-tech'

export const OFFICIAL_DOMAIN_PRESET_NAMES = [
  'ai-labs',
  'oss-infra',
  'security',
  'finance-tech',
] as const satisfies readonly OfficialDomainPresetName[]

/**
 * Built-in industry & Starter-Pack official domain presets.
 * Callers can compose presets declaratively via `resolveOfficialDomains({ presets, customDomains })`
 * or `attributePrimarySource(signals, { presets, customDomains })`.
 */
export const OFFICIAL_DOMAIN_PRESETS: Readonly<Record<OfficialDomainPresetName, readonly string[]>> = {
  'ai-labs': [
    'openai.com',
    'anthropic.com',
    'claude.com',
    'deepmind.google',
    'ai.google.dev',
    'blog.google',
    'research.google',
    'mistral.ai',
    'ai.meta.com',
    'huggingface.co',
    'pytorch.org',
    'arxiv.org',
    'x.ai',
    'cohere.com',
    'deepseek.com',
    'blogs.nvidia.com',
    'nvidianews.nvidia.com',
    'microsoft.com',
    'apple.com',
    'aws.amazon.com',
    'group.softbank',
  ],
  'oss-infra': [
    'github.com',
    'gitlab.com',
    'kernel.org',
    'openwrt.org',
    'samba.org',
    'lwn.net',
    'ietf.org',
    'cloudflare.com',
    'rust-lang.org',
    'nodejs.org',
    'python.org',
    'kubernetes.io',
    'debian.org',
    'ubuntu.com',
    'redhat.com',
    'apache.org',
    'mozilla.org',
    'linuxfoundation.org',
    'cncf.io',
    'postgresql.org',
    'sqlite.org',
    'llvm.org',
    'go.dev',
    'docker.com',
  ],
  security: [
    'cve.org',
    'nvd.nist.gov',
    'cisa.gov',
    'security.googleblog.com',
    'msrc.microsoft.com',
    'cert.org',
    'kb.cert.org',
    'owasp.org',
    'first.org',
    'projectzero.google',
    'zerodayinitiative.com',
  ],
  'finance-tech': [
    'sec.gov',
    'federalreserve.gov',
    'treasury.gov',
    'ecb.europa.eu',
    'bis.org',
    'imf.org',
    'stripe.com',
    'abc.xyz',
    'investor.apple.com',
    'ir.aboutamazon.com',
  ],
} as const

/**
 * Aggregator, discussion-board, social-relay, and feed-proxy domains.
 * Signals originating from these domains, generic discussion URL paths (`/item?id=`, `/comments/`),
 * or aggregator source kinds are penetrated to resolve their underlying primary outbound URL.
 * Callers and packages can extend or replace this list via `AttributionOptions.aggregatorDomains`.
 */
export const DEFAULT_AGGREGATOR_DOMAINS = [
  'hn.algolia.com',
  'hnrss.org',
  'reddit.com',
  'old.reddit.com',
  'np.reddit.com',
  'redd.it',
  't.me',
  'telegram.me',
  'telegram.dog',
  'lobste.rs',
  'techmeme.com',
  'slashdot.org',
  'news.google.com',
  'x.com',
  'twitter.com',
  't.co',
  'feedburner.google.com',
  'feeds.feedburner.com',
  'feedproxy.google.com',
  'weibo.com',
  'm.weibo.cn',
  'bsky.app',
  'threads.net',
  'flipboard.com',
] as const

/** Author handles/names treated as first-party by default (matched case-insensitively). */
export const DEFAULT_FIRST_PARTY_AUTHORS = [] as const

const SHORTENER_AND_TRACKING_DOMAINS: readonly string[] = [
  't.co',
  'bit.ly',
  'tinyurl.com',
  'ow.ly',
  'buff.ly',
  'goo.gl',
  'is.gd',
  'rb.gy',
  'lnkd.in',
  'dlvr.it',
  'ift.tt',
  'trib.al',
  'apple.news',
  'shorturl.at',
  'rebrand.ly',
  'cutt.ly',
]

const MEDIA_CDN_DOMAINS: readonly string[] = [
  'i.redd.it',
  'v.redd.it',
  'preview.redd.it',
  'external-preview.redd.it',
  'i.imgur.com',
  'imgur.com',
  'pbs.twimg.com',
  'video.twimg.com',
  'abs.twimg.com',
  'cdn.discordapp.com',
  'media.discordapp.net',
  'files.catbox.moe',
  'catbox.moe',
  'giphy.com',
  'media.giphy.com',
  'tenor.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'gravatar.com',
  'avatars.githubusercontent.com',
  'user-images.githubusercontent.com',
  'camo.githubusercontent.com',
  'opengraph.githubassets.com',
]

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'igsh',
  'ref',
  'ref_src',
  'ref_url',
  'si',
  'spm',
  's',
  'mkt_tok',
  'vero_id',
  'yclid',
  '_hsenc',
  '_hsmi',
  'guccounter',
  'guce_referrer',
  'guce_referrer_sig',
  'ocid',
  'ncid',
  'cmpid',
  'share_id',
])

const MEDIA_ASSET_EXTENSION_RE =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|avif|heic|mp4|m4v|webm|mov|avi|mkv|mp3|wav|ogg|m4a|flac|css|js|mjs|cjs|woff2?|ttf|eot|otf)(?:$|[?#]|---)/i

const STATIC_ASSET_SUBDOMAIN_RE = /^(?:static|cdn|assets|img|images|media)\./i

const GENERIC_AUTHOR_LABELS = new Set([
  'www',
  'ai',
  'blogs',
  'blog',
  'group',
  'news',
  'security',
  'nvd',
  'kb',
  'msrc',
  'ir',
  'investor',
  'support',
  'docs',
  'developer',
  'research',
  'aws',
])

export type AggregatorKind = typeof HACKERNEWS_SOURCE_KIND | 'reddit' | 'telegram' | 'aggregator' | null

export interface AttributionSignal {
  signalId?: string
  sourceId?: string
  source?: string
  sourceKind?: string
  adapter?: string
  platform?: string
  canonicalUrl?: string
  url?: string
  originalUrl?: string
  outboundUrl?: string
  outboundUrls?: readonly string[]
  outboundLinks?: readonly string[]
  externalUrl?: string
  articleUrl?: string
  domain?: string
  host?: string
  author?: string
  authorUrl?: string
  authorDomain?: string
  publishedAt?: string
  ingestedAt?: string
  content?: string
  bodyText?: string
  summary?: string
  snippet?: string
  description?: string
  text?: string
  metadata?: Record<string, unknown>
  rawPayload?: Record<string, unknown>
  /** Explicit first-party marker. `true` wins; `false` explicitly negates the heuristic. */
  firstPartyAuthor?: boolean | string
  firstParty?: boolean
  isFirstParty?: boolean
  primarySource?: boolean
  sourceType?: string
  attributionType?: string
  [key: string]: unknown
}

export interface ResolveOfficialDomainsOptions {
  /** Named presets from `OFFICIAL_DOMAIN_PRESETS` (or `presetRegistry`), or `'all'`. */
  presets?: readonly (OfficialDomainPresetName | string)[] | 'all'
  /** Custom official domains (e.g. from a Starter Pack or workspace config). */
  customDomains?: readonly string[]
  /** Backward-compatible alias for `customDomains`. */
  officialDomains?: readonly string[]
  /** Include `DEFAULT_OFFICIAL_DOMAINS` (default `true`, unless `replaceOfficialDomains: true`). */
  includeDefaults?: boolean
  /** Backward-compatible alias for `includeDefaults: false`. */
  replaceOfficialDomains?: boolean
  /** Optional caller-supplied custom preset registry merged with `OFFICIAL_DOMAIN_PRESETS`. */
  presetRegistry?: Readonly<Record<string, readonly string[]>>
}

export interface OfficialDomainEntry {
  domain: string
  preset: string | null
}

export interface AttributionOptions extends ResolveOfficialDomainsOptions {
  /** Extra first-party author names/handles (case-insensitive). */
  firstPartyAuthors?: readonly string[]
  /** Extra aggregator/relay domains merged with (or replacing) `DEFAULT_AGGREGATOR_DOMAINS`. */
  aggregatorDomains?: readonly string[]
  /** When true, ignore `DEFAULT_AGGREGATOR_DOMAINS` and use only `aggregatorDomains`. */
  replaceAggregatorDomains?: boolean
}

export type AttributionReason =
  | 'official_domain'
  | 'first_party_author'
  | 'outbound_primary'
  | 'earliest'
  | 'empty'

export interface AttributionResult<T extends AttributionSignal = AttributionSignal> {
  primary: T | null
  primarySignalId: string | null
  reason: AttributionReason
  /** Alias of `reason` for provenance consumers. */
  attributionReason: AttributionReason
  /** True only when attribution fell back to "earliest" without an official/first-party/outbound-primary signal. */
  primaryInferred: boolean
  /** Number of secondary/echo signals folded behind the primary (`signals.length - 1`). */
  echoCount: number
  totalSignals: number
  /** The matched official domain, when `reason === 'official_domain'`. */
  matchedDomain: string | null
  /** The preset (or `'default'` / `'custom'`) that supplied `matchedDomain`, when `reason === 'official_domain'`. */
  matchedPreset: string | null
  /** Cleaned primary URL resolved for the picked primary signal (penetrated if from an aggregator). */
  resolvedPrimaryUrl: string | null
  /** Normalized primary host/domain resolved for the picked primary signal. */
  resolvedPrimaryDomain: string | null
  /** True when the resolved primary URL/domain was penetrated through an aggregator/relay signal. */
  penetratedFromAggregator: boolean
  /** Aggregator platform kind detected on the picked signal, if any. */
  aggregatorKind: AggregatorKind
}

export interface OutboundCandidate {
  url: string
  host: string
  origin: 'explicit_outbound_url' | 'direct_url' | 'outbound_list' | 'embedded_text'
}

/** Normalize a domain or URL string to a bare lowercase host without `www.` or trailing dot. */
function normalizeDomain(raw: string): string | null {
  let value = raw.trim()
  if (!value) return null
  if (value.includes('://') || value.includes('@') || value.includes('/') || value.includes(':')) {
    try {
      const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      value = parsed.hostname
    } catch {
      return null
    }
  }
  value = value.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
  if (!value || /\s/.test(value) || value.includes('@')) return null
  return value
}

function normalizeHostList(domains: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of domains) {
    if (typeof raw !== 'string') continue
    const domain = normalizeDomain(raw)
    if (domain && !seen.has(domain)) {
      seen.add(domain)
      out.push(domain)
    }
  }
  return out
}

function hostMatchesDomain(normalizedHost: string, normalizedDomain: string): boolean {
  return normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`)
}

function matchHostInDomainList(host: string, domains: readonly string[]): string | null {
  const normalizedHost = normalizeDomain(host)
  if (!normalizedHost) return null
  let bestMatch: string | null = null
  for (const raw of domains) {
    const domain = normalizeDomain(raw)
    if (!domain) continue
    if (hostMatchesDomain(normalizedHost, domain)) {
      if (!bestMatch || domain.length > bestMatch.length) {
        bestMatch = domain
      }
    }
  }
  return bestMatch
}

function matchHostInEntries(
  host: string,
  entries: readonly OfficialDomainEntry[],
): OfficialDomainEntry | null {
  const normalizedHost = normalizeDomain(host)
  if (!normalizedHost) return null
  let bestMatch: OfficialDomainEntry | null = null
  for (const entry of entries) {
    if (hostMatchesDomain(normalizedHost, entry.domain)) {
      if (!bestMatch || entry.domain.length > bestMatch.domain.length) {
        bestMatch = entry
      }
    }
  }
  return bestMatch
}

/**
 * Resolve official domain entries with provenance (`preset`) from presets, defaults, and
 * custom Starter-Pack domain lists.
 */
export function resolveOfficialDomainEntries(
  opts: ResolveOfficialDomainsOptions = {},
): OfficialDomainEntry[] {
  const entries: OfficialDomainEntry[] = []
  const seen = new Set<string>()

  const add = (domains: readonly string[] | undefined, preset: string | null): void => {
    if (!domains) return
    for (const raw of domains) {
      if (typeof raw !== 'string') continue
      const domain = normalizeDomain(raw)
      if (!domain || seen.has(domain)) continue
      seen.add(domain)
      entries.push({ domain, preset })
    }
  }

  const registry = new Map<string, readonly string[]>()
  for (const name of OFFICIAL_DOMAIN_PRESET_NAMES) {
    registry.set(name, OFFICIAL_DOMAIN_PRESETS[name])
  }
  if (opts.presetRegistry) {
    for (const [key, list] of Object.entries(opts.presetRegistry)) {
      const normalizedKey = key.trim().toLowerCase()
      if (normalizedKey && Array.isArray(list)) {
        registry.set(normalizedKey, list)
      }
    }
  }

  // 1. Named presets first so matched domains report their concrete industry preset name.
  if (opts.presets === 'all') {
    for (const [presetName, domains] of registry.entries()) {
      add(domains, presetName)
    }
  } else if (Array.isArray(opts.presets)) {
    for (const rawPreset of opts.presets) {
      if (typeof rawPreset !== 'string') continue
      const key = rawPreset.trim().toLowerCase()
      if (!key) continue
      if (key === 'all') {
        for (const [presetName, domains] of registry.entries()) {
          add(domains, presetName)
        }
        continue
      }
      const list = registry.get(key)
      if (list) add(list, key)
    }
  }

  // 2. Default 16 domains (unless explicitly disabled via includeDefaults: false or replaceOfficialDomains: true).
  const includeDefaults =
    opts.includeDefaults !== undefined ? opts.includeDefaults : !opts.replaceOfficialDomains
  if (includeDefaults) {
    add(DEFAULT_OFFICIAL_DOMAINS, 'default')
  }

  // 3. Caller / Starter-Pack custom domains.
  add(opts.customDomains, 'custom')
  add(opts.officialDomains, 'custom')

  return entries
}

/**
 * Resolve a deduplicated, normalized list of official domains from built-in presets,
 * defaults, and custom Starter-Pack domains.
 */
export function resolveOfficialDomains(opts: ResolveOfficialDomainsOptions = {}): string[] {
  return resolveOfficialDomainEntries(opts).map((entry) => entry.domain)
}

function resolveAggregatorDomains(opts: AttributionOptions): string[] {
  const extra = opts.aggregatorDomains ? [...opts.aggregatorDomains] : []
  if (opts.replaceAggregatorDomains) return normalizeHostList(extra)
  return normalizeHostList([...DEFAULT_AGGREGATOR_DOMAINS, ...extra])
}

function resolveFirstPartyAuthors(opts: AttributionOptions, officialDomains: string[]): Set<string> {
  const authors = new Set<string>()
  for (const raw of [...DEFAULT_FIRST_PARTY_AUTHORS, ...(opts.firstPartyAuthors ?? [])]) {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (value) authors.add(value)
  }
  // Convenience: allow bare official-domain labels (e.g. "openai" for "openai.com").
  for (const domain of officialDomains) {
    const label = domain.split('.')[0]
    if (label && label.length >= 2 && !GENERIC_AUTHOR_LABELS.has(label)) {
      authors.add(label)
    }
  }
  return authors
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

function sanitizeCandidateUrl(raw: string, allowBareDomain = false): { url: string; host: string } | null {
  if (typeof raw !== 'string') return null
  let value = decodeHtmlEntities(raw).trim()
  if (!value) return null

  // Reject non-http(s) explicit schemes (mailto:, javascript:, data:, tg://, etc.).
  const schemeMatch = value.match(/^([a-z][a-z0-9+.-]*):/i)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') return null
  } else if (!allowBareDomain) {
    return null
  }

  // Strip trailing punctuation/markdown delimiters commonly attached in text snippets.
  value = value.replace(/[)\]}>.,;:'"`]+$/g, '')
  if (!value) return null

  // Reject obvious media-asset URLs even when trailing text is glued onto them (e.g. `.jpg---As`).
  if (MEDIA_ASSET_EXTENSION_RE.test(value)) return null

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')
  if (!host || !host.includes('.') || /\s/.test(host)) return null

  if (MEDIA_ASSET_EXTENSION_RE.test(parsed.pathname)) return null

  // Strip UTM and tracking query parameters while keeping meaningful content parameters.
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase()
    if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
      parsed.searchParams.delete(key)
    }
  }
  if (parsed.hash === '#') parsed.hash = ''

  return {
    url: parsed.toString(),
    host,
  }
}

/**
 * Generic discussion-board thread URL heuristic (e.g. `/item?id=<digits>` and `/comments/`).
 * Keeps host attribution facility-agnostic while identifying self-post discussion links.
 */
function isGenericDiscussionUrl(url: string | null): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    const pathname = parsed.pathname.toLowerCase()
    if (/^\/item\/?$/.test(pathname)) {
      const idParam = parsed.searchParams.get('id')
      if (idParam && /^\d+/.test(idParam)) return true
    }
    if (/^\/r\/[^/]+\/comments\//.test(pathname)) return true
    if (/^\/comments\/[a-z0-9_-]+(?:\/|$)/.test(pathname)) return true
    return false
  } catch {
    return false
  }
}

function isPrimaryCandidateUrl(
  cleaned: { url: string; host: string },
  aggregatorDomains: readonly string[],
): boolean {
  if (matchHostInDomainList(cleaned.host, aggregatorDomains)) return false
  if (matchHostInDomainList(cleaned.host, SHORTENER_AND_TRACKING_DOMAINS)) return false
  if (matchHostInDomainList(cleaned.host, MEDIA_CDN_DOMAINS)) return false
  if (isGenericDiscussionUrl(cleaned.url)) return false

  try {
    const parsed = new URL(cleaned.url)
    if (MEDIA_ASSET_EXTENSION_RE.test(parsed.pathname)) return false
    if (
      STATIC_ASSET_SUBDOMAIN_RE.test(cleaned.host) &&
      /^\/(?:static|assets|img|images|media)\//i.test(parsed.pathname)
    ) {
      return false
    }
  } catch {
    return false
  }
  return true
}

function readRecordString(obj: unknown, key: string): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const val = (obj as Record<string, unknown>)[key]
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

function readRecordStringArray(obj: unknown, key: string): string[] {
  if (!obj || typeof obj !== 'object') return []
  const val = (obj as Record<string, unknown>)[key]
  if (!Array.isArray(val)) return []
  return val.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function extractDirectUrlAndHost(signal: AttributionSignal): {
  url: string | null
  host: string | null
} {
  const urlCandidates = [signal.canonicalUrl, signal.url, signal.originalUrl]
  for (const raw of urlCandidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const cleaned = sanitizeCandidateUrl(raw, true)
    if (cleaned) return cleaned
  }
  const hostCandidates = [signal.host, signal.domain]
  for (const raw of hostCandidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const host = normalizeDomain(raw)
    if (host) return { url: null, host }
  }
  return { url: null, host: null }
}

function classifySourceToken(raw: string | undefined): AggregatorKind {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  if (!value) return null
  const hnPrefixColon = `${HACKERNEWS_SOURCE_KIND}:`
  if (
    value === 'hn' ||
    value === HACKERNEWS_SOURCE_KIND ||
    value === 'hacker_news' ||
    value === 'hacker-news' ||
    value.startsWith(hnPrefixColon) ||
    value.startsWith('hn:') ||
    value.startsWith('hn-') ||
    value.startsWith('hn_')
  ) {
    return HACKERNEWS_SOURCE_KIND
  }
  if (
    value === 'reddit' ||
    value.startsWith('reddit:') ||
    value.startsWith('reddit-') ||
    value.startsWith('reddit_')
  ) {
    return 'reddit'
  }
  if (
    value === 'telegram' ||
    value === 'tg' ||
    value.startsWith('telegram:') ||
    value.startsWith('tg:')
  ) {
    return 'telegram'
  }
  if (
    value === 'aggregator' ||
    value === 'rss_aggregator' ||
    value === 'rss-aggregator' ||
    value === 'lobsters' ||
    value === 'techmeme' ||
    value === 'slashdot' ||
    value === 'google_news' ||
    value === 'google-news' ||
    value.includes('aggregator') ||
    value.startsWith('lobsters:') ||
    value.startsWith('techmeme:') ||
    value.startsWith('slashdot:') ||
    value.startsWith('feedburner:')
  ) {
    return 'aggregator'
  }
  return null
}

function classifyDirectAsAggregator(
  direct: { url: string | null; host: string | null },
  aggregatorDomains: readonly string[],
): AggregatorKind {
  if (direct.host) {
    const matched = matchHostInDomainList(direct.host, aggregatorDomains)
    if (matched) {
      if (matched === 'hn.algolia.com' || matched === 'hnrss.org') return HACKERNEWS_SOURCE_KIND
      if (
        matched === 'reddit.com' ||
        matched === 'old.reddit.com' ||
        matched === 'np.reddit.com' ||
        matched === 'redd.it'
      ) {
        return 'reddit'
      }
      if (matched === 't.me' || matched === 'telegram.me' || matched === 'telegram.dog') {
        return 'telegram'
      }
      return 'aggregator'
    }
  }
  if (isGenericDiscussionUrl(direct.url)) {
    return 'aggregator'
  }
  return null
}

/**
 * Detect whether a signal originates from an aggregator, discussion forum, or relay
 * platform (Hacker News, Reddit, Telegram, RSS aggregator, generic discussion path, or
 * configured aggregator host).
 */
export function detectAggregatorKind(
  signal: AttributionSignal,
  aggregatorDomains: readonly string[] = DEFAULT_AGGREGATOR_DOMAINS,
): AggregatorKind {
  const tokenFields: Array<string | undefined> = [
    signal.sourceKind,
    signal.sourceType,
    signal.platform,
    readRecordString(signal.rawPayload, 'sourceType'),
    readRecordString(signal.rawPayload, 'sourceKind'),
    readRecordString(signal.rawPayload, 'platform'),
    readRecordString(signal.metadata, 'sourceType'),
    readRecordString(signal.metadata, 'sourceKind'),
    readRecordString(signal.metadata, 'platform'),
    signal.sourceId,
    signal.source,
    signal.signalId,
    signal.adapter,
  ]
  for (const token of tokenFields) {
    const kind = classifySourceToken(token)
    if (kind) return kind
  }

  const direct = extractDirectUrlAndHost(signal)
  return classifyDirectAsAggregator(direct, aggregatorDomains)
}

function extractEmbeddedUrls(text: string): string[] {
  if (!text || !text.trim()) return []
  const found: string[] = []
  const seen = new Set<string>()

  const push = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    found.push(trimmed)
  }

  // 1. HTML href attributes first (more deliberate links in formatted feeds/posts).
  for (const match of text.matchAll(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    const candidate = match[1] ?? match[2]
    if (candidate) push(candidate)
  }

  // 2. Markdown links [label](https://...)
  for (const match of text.matchAll(/\]\((https?:\/\/[^\s)<>"]+)\)/gi)) {
    if (match[1]) push(match[1])
  }

  // 3. Plain-text http(s) URLs.
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    if (match[0]) push(match[0])
  }

  return found
}

function collectMetadataUrls(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return []
  const record = metadata as Record<string, unknown>
  const out: string[] = []
  for (const key of ['outboundUrl', 'externalUrl', 'articleUrl', 'sourceUrl', 'originalUrl']) {
    const s = readRecordString(record, key)
    if (s) out.push(s)
  }
  for (const key of ['outboundUrls', 'outboundLinks', 'links', 'urls']) {
    out.push(...readRecordStringArray(record, key))
  }
  for (const key of ['content', 'bodyText', 'summary', 'snippet', 'description', 'text']) {
    const s = readRecordString(record, key)
    if (s) out.push(...extractEmbeddedUrls(s))
  }
  return out
}

/**
 * Extract clean, non-aggregator, non-media candidate outbound primary URLs from a signal.
 *
 * Candidate priority:
 *   1. Explicit singular `outboundUrl` (or `rawPayload.outboundUrl` / `metadata.outboundUrl`)
 *   2. Direct URL (`canonicalUrl` / `url` / `originalUrl` / `externalUrl` / `articleUrl`)
 *      when it already points to an external non-aggregator host
 *   3. Explicit outbound link arrays (`outboundUrls`, `outboundLinks`, `rawPayload.*`, `metadata.*`)
 *   4. Embedded URLs in `content` / `bodyText` / `summary` / `snippet` / `description` / `text` / `metadata`
 */
export function extractOutboundCandidates(
  signal: AttributionSignal,
  aggregatorDomains: readonly string[] = DEFAULT_AGGREGATOR_DOMAINS,
): OutboundCandidate[] {
  const candidates: OutboundCandidate[] = []
  const seenUrls = new Set<string>()

  const tryAdd = (
    raw: string | undefined,
    origin: OutboundCandidate['origin'],
    allowBareDomain: boolean,
  ): void => {
    if (!raw) return
    const cleaned = sanitizeCandidateUrl(raw, allowBareDomain)
    if (!cleaned) return
    if (!isPrimaryCandidateUrl(cleaned, aggregatorDomains)) return
    if (seenUrls.has(cleaned.url)) return
    seenUrls.add(cleaned.url)
    candidates.push({ url: cleaned.url, host: cleaned.host, origin })
  }

  // 1. Explicit singular outboundUrl.
  tryAdd(signal.outboundUrl, 'explicit_outbound_url', true)
  tryAdd(readRecordString(signal.rawPayload, 'outboundUrl'), 'explicit_outbound_url', true)
  tryAdd(readRecordString(signal.metadata, 'outboundUrl'), 'explicit_outbound_url', true)

  // 2. Direct external URLs on the signal itself.
  for (const raw of [
    signal.canonicalUrl,
    signal.url,
    signal.originalUrl,
    signal.externalUrl,
    signal.articleUrl,
  ]) {
    tryAdd(raw, 'direct_url', true)
  }

  // 3. Explicit outbound link arrays.
  const listUrls: string[] = [
    ...(Array.isArray(signal.outboundUrls) ? signal.outboundUrls : []),
    ...(Array.isArray(signal.outboundLinks) ? signal.outboundLinks : []),
    ...readRecordStringArray(signal.rawPayload, 'outboundUrls'),
    ...readRecordStringArray(signal.rawPayload, 'outboundLinks'),
    ...readRecordStringArray(signal.metadata, 'outboundUrls'),
    ...readRecordStringArray(signal.metadata, 'outboundLinks'),
  ]
  for (const raw of listUrls) {
    tryAdd(raw, 'outbound_list', false)
  }

  // 4. Embedded links in content/summary/metadata text fields.
  const textFields = [
    signal.content,
    signal.bodyText,
    signal.summary,
    signal.snippet,
    signal.description,
    signal.text,
  ]
  for (const field of textFields) {
    if (typeof field !== 'string' || !field.trim()) continue
    for (const raw of extractEmbeddedUrls(field)) {
      tryAdd(raw, 'embedded_text', false)
    }
  }
  for (const raw of collectMetadataUrls(signal.metadata)) {
    tryAdd(raw, 'embedded_text', false)
  }

  return candidates
}

function extractHost(signal: AttributionSignal): string | null {
  return extractDirectUrlAndHost(signal).host
}

/**
 * Match a host against the provided official domains using exact host or dot-boundary
 * subdomain matching (`news.openai.com` matches `openai.com`; `evilopenai.com` does not).
 */
export function matchOfficialDomain(
  host: string,
  officialDomains: readonly string[] = DEFAULT_OFFICIAL_DOMAINS,
): string | null {
  return matchHostInDomainList(host, officialDomains)
}

function isExplicitFirstParty(
  signal: AttributionSignal,
  authors: Set<string>,
  officialDomains: string[],
): boolean {
  if (signal.firstPartyAuthor === false || signal.firstParty === false || signal.isFirstParty === false) {
    return false
  }
  if (
    signal.firstPartyAuthor === true ||
    (typeof signal.firstPartyAuthor === 'string' && signal.firstPartyAuthor.trim().length > 0) ||
    signal.firstParty === true ||
    signal.isFirstParty === true ||
    signal.primarySource === true
  ) {
    return true
  }
  const type = typeof signal.sourceType === 'string' ? signal.sourceType.toLowerCase() : ''
  const attributionType = typeof signal.attributionType === 'string' ? signal.attributionType.toLowerCase() : ''
  if (type === 'first_party' || type === 'official' || attributionType === 'first_party' || attributionType === 'official') {
    return true
  }

  const author = typeof signal.author === 'string' ? signal.author.trim().toLowerCase() : ''
  if (author) {
    if (authors.has(author)) return true
    if (author.includes('@')) {
      const domain = author.split('@').pop() ?? ''
      if (matchOfficialDomain(domain, officialDomains)) return true
    }
    if (matchOfficialDomain(author, officialDomains)) return true
    for (const domain of officialDomains) {
      if (author.endsWith(`@${domain}`) || author.endsWith(`.${domain}`)) return true
    }
  }

  const authorHost = extractHost({
    host: signal.authorDomain ?? undefined,
    url: signal.authorUrl ?? undefined,
  })
  if (authorHost && matchOfficialDomain(authorHost, officialDomains)) return true
  return false
}

function timestampMs(signal: AttributionSignal): number {
  const raw = signal.publishedAt ?? signal.ingestedAt
  if (typeof raw !== 'string' || !raw.trim()) return Number.POSITIVE_INFINITY
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY
}

function earliestIndex<T>(items: Array<{ item: T; index: number }>): { item: T; index: number } | null {
  if (items.length === 0) return null
  let best = items[0]
  let bestTime = timestampMs(best.item as unknown as AttributionSignal)
  for (let i = 1; i < items.length; i++) {
    const current = items[i]
    const currentTime = timestampMs(current.item as unknown as AttributionSignal)
    if (currentTime < bestTime) {
      best = current
      bestTime = currentTime
    }
  }
  return best
}

interface AnalyzedSignal<T extends AttributionSignal> {
  item: T
  index: number
  aggregatorKind: AggregatorKind
  isAggregator: boolean
  penetratedFromAggregator: boolean
  resolvedPrimaryUrl: string | null
  resolvedPrimaryDomain: string | null
  officialMatch: OfficialDomainEntry | null
  hasPenetratedOutbound: boolean
  isDirectNonAggregator: boolean
}

function analyzeSignal<T extends AttributionSignal>(
  item: T,
  index: number,
  officialEntries: readonly OfficialDomainEntry[],
  aggregatorDomains: readonly string[],
): AnalyzedSignal<T> {
  const aggregatorKind = detectAggregatorKind(item, aggregatorDomains)
  const direct = extractDirectUrlAndHost(item)
  const directIsAggregator =
    (direct.host !== null && matchHostInDomainList(direct.host, aggregatorDomains) !== null) ||
    isGenericDiscussionUrl(direct.url)
  const isAggregator = aggregatorKind !== null || directIsAggregator

  if (!isAggregator) {
    // Direct non-aggregator publisher/blog/repo: evaluate its own host (or explicit outboundUrl if host missing).
    let resolvedUrl = direct.url
    let resolvedHost = direct.host
    if (!resolvedHost && item.outboundUrl) {
      const explicit = sanitizeCandidateUrl(item.outboundUrl, true)
      if (explicit && isPrimaryCandidateUrl(explicit, aggregatorDomains)) {
        resolvedUrl = explicit.url
        resolvedHost = explicit.host
      }
    }
    const officialMatch = resolvedHost ? matchHostInEntries(resolvedHost, officialEntries) : null
    const isDirectNonAggregator =
      resolvedHost !== null &&
      !matchHostInDomainList(resolvedHost, SHORTENER_AND_TRACKING_DOMAINS) &&
      !matchHostInDomainList(resolvedHost, MEDIA_CDN_DOMAINS)

    return {
      item,
      index,
      aggregatorKind: null,
      isAggregator: false,
      penetratedFromAggregator: false,
      resolvedPrimaryUrl: resolvedUrl,
      resolvedPrimaryDomain: resolvedHost,
      officialMatch,
      hasPenetratedOutbound: false,
      isDirectNonAggregator,
    }
  }

  // Aggregator/relay signal: penetrate outbound links cleanly.
  const allCandidates = extractOutboundCandidates(item, aggregatorDomains)

  // Prefer explicit singular outboundUrl or the signal's direct non-aggregator target URL first.
  // Only fall back to outbound lists / embedded text links when the direct URL is an aggregator
  // or generic discussion thread URL (e.g. t.me/..., /item?id=..., /comments/...) or missing.
  const primaryTierCandidates = allCandidates.filter(
    (c) => c.origin === 'explicit_outbound_url' || c.origin === 'direct_url',
  )
  const effectiveCandidates =
    primaryTierCandidates.length > 0 ? primaryTierCandidates : allCandidates

  if (effectiveCandidates.length > 0) {
    // Among eligible outbound candidates, prefer the first matching an official domain.
    let pickedCandidate: OutboundCandidate = effectiveCandidates[0]
    let pickedOfficial: OfficialDomainEntry | null = null
    for (const candidate of effectiveCandidates) {
      const match = matchHostInEntries(candidate.host, officialEntries)
      if (match) {
        pickedCandidate = candidate
        pickedOfficial = match
        break
      }
    }

    return {
      item,
      index,
      aggregatorKind: aggregatorKind ?? 'aggregator',
      isAggregator: true,
      penetratedFromAggregator: true,
      resolvedPrimaryUrl: pickedCandidate.url,
      resolvedPrimaryDomain: pickedCandidate.host,
      officialMatch: pickedOfficial,
      hasPenetratedOutbound: true,
      isDirectNonAggregator: false,
    }
  }

  // Pure aggregator self-post / social-only relay with no verifiable non-aggregator outbound URL.
  return {
    item,
    index,
    aggregatorKind: aggregatorKind ?? 'aggregator',
    isAggregator: true,
    penetratedFromAggregator: false,
    resolvedPrimaryUrl: direct.url,
    resolvedPrimaryDomain: direct.host,
    officialMatch: null,
    hasPenetratedOutbound: false,
    isDirectNonAggregator: false,
  }
}

function buildResult<T extends AttributionSignal>(
  picked: AnalyzedSignal<T>,
  reason: AttributionReason,
  totalSignals: number,
  overrides?: Partial<Pick<AttributionResult<T>, 'matchedDomain' | 'matchedPreset' | 'penetratedFromAggregator'>>,
): AttributionResult<T> {
  const matchedDomain =
    overrides?.matchedDomain !== undefined
      ? overrides.matchedDomain
      : reason === 'official_domain'
        ? (picked.officialMatch?.domain ?? null)
        : null
  const matchedPreset =
    overrides?.matchedPreset !== undefined
      ? overrides.matchedPreset
      : reason === 'official_domain'
        ? (picked.officialMatch?.preset ?? null)
        : null
  const penetratedFromAggregator =
    overrides?.penetratedFromAggregator !== undefined
      ? overrides.penetratedFromAggregator
      : picked.penetratedFromAggregator

  return {
    primary: picked.item,
    primarySignalId: picked.item.signalId ?? null,
    reason,
    attributionReason: reason,
    primaryInferred: reason === 'earliest',
    echoCount: Math.max(0, totalSignals - 1),
    totalSignals,
    matchedDomain,
    matchedPreset,
    resolvedPrimaryUrl: picked.resolvedPrimaryUrl,
    resolvedPrimaryDomain: picked.resolvedPrimaryDomain,
    penetratedFromAggregator,
    aggregatorKind: picked.aggregatorKind,
  }
}

/**
 * Pick the primary source for a cluster of signals covering the same event and fold the
 * rest as echoes. See module docs for priority order.
 */
export function attributePrimarySource<T extends AttributionSignal>(
  signals: readonly T[],
  opts: AttributionOptions = {},
): AttributionResult<T> {
  const list = Array.isArray(signals) ? signals : []
  if (list.length === 0) {
    return {
      primary: null,
      primarySignalId: null,
      reason: 'empty',
      attributionReason: 'empty',
      primaryInferred: false,
      echoCount: 0,
      totalSignals: 0,
      matchedDomain: null,
      matchedPreset: null,
      resolvedPrimaryUrl: null,
      resolvedPrimaryDomain: null,
      penetratedFromAggregator: false,
      aggregatorKind: null,
    }
  }

  const officialEntries = resolveOfficialDomainEntries(opts)
  const officialDomains = officialEntries.map((entry) => entry.domain)
  const aggregatorDomains = resolveAggregatorDomains(opts)
  const firstPartyAuthors = resolveFirstPartyAuthors(opts, officialDomains)

  const analyzed = list.map((item, index) =>
    analyzeSignal(item, index, officialEntries, aggregatorDomains),
  )

  // 1. official_domain — direct official signals first, then aggregator-penetrated official signals;
  //    earliest within the winning tier.
  const officialCandidates = analyzed.filter((entry) => entry.officialMatch !== null)
  if (officialCandidates.length > 0) {
    const directOfficial = officialCandidates.filter((entry) => !entry.penetratedFromAggregator)
    const pool = directOfficial.length > 0 ? directOfficial : officialCandidates
    const pickedRef = earliestIndex(pool.map((entry) => ({ item: entry.item, index: entry.index })))!
    const picked = pool.find((entry) => entry.index === pickedRef.index)!
    return buildResult(picked, 'official_domain', list.length)
  }

  // 2. first_party_author — configured/explicit first-party author; direct preferred over aggregator,
  //    earliest within the winning tier.
  const firstPartyCandidates = analyzed.filter((entry) =>
    isExplicitFirstParty(entry.item, firstPartyAuthors, officialDomains),
  )
  if (firstPartyCandidates.length > 0) {
    const directFirstParty = firstPartyCandidates.filter((entry) => !entry.isAggregator)
    const pool = directFirstParty.length > 0 ? directFirstParty : firstPartyCandidates
    const pickedRef = earliestIndex(pool.map((entry) => ({ item: entry.item, index: entry.index })))!
    const picked = pool.find((entry) => entry.index === pickedRef.index)!
    return buildResult(picked, 'first_party_author', list.length, {
      matchedDomain: null,
      matchedPreset: null,
    })
  }

  // 3. outbound_primary — verifiable non-aggregator primary URL penetrated from an aggregator,
  //    or a direct non-aggregator publisher preferred over aggregator echoes in a mixed cluster.
  const penetratedOutbound = analyzed.filter((entry) => entry.hasPenetratedOutbound)
  const directNonAggregator = analyzed.filter((entry) => entry.isDirectNonAggregator)
  const hasAggregatorInCluster = analyzed.some((entry) => entry.isAggregator)

  if (directNonAggregator.length > 0 && hasAggregatorInCluster) {
    // If an aggregator's penetrated outbound host matches a direct non-aggregator signal in this
    // cluster, strongly prefer that matched primary signal; otherwise prefer any direct publisher
    // over aggregator discussion threads/relays.
    const penetratedHosts = new Set(
      penetratedOutbound
        .map((entry) => entry.resolvedPrimaryDomain)
        .filter((host): host is string => host !== null),
    )
    const hostMatchedDirect = directNonAggregator.filter(
      (entry) =>
        entry.resolvedPrimaryDomain !== null && penetratedHosts.has(entry.resolvedPrimaryDomain),
    )
    const pool = hostMatchedDirect.length > 0 ? hostMatchedDirect : directNonAggregator
    const pickedRef = earliestIndex(pool.map((entry) => ({ item: entry.item, index: entry.index })))!
    const picked = pool.find((entry) => entry.index === pickedRef.index)!
    return buildResult(picked, 'outbound_primary', list.length, {
      matchedDomain: null,
      matchedPreset: null,
      penetratedFromAggregator: false,
    })
  }

  if (penetratedOutbound.length > 0) {
    const pickedRef = earliestIndex(
      penetratedOutbound.map((entry) => ({ item: entry.item, index: entry.index })),
    )!
    const picked = penetratedOutbound.find((entry) => entry.index === pickedRef.index)!
    return buildResult(picked, 'outbound_primary', list.length, {
      matchedDomain: null,
      matchedPreset: null,
      penetratedFromAggregator: true,
    })
  }

  // 4. earliest — honest fallback when no official domain, first-party author, or verifiable
  //    non-aggregator outbound primary link is present (`primaryInferred: true`).
  const pickedRef = earliestIndex(analyzed.map((entry) => ({ item: entry.item, index: entry.index })))!
  const picked = analyzed.find((entry) => entry.index === pickedRef.index)!
  return buildResult(picked, 'earliest', list.length, {
    matchedDomain: null,
    matchedPreset: null,
    penetratedFromAggregator: false,
  })
}
