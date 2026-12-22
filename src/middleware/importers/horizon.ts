import {
  HACKERNEWS_SOURCE_KIND,
  importResultSchema,
  type CredibilityTier,
  type ImportedSourceSpec,
  type ImportResult,
  type RawSignalAdapter,
} from '../raw-signal.ts'
import {
  asCredibilityTier,
  isPlainObject,
  isSafeHttpUrl,
  nonEmptyString,
  shortHash,
  slugify,
} from '../internal.ts'

/**
 * Clean-room importer for the MIT-licensed Horizon ecosystem's `config.json` /
 * `config.example.json` layout. Only the public configuration format is consumed; no
 * Horizon source code is copied.
 *
 * Sections understood: `sources.rss`, `sources.github` (releases / user_events),
 * `sources.hackernews` (top / best / min_score), `sources.reddit` (subreddits / users),
 * `sources.telegram` (channels), and `sources.twitter` (flagged for `omni-recipe`).
 */

interface ImportCtx {
  sources: ImportedSourceSpec[]
  warnings: string[]
  skipped: ImportResult['skipped']
  usedIds: Set<string>
}

const KNOWN_SECTIONS = new Set([
  'rss',
  'github',
  HACKERNEWS_SOURCE_KIND,
  'reddit',
  'telegram',
  'twitter',
])

function parseHorizonInput(input: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof input === 'string') {
    let parsed: unknown
    try {
      parsed = JSON.parse(input)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`Invalid Horizon config JSON: ${msg}`)
    }
    if (!isPlainObject(parsed)) throw new Error('Horizon config must be a JSON object')
    return parsed
  }
  if (!isPlainObject(input)) throw new Error('Horizon config must be a JSON object')
  return input
}

function toTagList(value: unknown): string[] {
  const raw: string[] = []
  const collect = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const part of v.split(',')) {
        const trimmed = part.trim()
        if (trimmed) raw.push(trimmed)
      }
    } else if (Array.isArray(v)) {
      for (const item of v) collect(item)
    }
  }
  collect(value)
  return [...new Set(raw)]
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const s = nonEmptyString(value)
    if (s) return s
  }
  return undefined
}

function nameFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || url
  } catch {
    return url
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isSectionDisabled(value: unknown): boolean {
  return isPlainObject(value) && value.enabled === false
}

function pushWarning(ctx: ImportCtx, message: string): void {
  ctx.warnings.push(message)
}

function skip(ctx: ImportCtx, label: string, reason: string): void {
  ctx.skipped.push({ label, reason })
}

function pushSource(ctx: ImportCtx, spec: ImportedSourceSpec): void {
  const base = spec.sourceId
  let id = base
  let n = 2
  while (ctx.usedIds.has(id)) {
    id = `${base}-${n}`
    n += 1
  }
  ctx.usedIds.add(id)
  ctx.sources.push(id === base ? spec : { ...spec, sourceId: id })
}

function buildSpec(fields: {
  sourceId: string
  name: string
  adapter: RawSignalAdapter
  url: string
  kind: ImportedSourceSpec['kind']
  credibilityTier?: CredibilityTier
  campTag?: string
  tags?: string[]
  pollIntervalMinutes?: number
  meta?: Record<string, unknown>
}): ImportedSourceSpec {
  const spec: ImportedSourceSpec = {
    sourceId: fields.sourceId,
    name: fields.name,
    adapter: fields.adapter,
    url: fields.url,
    kind: fields.kind,
  }
  if (fields.credibilityTier !== undefined) spec.credibilityTier = fields.credibilityTier
  if (fields.campTag !== undefined) spec.campTag = fields.campTag
  if (fields.tags && fields.tags.length > 0) spec.tags = fields.tags
  if (fields.pollIntervalMinutes !== undefined) spec.pollIntervalMinutes = fields.pollIntervalMinutes
  if (fields.meta !== undefined) spec.meta = fields.meta
  return spec
}

function titleCaseSlug(value: string, fallback: string): string {
  const base = value.replace(/\.[^.]+$/, '')
  const cleaned = base.replace(/[-_]+/g, ' ').trim()
  if (!cleaned) return fallback
  return cleaned
    .split(/\s+/)
    .map((w) => (w.length <= 3 && w === w.toLowerCase() ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

function entriesFrom(value: unknown, keys: string[]): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return [value]
  if (isPlainObject(value)) {
    for (const key of keys) {
      const v = value[key]
      if (Array.isArray(v)) return v
      if (typeof v === 'string') return [v]
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// RSS
// ---------------------------------------------------------------------------

function importRssSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.rss', 'disabled (enabled: false)')
    return
  }
  let items: unknown[]
  if (Array.isArray(value)) {
    items = value
  } else if (isPlainObject(value)) {
    const fromList = entriesFrom(value, ['feeds', 'items', 'list', 'sources'])
    if (fromList) items = fromList
    else if (typeof value.url === 'string') items = [value]
    else {
      skip(ctx, 'sources.rss', 'no feeds found')
      return
    }
  } else if (typeof value === 'string') {
    items = [value]
  } else {
    skip(ctx, 'sources.rss', 'unsupported rss section shape')
    return
  }

  for (const item of items) {
    let url: string | undefined
    let name: string | undefined
    let tags: string[] = []
    let tier: CredibilityTier | undefined
    let campTag: string | undefined
    let poll: number | undefined
    let metaExtra: Record<string, unknown> = {}

    if (typeof item === 'string') {
      url = item.trim()
    } else if (isPlainObject(item)) {
      const candidateName = firstString(item.name, item.title, item.label)
      if (item.enabled === false) {
        skip(ctx, candidateName ?? 'sources.rss entry', 'disabled (enabled: false)')
        continue
      }
      url = firstString(item.url, item.feedUrl, item.xmlUrl, item.feed, item.link)
      name = candidateName
      tags = [
        ...toTagList(item.tags),
        ...toTagList(item.category),
        ...toTagList(item.categories),
      ]
      tier = asCredibilityTier(item.credibilityTier)
      campTag = firstString(item.campTag)
      poll = positiveInt(item.pollIntervalMinutes ?? item.pollInterval)
      if (item.category !== undefined) metaExtra.category = item.category
    } else {
      skip(ctx, 'sources.rss entry', 'invalid entry shape')
      continue
    }

    if (!url) {
      skip(ctx, name ?? 'sources.rss entry', 'missing url')
      continue
    }
    if (!isSafeHttpUrl(url)) {
      skip(ctx, name ?? url, 'unsupported or unsafe URL')
      continue
    }
    const finalName = name ?? nameFromUrl(url)
    const dedupTags = [...new Set(tags)]
    const sourceId = `horizon:rss:${slugify(finalName)}:${shortHash(url, 8)}`
    pushSource(
      ctx,
      buildSpec({
        sourceId,
        name: finalName,
        adapter: 'rss',
        url,
        kind: 'rss',
        credibilityTier: tier,
        campTag,
        tags: dedupTags,
        pollIntervalMinutes: poll,
        meta: { origin: 'horizon', horizonSection: 'rss', ...metaExtra },
      }),
    )
  }
}

// ---------------------------------------------------------------------------
// GitHub (releases / user_events)
// ---------------------------------------------------------------------------

function importGithubReleaseEntry(entry: unknown, ctx: ImportCtx): void {
  let repo: string | undefined
  let name: string | undefined
  let url: string | undefined
  let tags: string[] = []
  let tier: CredibilityTier | undefined
  let campTag: string | undefined
  let poll: number | undefined

  if (typeof entry === 'string') {
    const value = entry.trim()
    if (!value) {
      skip(ctx, 'sources.github.releases entry', 'empty entry')
      return
    }
    if (/^https?:\/\//i.test(value)) {
      url = value
    } else {
      repo = value
    }
  } else if (isPlainObject(entry)) {
    const candidateName = firstString(entry.name, entry.title, entry.label)
    const candidateRepo = firstString(entry.repo, entry.repository, entry.full_name, entry.fullName, entry.slug)
    if (entry.enabled === false) {
      skip(ctx, candidateName ?? candidateRepo ?? 'sources.github.releases entry', 'disabled (enabled: false)')
      return
    }
    repo = firstString(entry.repo, entry.repository, entry.full_name, entry.fullName, entry.slug)
    if (!repo && typeof entry.url === 'string') {
      const value = entry.url.trim()
      if (!/^https?:\/\//i.test(value) && value.includes('/')) repo = value
    }
    name = candidateName
    url = firstString(entry.url, entry.feedUrl, entry.atom)
    tags = [...toTagList(entry.tags), ...toTagList(entry.category), ...toTagList(entry.categories)]
    tier = asCredibilityTier(entry.credibilityTier)
    campTag = firstString(entry.campTag)
    poll = positiveInt(entry.pollIntervalMinutes ?? entry.pollInterval)
  } else {
    skip(ctx, 'sources.github.releases entry', 'invalid entry shape')
    return
  }

  if (!url && repo) {
    const cleanRepo = repo.replace(/^\/+|\/+$/g, '')
    if (!/^[^/\s]+\/[^/\s]+$/.test(cleanRepo)) {
      skip(ctx, name ?? repo, 'invalid GitHub repository')
      return
    }
    url = `https://github.com/${cleanRepo}/releases.atom`
  } else if (!url && name) {
    // String URL entry arrives here via url; plain names without repo are invalid.
  }
  if (!url) {
    skip(ctx, name ?? repo ?? 'sources.github.releases entry', 'missing repo or url')
    return
  }
  if (!isSafeHttpUrl(url)) {
    skip(ctx, name ?? repo ?? url, 'unsupported or unsafe URL')
    return
  }

  const finalName =
    name ?? (repo ? `GitHub releases: ${repo}` : `GitHub releases: ${nameFromUrl(url)}`)
  const finalTags = [...new Set(['github', 'releases', ...tags])]
  pushSource(
    ctx,
    buildSpec({
      sourceId: `horizon:github:releases:${slugify(repo ?? finalName)}:${shortHash(url, 8)}`,
      name: finalName,
      adapter: 'rss',
      url,
      kind: 'github',
      credibilityTier: tier,
      campTag,
      tags: finalTags,
      pollIntervalMinutes: poll,
      meta: {
        origin: 'horizon',
        horizonSection: 'github',
        eventType: 'releases',
        ...(repo ? { repo } : {}),
      },
    }),
  )
}

function importGithubUserEntry(entry: unknown, ctx: ImportCtx): void {
  let user: string | undefined
  let name: string | undefined
  let url: string | undefined
  let tags: string[] = []
  let tier: CredibilityTier | undefined
  let campTag: string | undefined
  let poll: number | undefined

  if (typeof entry === 'string') {
    const value = entry.trim()
    if (!value) {
      skip(ctx, 'sources.github.user_events entry', 'empty entry')
      return
    }
    if (/^https?:\/\//i.test(value)) url = value
    else user = value.replace(/^@/, '')
  } else if (isPlainObject(entry)) {
    const candidateName = firstString(entry.name, entry.title, entry.label)
    const candidateUser = firstString(entry.user, entry.username, entry.login, entry.handle, entry.account)
    if (entry.enabled === false) {
      skip(ctx, candidateName ?? candidateUser ?? 'sources.github.user_events entry', 'disabled (enabled: false)')
      return
    }
    user = firstString(entry.user, entry.username, entry.login, entry.handle, entry.account)
    url = firstString(entry.url, entry.feedUrl, entry.atom)
    name = candidateName
    tags = [...toTagList(entry.tags), ...toTagList(entry.category), ...toTagList(entry.categories)]
    tier = asCredibilityTier(entry.credibilityTier)
    campTag = firstString(entry.campTag)
    poll = positiveInt(entry.pollIntervalMinutes ?? entry.pollInterval)
  } else {
    skip(ctx, 'sources.github.user_events entry', 'invalid entry shape')
    return
  }

  if (!url && user) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(user)) {
      skip(ctx, name ?? user, 'invalid GitHub username')
      return
    }
    url = `https://github.com/${user}.atom`
  }
  if (!url) {
    skip(ctx, name ?? user ?? 'sources.github.user_events entry', 'missing user or url')
    return
  }
  if (!isSafeHttpUrl(url)) {
    skip(ctx, name ?? user ?? url, 'unsupported or unsafe URL')
    return
  }

  const finalName = name ?? (user ? `GitHub activity: ${user}` : `GitHub activity: ${nameFromUrl(url)}`)
  const finalTags = [...new Set(['github', 'user_events', ...tags])]
  pushSource(
    ctx,
    buildSpec({
      sourceId: `horizon:github:user-events:${slugify(user ?? finalName)}:${shortHash(url, 8)}`,
      name: finalName,
      adapter: 'rss',
      url,
      kind: 'github',
      credibilityTier: tier,
      campTag,
      tags: finalTags,
      pollIntervalMinutes: poll,
      meta: {
        origin: 'horizon',
        horizonSection: 'github',
        eventType: 'user_events',
        ...(user ? { user } : {}),
      },
    }),
  )
}

function importGithubSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.github', 'disabled (enabled: false)')
    return
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isPlainObject(entry)) {
        const kind = firstString(entry.type, entry.kind, entry.eventType)?.toLowerCase()
        if (kind && (kind === 'user_events' || kind === 'user-events' || kind === 'events')) {
          importGithubUserEntry(entry, ctx)
        } else {
          importGithubReleaseEntry(entry, ctx)
        }
      } else {
        importGithubReleaseEntry(entry, ctx)
      }
    }
    return
  }

  if (isPlainObject(value)) {
    let foundSection = false

    if (value.releases !== undefined) {
      foundSection = true
      const releases = entriesFrom(value.releases, ['repos', 'items', 'list']) ?? [value.releases]
      for (const entry of releases) importGithubReleaseEntry(entry, ctx)
    } else if (value.repos !== undefined) {
      foundSection = true
      const releases = entriesFrom(value.repos, ['items', 'list']) ?? [value.repos]
      for (const entry of releases) importGithubReleaseEntry(entry, ctx)
    }

    if (value.user_events !== undefined) {
      foundSection = true
      const users = entriesFrom(value.user_events, ['users', 'items', 'list']) ?? [value.user_events]
      for (const entry of users) importGithubUserEntry(entry, ctx)
    } else if (value.users !== undefined) {
      foundSection = true
      const users = entriesFrom(value.users, ['items', 'list']) ?? [value.users]
      for (const entry of users) importGithubUserEntry(entry, ctx)
    }

    if (!foundSection) {
      if (value.repo !== undefined || value.repository !== undefined || value.url !== undefined) {
        importGithubReleaseEntry(value, ctx)
      } else if (value.user !== undefined || value.username !== undefined) {
        importGithubUserEntry(value, ctx)
      } else if (value.releases === undefined && value.repos === undefined) {
        skip(ctx, 'sources.github', 'no releases or user_events configured')
      }
    }
    return
  }

  if (typeof value === 'string') {
    importGithubReleaseEntry(value, ctx)
    return
  }

  skip(ctx, 'sources.github', 'unsupported github section shape')
}

