/**
 * L2 official-domain attribution and echo folding (Stream M3-A).
 *
 * Given all signals covering one event, pick the primary (first-party) source:
 *   1. official_domain      — host matches an official domain (exact or subdomain)
 *   2. first_party_author   — signal is explicitly first-party, authored by a configured
 *                             first-party author, or its author URL/domain is official
 *   3. earliest             — earliest published signal (primaryInferred = true)
 *
 * Every remaining signal is folded as a secondary echo: `echoCount = signals.length - 1`.
 */

/** Official domains shipped by default. Callers can extend or replace via options. */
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

/** Author handles/names treated as first-party by default (matched case-insensitively). */
export const DEFAULT_FIRST_PARTY_AUTHORS = [] as const

export interface AttributionSignal {
  signalId?: string
  sourceId?: string
  canonicalUrl?: string
  url?: string
  domain?: string
  host?: string
  author?: string
  authorUrl?: string
  authorDomain?: string
  publishedAt?: string
  ingestedAt?: string
  /** Explicit first-party marker. `true` wins; `false` explicitly negates the heuristic. */
  firstPartyAuthor?: boolean | string
  firstParty?: boolean
  isFirstParty?: boolean
  primarySource?: boolean
  sourceType?: string
  attributionType?: string
  [key: string]: unknown
}

export interface AttributionOptions {
  /** Extra official domains merged with (or replacing) `DEFAULT_OFFICIAL_DOMAINS`. */
  officialDomains?: readonly string[]
  /** Extra first-party author names/handles (case-insensitive). */
  firstPartyAuthors?: readonly string[]
  /** When true, ignore `DEFAULT_OFFICIAL_DOMAINS` and use only `officialDomains`. */
  replaceOfficialDomains?: boolean
}

export type AttributionReason = 'official_domain' | 'first_party_author' | 'earliest' | 'empty'

export interface AttributionResult<T extends AttributionSignal = AttributionSignal> {
  primary: T | null
  primarySignalId: string | null
  reason: AttributionReason
  /** True only when attribution fell back to "earliest" without an official/first-party signal. */
  primaryInferred: boolean
  /** Number of secondary/echo signals folded behind the primary (`signals.length - 1`). */
  echoCount: number
  totalSignals: number
  /** The matched official domain, when `reason === 'official_domain'`. */
  matchedDomain: string | null
}

/** Normalize a domain option by lowercasing, trimming whitespace and stripping schemes/paths. */
function normalizeDomain(raw: string): string | null {
  let value = raw.trim().toLowerCase()
  if (!value) return null
  if (value.includes('://')) {
    try {
      value = new URL(value).hostname
    } catch {
      return null
    }
  }
  value = value.replace(/^www\./, '').replace(/\.$/, '').replace(/\/.*$/, '')
  return value || null
}

function normalizeHostList(domains: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of domains) {
    const domain = normalizeDomain(raw)
    if (domain && !seen.has(domain)) {
      seen.add(domain)
      out.push(domain)
    }
  }
  return out
}

function resolveOfficialDomains(opts: AttributionOptions): string[] {
  const extra = opts.officialDomains ? [...opts.officialDomains] : []
  if (opts.replaceOfficialDomains) return normalizeHostList(extra)
  return normalizeHostList([...DEFAULT_OFFICIAL_DOMAINS, ...extra])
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
    if (label && !['www', 'ai', 'blogs', 'group'].includes(label)) authors.add(label)
  }
  return authors
}

function extractHost(signal: AttributionSignal): string | null {
  const raw = signal.host ?? signal.domain ?? signal.canonicalUrl ?? signal.url
  if (typeof raw !== 'string' || !raw.trim()) return null
  const value = raw.trim()
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
    return parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')
  } catch {
    return null
  }
}

/**
 * Match a host against the provided official domains using exact host or subdomain
 * matching (`news.openai.com` matches `openai.com`; `notopenai.com` does not).
 */
export function matchOfficialDomain(
  host: string,
  officialDomains: readonly string[] = DEFAULT_OFFICIAL_DOMAINS,
): string | null {
  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '')
  if (!normalizedHost) return null
  for (const raw of officialDomains) {
    const domain = normalizeDomain(raw)
    if (!domain) continue
    if (normalizedHost === domain || normalizedHost.endsWith(`.${domain}`)) return domain
  }
  return null
}

function isExplicitFirstParty(signal: AttributionSignal, authors: Set<string>, officialDomains: string[]): boolean {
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
      primaryInferred: false,
      echoCount: 0,
      totalSignals: 0,
      matchedDomain: null,
    }
  }

  const officialDomains = resolveOfficialDomains(opts)
  const firstPartyAuthors = resolveFirstPartyAuthors(opts, officialDomains)

  // 1. official_domain — exact or subdomain match, earliest among official candidates.
  const officialMatches: Array<{ item: T; index: number; domain: string }> = []
  for (let index = 0; index < list.length; index++) {
    const host = extractHost(list[index])
    if (!host) continue
    const matched = matchOfficialDomain(host, officialDomains)
    if (matched) officialMatches.push({ item: list[index], index, domain: matched })
  }
  if (officialMatches.length > 0) {
    const picked = earliestIndex(officialMatches)!
    return {
      primary: picked.item,
      primarySignalId: picked.item.signalId ?? null,
      reason: 'official_domain',
      primaryInferred: false,
      echoCount: list.length - 1,
      totalSignals: list.length,
      matchedDomain: officialMatches.find((m) => m.index === picked.index)?.domain ?? null,
    }
  }

  // 2. first_party_author — configured/explicit first-party author, earliest among them.
  const firstPartyMatches: Array<{ item: T; index: number }> = []
  for (let index = 0; index < list.length; index++) {
    if (isExplicitFirstParty(list[index], firstPartyAuthors, officialDomains)) {
      firstPartyMatches.push({ item: list[index], index })
    }
  }
  if (firstPartyMatches.length > 0) {
    const picked = earliestIndex(firstPartyMatches)!
    return {
      primary: picked.item,
      primarySignalId: picked.item.signalId ?? null,
      reason: 'first_party_author',
      primaryInferred: false,
      echoCount: list.length - 1,
      totalSignals: list.length,
      matchedDomain: null,
    }
  }

  // 3. earliest — inferred primary.
  const picked = earliestIndex(list.map((item, index) => ({ item, index })))!
  return {
    primary: picked.item,
    primarySignalId: picked.item.signalId ?? null,
    reason: 'earliest',
    primaryInferred: true,
    echoCount: list.length - 1,
    totalSignals: list.length,
    matchedDomain: null,
  }
}