// ---------------------------------------------------------------------------
// Hacker News (top / best / min_score)
// ---------------------------------------------------------------------------

const HN_DEFAULT_BASE = 'https://hacker-news.firebaseio.com/v0'

function importHackerNewsFeed(
  list: 'top' | 'best',
  opts: {
    enabled?: boolean
    minScore?: number
    limit?: number
    url?: string
    name?: string
    tags?: string[]
    credibilityTier?: CredibilityTier
    campTag?: string
    pollIntervalMinutes?: number
  },
  ctx: ImportCtx,
): void {
  if (opts.enabled === false) {
    skip(ctx, `sources.hackernews.${list}`, 'disabled (enabled: false)')
    return
  }
  const url = opts.url ?? `${HN_DEFAULT_BASE}/${list}stories.json`
  if (!isSafeHttpUrl(url)) {
    skip(ctx, opts.name ?? `sources.hackernews.${list}`, 'unsupported or unsafe URL')
    return
  }
  const name = opts.name ?? (list === 'top' ? 'Hacker News (Top)' : 'Hacker News (Best)')
  const tags = [...new Set([HACKERNEWS_SOURCE_KIND, list, ...(opts.tags ?? [])])]
  pushSource(
    ctx,
    buildSpec({
      sourceId: `horizon:hackernews:${list}`,
      name,
      adapter: 'api',
      url,
      kind: HACKERNEWS_SOURCE_KIND,
      credibilityTier: opts.credibilityTier,
      campTag: opts.campTag,
      tags,
      pollIntervalMinutes: opts.pollIntervalMinutes,
      meta: {
        origin: 'horizon',
        horizonSection: HACKERNEWS_SOURCE_KIND,
        list,
        ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    }),
  )
}

function hackerNewsListOptions(
  listValue: unknown,
  inherited: { minScore?: number; limit?: number; url?: string; tags?: string[] },
): {
  enabled?: boolean
  minScore?: number
  limit?: number
  url?: string
  name?: string
  tags?: string[]
} {
  if (isPlainObject(listValue)) {
    return {
      enabled: listValue.enabled === false ? false : undefined,
      minScore: finiteNumber(listValue.min_score ?? listValue.minScore) ?? inherited.minScore,
      limit:
        positiveInt(
          listValue.limit ?? listValue.top_n ?? listValue.topN ?? listValue.fetch_limit ?? listValue.count,
        ) ?? inherited.limit,
      url: firstString(listValue.url, listValue.endpoint) ?? inherited.url,
      name: firstString(listValue.name, listValue.title),
      tags: [...(inherited.tags ?? []), ...toTagList(listValue.tags)],
    }
  }
  if (typeof listValue === 'number' && Number.isFinite(listValue)) {
    return { minScore: inherited.minScore, limit: positiveInt(listValue) ?? inherited.limit, url: inherited.url, tags: inherited.tags }
  }
  if (listValue === false) return { enabled: false }
  if (listValue === true || listValue === undefined) {
    return { minScore: inherited.minScore, limit: inherited.limit, url: inherited.url, tags: inherited.tags }
  }
  if (typeof listValue === 'string') {
    return { minScore: inherited.minScore, limit: inherited.limit, url: inherited.url, tags: inherited.tags }
  }
  return { enabled: false }
}

function importHackernewsSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.hackernews', 'disabled (enabled: false)')
    return
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string') {
        const list = entry.trim().toLowerCase()
        if (list === 'top' || list === 'best') {
          importHackerNewsFeed(list, {}, ctx)
        } else {
          skip(ctx, `sources.hackernews[${entry}]`, 'unsupported hackernews list')
        }
      } else if (isPlainObject(entry)) {
        const listRaw = firstString(entry.list, entry.type, entry.feed, entry.kind, entry.source)?.toLowerCase()
        const list = listRaw === 'best' ? 'best' : listRaw === 'top' ? 'top' : undefined
        if (!list) {
          skip(
            ctx,
            firstString(entry.name, entry.title) ?? 'sources.hackernews entry',
            'unsupported hackernews list',
          )
          continue
        }
        const opts = hackerNewsListOptions(entry, {
          minScore: finiteNumber(entry.min_score ?? entry.minScore),
          limit: positiveInt(entry.limit ?? entry.top_n ?? entry.topN ?? entry.fetch_limit),
          tags: toTagList(entry.tags),
        })
        importHackerNewsFeed(list, opts, ctx)
      } else {
        skip(ctx, 'sources.hackernews entry', 'invalid entry shape')
      }
    }
    return
  }

  if (value === true) {
    importHackerNewsFeed('top', {}, ctx)
    importHackerNewsFeed('best', {}, ctx)
    return
  }
  if (typeof value === 'string') {
    const list = value.trim().toLowerCase()
    if (list === 'top' || list === 'best') importHackerNewsFeed(list, {}, ctx)
    else skip(ctx, 'sources.hackernews', 'unsupported hackernews list')
    return
  }
  if (!isPlainObject(value)) {
    skip(ctx, 'sources.hackernews', 'unsupported hackernews section shape')
    return
  }

  const minScore = finiteNumber(value.min_score ?? value.minScore)
  const limit = positiveInt(value.limit ?? value.top_n ?? value.topN ?? value.fetch_limit)
  const inheritedUrl = firstString(value.url, value.endpoint)
  const inheritedTags = toTagList(value.tags)

  const listed = entriesFrom(value, ['lists', 'feeds', 'items'])
  if (listed) {
    for (const entry of listed) {
      const listRaw =
        typeof entry === 'string'
          ? entry.toLowerCase()
          : firstString(
              isPlainObject(entry) ? entry.list : undefined,
              isPlainObject(entry) ? entry.type : undefined,
              isPlainObject(entry) ? entry.feed : undefined,
            )?.toLowerCase()
      const list = listRaw === 'best' ? 'best' : listRaw === 'top' ? 'top' : undefined
      if (!list) {
        skip(ctx, 'sources.hackernews entry', 'unsupported hackernews list')
        continue
      }
      const opts = hackerNewsListOptions(entry, { minScore, limit, url: inheritedUrl, tags: inheritedTags })
      importHackerNewsFeed(list, opts, ctx)
    }
    return
  }

  const hasTop = Object.prototype.hasOwnProperty.call(value, 'top')
  const hasBest = Object.prototype.hasOwnProperty.call(value, 'best')
  const tags = [...inheritedTags, ...toTagList(value.categories)]

  if (!hasTop && !hasBest) {
    // A configured section with only min_score / limits enables both default lists.
    importHackerNewsFeed(
      'top',
      { minScore, limit, url: inheritedUrl, tags, credibilityTier: asCredibilityTier(value.credibilityTier), campTag: firstString(value.campTag), pollIntervalMinutes: positiveInt(value.pollIntervalMinutes ?? value.pollInterval) },
      ctx,
    )
    importHackerNewsFeed(
      'best',
      { minScore, limit, url: inheritedUrl, tags, credibilityTier: asCredibilityTier(value.credibilityTier), campTag: firstString(value.campTag), pollIntervalMinutes: positiveInt(value.pollIntervalMinutes ?? value.pollInterval) },
      ctx,
    )
    return
  }

  if (hasTop) {
    const opts = hackerNewsListOptions(value.top, { minScore, limit, url: inheritedUrl, tags })
    importHackerNewsFeed(
      'top',
      {
        ...opts,
        credibilityTier: asCredibilityTier(value.credibilityTier),
        campTag: firstString(value.campTag),
        pollIntervalMinutes: positiveInt(value.pollIntervalMinutes ?? value.pollInterval),
      },
      ctx,
    )
  }
  if (hasBest) {
    const opts = hackerNewsListOptions(value.best, { minScore, limit, url: inheritedUrl, tags })
    importHackerNewsFeed(
      'best',
      {
        ...opts,
        credibilityTier: asCredibilityTier(value.credibilityTier),
        campTag: firstString(value.campTag),
        pollIntervalMinutes: positiveInt(value.pollIntervalMinutes ?? value.pollInterval),
      },
      ctx,
    )
  }
}

// ---------------------------------------------------------------------------
// Reddit (subreddits / users)
// ---------------------------------------------------------------------------

function redditHandleFromUrl(url: string): { kind: 'subreddit' | 'user'; handle: string } | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments.length >= 2) {
      const kindPart = segments[0].toLowerCase()
      if (kindPart === 'r') return { kind: 'subreddit', handle: segments[1] }
      if (kindPart === 'u' || kindPart === 'user' || kindPart === 'users') {
        return { kind: 'user', handle: segments[1] }
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function cleanRedditHandle(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\/[^/]+\/(?:r|u|user|users)\//i, '')
    .replace(/^\/?(?:r|u|user|users)\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '')
    .trim()
}

function importRedditEntry(
  entry: unknown,
  kindHint: 'subreddit' | 'user' | undefined,
  ctx: ImportCtx,
): void {
  let kind: 'subreddit' | 'user' | undefined = kindHint
  let handle: string | undefined
  let name: string | undefined
  let url: string | undefined
  let tags: string[] = []
  let tier: CredibilityTier | undefined
  let campTag: string | undefined
  let poll: number | undefined

  if (typeof entry === 'string') {
    const value = entry.trim()
    if (!value) {
      skip(ctx, 'sources.reddit entry', 'empty entry')
      return
    }
    if (/^https?:\/\//i.test(value)) {
      const parsed = redditHandleFromUrl(value)
      if (!parsed) {
        skip(ctx, value, 'unsupported Reddit URL')
        return
      }
      kind = parsed.kind
      handle = parsed.handle
      url = value
    } else {
      const lower = value.toLowerCase()
      if (lower.startsWith('u/') || lower.startsWith('user/') || lower.startsWith('/u/')) {
        kind = kindHint ?? 'user'
      }
      handle = cleanRedditHandle(value)
    }
  } else if (isPlainObject(entry)) {
    const rawName = firstString(entry.name, entry.title, entry.label)
    if (entry.enabled === false) {
      skip(ctx, rawName ?? 'sources.reddit entry', 'disabled (enabled: false)')
      return
    }
    const sub = firstString(entry.subreddit, entry.sub)
    const user = firstString(entry.user, entry.username, entry.handle)
    const entryUrl = firstString(entry.url, entry.feedUrl)
    if (isSafeHttpUrl(entryUrl ?? '')) {
      const parsed = redditHandleFromUrl(entryUrl as string)
      if (parsed) {
        kind = entryUrl ? parsed.kind : kind
        if (!kind) kind = parsed.kind
        if (!sub && !user) handle = parsed.handle
        url = entryUrl
      }
    }
    if (sub) {
      kind = 'subreddit'
      handle = cleanRedditHandle(sub)
    } else if (user) {
      kind = 'user'
      handle = cleanRedditHandle(user)
    }
    name = rawName
    tags = [...toTagList(entry.tags), ...toTagList(entry.category), ...toTagList(entry.categories)]
    tier = asCredibilityTier(entry.credibilityTier)
    campTag = firstString(entry.campTag)
    poll = positiveInt(entry.pollIntervalMinutes ?? entry.pollInterval)
  } else {
    skip(ctx, 'sources.reddit entry', 'invalid entry shape')
    return
  }

  if (!kind && handle) {
    const lower = handle.toLowerCase()
    kind = lower.startsWith('u/') || lower.startsWith('user/') ? 'user' : (kindHint ?? 'subreddit')
  }
  if (handle) handle = cleanRedditHandle(handle)
  if (!kind || !handle || !/^[A-Za-z0-9_]{1,32}$/.test(handle)) {
    if (!url) {
      skip(ctx, name ?? handle ?? 'sources.reddit entry', 'missing or invalid subreddit/user')
      return
    }
  }

  if (!url && kind && handle) {
    url =
      kind === 'subreddit'
        ? `https://www.reddit.com/r/${handle}/.rss`
        : `https://www.reddit.com/user/${handle}/.rss`
  }
  if (!url) {
    skip(ctx, name ?? handle ?? 'sources.reddit entry', 'missing Reddit target')
    return
  }
  if (!isSafeHttpUrl(url)) {
    skip(ctx, name ?? handle ?? url, 'unsupported or unsafe URL')
    return
  }

  const finalKind: 'subreddit' | 'user' = kind === 'user' ? 'user' : 'subreddit'
  const finalHandle = handle ?? 'unknown'
  const finalName =
    name ??
    (finalKind === 'subreddit' ? `r/${finalHandle}` : `u/${finalHandle}`)
  const pathTag = finalKind === 'subreddit' ? `r/${finalHandle}` : `u/${finalHandle}`
  const finalTags = [...new Set(['reddit', pathTag, ...tags])]
  pushSource(
    ctx,
    buildSpec({
      sourceId: `horizon:reddit:${finalKind === 'subreddit' ? 'r' : 'u'}:${slugify(finalHandle)}:${shortHash(url, 8)}`,
      name: finalName,
      adapter: 'rss',
      url,
      kind: 'reddit',
      credibilityTier: tier,
      campTag,
      tags: finalTags,
      pollIntervalMinutes: poll,
      meta: {
        origin: 'horizon',
        horizonSection: 'reddit',
        targetType: finalKind,
        [finalKind]: finalHandle,
      },
    }),
  )
}

function importRedditSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.reddit', 'disabled (enabled: false)')
    return
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      let hint: 'subreddit' | 'user' | undefined
      if (isPlainObject(entry) && firstString(entry.user, entry.username)) hint = 'user'
      else if (typeof entry === 'string') {
        const lower = entry.trim().toLowerCase()
        if (lower.startsWith('u/') || lower.startsWith('user/') || lower.startsWith('/u/')) {
          hint = 'user'
        }
      }
      importRedditEntry(entry, hint, ctx)
    }
    return
  }

  if (isPlainObject(value)) {
    let found = false
    if (value.subreddits !== undefined) {
      found = true
      const subs = entriesFrom(value.subreddits, ['items', 'list']) ?? [value.subreddits]
      for (const entry of subs) importRedditEntry(entry, 'subreddit', ctx)
    }
    if (value.subreddit !== undefined) {
      found = true
      for (const entry of [value.subreddit]) importRedditEntry(entry, 'subreddit', ctx)
    }
    if (value.users !== undefined) {
      found = true
      const users = entriesFrom(value.users, ['items', 'list']) ?? [value.users]
      for (const entry of users) importRedditEntry(entry, 'user', ctx)
    }
    if (value.user !== undefined) {
      found = true
      for (const entry of [value.user]) importRedditEntry(entry, 'user', ctx)
    }
    if (!found) skip(ctx, 'sources.reddit', 'no subreddits or users configured')
    return
  }

  if (typeof value === 'string') {
    importRedditEntry(value, undefined, ctx)
    return
  }

  skip(ctx, 'sources.reddit', 'unsupported reddit section shape')
}

// ---------------------------------------------------------------------------
// Telegram (channels)
// ---------------------------------------------------------------------------

function cleanTelegramChannel(value: string): string {
  let cleaned = value.trim()
  cleaned = cleaned.replace(/^https?:\/\/t\.me\/(?:s\/)?/i, '')
  cleaned = cleaned.replace(/^@/, '')
  cleaned = cleaned.replace(/\/.*$/, '')
  return cleaned.trim()
}

function telegramHandleFromUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (!/^(?:www\.)?t\.me$/i.test(parsed.hostname)) return undefined
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (segments[0] === 's') return segments[1]
    return segments[0]
  } catch {
    return undefined
  }
}

function importTelegramEntry(entry: unknown, ctx: ImportCtx): void {
  let channel: string | undefined
  let name: string | undefined
  let url: string | undefined
  let tags: string[] = []
  let tier: CredibilityTier | undefined
  let campTag: string | undefined
  let poll: number | undefined

  if (typeof entry === 'string') {
    const value = entry.trim()
    if (!value) {
      skip(ctx, 'sources.telegram entry', 'empty entry')
      return
    }
    if (/^https?:\/\//i.test(value)) {
      url = value
      channel = telegramHandleFromUrl(value)
    } else {
      channel = cleanTelegramChannel(value)
    }
  } else if (isPlainObject(entry)) {
    const candidateName = firstString(entry.name, entry.title, entry.label)
    if (entry.enabled === false) {
      skip(ctx, candidateName ?? 'sources.telegram entry', 'disabled (enabled: false)')
      return
    }
    url = firstString(entry.url, entry.feedUrl, entry.link)
    channel = firstString(entry.channel, entry.username, entry.handle, entry.id)
    if (!channel && url) channel = telegramHandleFromUrl(url)
    name = candidateName
    tags = [...toTagList(entry.tags), ...toTagList(entry.category), ...toTagList(entry.categories)]
    tier = asCredibilityTier(entry.credibilityTier)
    campTag = firstString(entry.campTag)
    poll = positiveInt(entry.pollIntervalMinutes ?? entry.pollInterval)
  } else {
    skip(ctx, 'sources.telegram entry', 'invalid entry shape')
    return
  }

  if (channel) channel = cleanTelegramChannel(channel)
  if (channel && !/^[A-Za-z0-9_]{1,64}$/.test(channel)) {
    skip(ctx, name ?? channel, 'invalid Telegram channel')
    return
  }
  if (!url && channel) url = `https://t.me/s/${channel}`
  if (!url) {
    skip(ctx, name ?? channel ?? 'sources.telegram entry', 'missing channel or url')
    return
  }
  if (!isSafeHttpUrl(url)) {
    skip(ctx, name ?? channel ?? url, 'unsupported or unsafe URL')
    return
  }

  const finalChannel = channel ?? nameFromUrl(url)
  const finalName = name ?? `Telegram @${finalChannel}`
  const finalTags = [...new Set(['telegram', `@${finalChannel}`, ...tags])]
  pushSource(
    ctx,
    buildSpec({
      sourceId: `horizon:telegram:${slugify(finalChannel)}:${shortHash(url, 8)}`,
      name: finalName,
      adapter: 'api',
      url,
      kind: 'telegram',
      credibilityTier: tier,
      campTag,
      tags: finalTags,
      pollIntervalMinutes: poll,
      meta: {
        origin: 'horizon',
        horizonSection: 'telegram',
        channel: finalChannel,
        protocol: 'public-web-preview',
      },
    }),
  )
}

function importTelegramSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.telegram', 'disabled (enabled: false)')
    return
  }
  let items: unknown[]
  if (Array.isArray(value)) {
    items = value
  } else if (isPlainObject(value)) {
    const fromList = entriesFrom(value, ['channels', 'items', 'list', 'sources'])
    if (fromList) items = fromList
    else if (firstString(value.channel, value.username, value.url)) items = [value]
    else {
      skip(ctx, 'sources.telegram', 'no channels configured')
      return
    }
  } else if (typeof value === 'string') {
    items = [value]
  } else {
    skip(ctx, 'sources.telegram', 'unsupported telegram section shape')
    return
  }
  for (const entry of items) importTelegramEntry(entry, ctx)
}

// ---------------------------------------------------------------------------
// Twitter (requires authenticated omni-recipe channel)
// ---------------------------------------------------------------------------

function importTwitterSection(value: unknown, ctx: ImportCtx): void {
  if (isSectionDisabled(value)) {
    skip(ctx, 'sources.twitter', 'disabled (enabled: false)')
    return
  }

  let entries: unknown[] = []
  if (Array.isArray(value)) {
    entries = value
  } else if (typeof value === 'string') {
    entries = [value]
  } else if (isPlainObject(value)) {
    const fromList = entriesFrom(value, ['users', 'accounts', 'handles', 'items', 'list', 'sources'])
    entries = fromList ?? []
  }

  if (entries.length === 0) {
    pushWarning(
      ctx,
      'Horizon twitter source requires an authenticated omni-recipe channel; skipped instead of unauthenticated scraping',
    )
    skip(ctx, 'sources.twitter', 'requires omni-recipe authenticated channel')
    return
  }

  for (const entry of entries) {
    let label: string
    let disabled = false
    if (typeof entry === 'string') {
      const handle = entry.trim().replace(/^@/, '')
      label = handle ? `@${handle}` : 'sources.twitter entry'
    } else if (isPlainObject(entry)) {
      const handle = firstString(entry.user, entry.username, entry.handle, entry.account)
      label = firstString(entry.name, entry.title, entry.label) ?? (handle ? `@${handle.replace(/^@/, '')}` : 'sources.twitter entry')
      disabled = entry.enabled === false
    } else {
      label = 'sources.twitter entry'
    }
    if (disabled) {
      skip(ctx, label, 'disabled (enabled: false)')
      continue
    }
    pushWarning(
      ctx,
      `Horizon twitter source "${label}" requires an authenticated omni-recipe channel; skipped instead of unauthenticated scraping`,
    )
    skip(ctx, label, 'requires omni-recipe authenticated channel')
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function importHorizonConfig(input: string | Record<string, unknown>): ImportResult {
  const root = parseHorizonInput(input)
  let sources: Record<string, unknown> | undefined
  if (isPlainObject(root.sources)) {
    sources = root.sources
  } else if (
    root.sources === undefined &&
    Object.keys(root).some((key) => KNOWN_SECTIONS.has(key))
  ) {
    // Be forgiving when callers pass the `sources` object directly.
    sources = root
  }
  if (!sources) throw new Error('Invalid Horizon config: missing "sources" object')

  const ctx: ImportCtx = {
    sources: [],
    warnings: [],
    skipped: [],
    usedIds: new Set(),
  }

  for (const [section, value] of Object.entries(sources)) {
    if (value === undefined) continue
    switch (section) {
      case 'rss':
        importRssSection(value, ctx)
        break
      case 'github':
        importGithubSection(value, ctx)
        break
      case HACKERNEWS_SOURCE_KIND:
        importHackernewsSection(value, ctx)
        break
      case 'reddit':
        importRedditSection(value, ctx)
        break
      case 'telegram':
        importTelegramSection(value, ctx)
        break
      case 'twitter':
        importTwitterSection(value, ctx)
        break
      default:
        pushWarning(ctx, `Horizon source type "${section}" is not supported; skipped`)
        skip(ctx, `sources.${section}`, 'unsupported source type')
        break
    }
  }

  return importResultSchema.parse({
    format: 'horizon',
    sources: ctx.sources,
    warnings: ctx.warnings,
    skipped: ctx.skipped,
  })
}
