/**
 * Minimal RSS 2.0 + Atom feed parser — just enough structure to turn a feed document
 * into raw items with a STABLE per-entry identity.
 *
 * Why hand-rolled and not a dependency: the fields that matter for a timeline source are
 * five per entry (id, link, title, published date, body) plus the channel title. A focused
 * parser over those is ~150 lines and fully covered by fixture tests; a general XML
 * toolchain buys nothing here and drags a runtime dep into every install.
 *
 * Identity is the whole point of this adapter: items carry the FEED's own guid/id (falling
 * back to the entry link), never the feed URL — so a new entry in an already-subscribed
 * feed produces a new item (a page-address identity would make every re-harvest a dedup
 * no-op; see the stream-pipeline test for that failure mode).
 */

export interface FeedEnclosure {
  /** the playable audio URL (the podcast's origin track). */
  url: string
  /** declared MIME type, e.g. `audio/mpeg`. */
  type?: string
  /** declared byte length, when the feed reports one. */
  length?: number
}

export interface FeedEntry {
  /** The feed's own per-entry identity: RSS <guid> or Atom <id>; falls back to the link. */
  guid: string
  link?: string
  title?: string
  /** Best-effort entry body (html or text as the feed ships it) — feeds makeStreamItem's `description`. */
  description?: string
  /** RSS <pubDate> or Atom <published>/<updated>, verbatim (makeStreamItem parses it). */
  pubDate?: string
  author?: string
  /** Optional RSS <comments> discussion thread URL (used by L2 aggregator penetration). */
  comments?: string
  /** Podcast episodes carry the audio track in an enclosure. Only AUDIO enclosures are surfaced
   *  (RSS <enclosure>, RSS <media:content>, Atom <link rel="enclosure">), so a plain article feed
   *  keeps the exact item shape it had before this field existed. */
  enclosure?: FeedEnclosure
  /** <itunes:duration> verbatim — the normalizer accepts HH:MM:SS, MM:SS and plain seconds. */
  itunesDuration?: string
  /** <itunes:image href="…"> — the episode cover, when the feed provides one. */
  itunesImage?: string
}

export interface ParsedFeed {
  title?: string
  items: FeedEntry[]
}

const ENTITIES: Record<string, string> = {
  lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENTITIES[name] ?? m)
}

/** Pre-compiled per-tag matchers so large feeds don't recompile 13+ regexes per item. */
const TAG_REGEX_CACHE = new Map<string, RegExp>()

function tagRegex(tag: string): RegExp {
  let re = TAG_REGEX_CACHE.get(tag)
  if (!re) {
    re = new RegExp(
      `<(?:[A-Za-z_][\\w.-]*:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${tag}\\s*>`,
      'i',
    )
    TAG_REGEX_CACHE.set(tag, re)
  }
  return re
}

const CDATA_TOKEN_RE = /\u0000CDATA_(\d+)\u0000/g

/**
 * Replace `<![CDATA[...]]>` payloads with tiny placeholders so outer RSS metadata matchers
 * scan a ~500-byte skeleton instead of 100KB+ HTML article bodies (and HTML tags inside CDATA
 * such as `<title>` / `<image>` / `<link>` never hijack outer RSS fields).
 */
function maskCdata(block: string): { masked: string; slots: string[] } {
  if (!block.includes('<![CDATA[')) return { masked: block, slots: [] }
  const slots: string[] = []
  const masked = block.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, innerText: string) => {
    const idx = slots.length
    slots.push(innerText)
    return `\u0000CDATA_${idx}\u0000`
  })
  return { masked, slots }
}

/** Inner text of a tag: CDATA sections verbatim, otherwise XML-escaped text decoded. */
function inner(maskedBlock: string, tag: string, cdataSlots: readonly string[]): string | undefined {
  // Match the tag by STRICT local name (any namespace prefix, but the name itself must be
  // exact): a suffix match would read <subtitle> for `title` and <guid> for `id` — both real
  // shapes in hybrid feeds. First occurrence wins.
  const m = maskedBlock.match(tagRegex(tag))
  if (!m) return undefined
  const raw = m[1]
  if (cdataSlots.length > 0 && raw.includes('\u0000CDATA_')) {
    return raw.replace(CDATA_TOKEN_RE, (_, idx: string) => cdataSlots[Number(idx)] ?? '').trim()
  }
  return decodeEntities(raw.replace(/<[^>]+>/g, '').trim())
}

/** Atom entries carry the link in an attribute: <link rel="alternate" href="…">.
 *  Prefer rel=alternate / no rel; skip rel=self (the feed itself) and rel=enclosure. */
function atomLink(block: string): string | undefined {
  const re = /<link\b([^>]*)\/?>/g
  let best: string | undefined
  for (const m of block.matchAll(re)) {
    const attrs = m[1] ?? ''
    const rel = attrs.match(/\brel=["']([^"']*)["']/i)?.[1] ?? ''
    const href = attrs.match(/\bhref=["']([^"']*)["']/i)?.[1]
    if (!href) continue
    if (rel === 'self' || rel === 'enclosure') continue
    if (rel === 'alternate' || rel === '') return href
    best ??= href
  }
  return best
}

const FIRST_ENTRY_RE = /<(?:[\w-]+:)?(?:item|entry)\b/i
const BLOCK_SPLIT = /<(?:[\w-]+:)?(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?(?:item|entry)\s*>/gi

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|wav|flac|opus)(\?|#|$)/i

/** One attribute of an already-matched tag's attribute text (`<tag a="b"/>` → m[1]). */
function attr(attrs: string, name: string): string | undefined {
  const m = attrs.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i'))
  return m?.[1]
}

/** Explicit MIME wins over the URL suffix; a type-less enclosure falls back to the extension
 *  (many podcast hosts publish `audio/mpeg`, but a few ship `.mp3` without a type). */
function isAudioEnclosure(url: string, type: string | undefined): boolean {
  if (type) return type.toLowerCase().startsWith('audio/')
  return AUDIO_EXT.test(url)
}

/**
 * The entry's audio enclosure, if it has one. Three shapes are in the wild:
 *  - RSS  `<enclosure url="…" type="audio/mpeg" length="…"/>`
 *  - RSS  `<media:content url="…" type="audio/mpeg" …/>` (Media RSS)
 *  - Atom `<link rel="enclosure" href="…" type="audio/mpeg" …/>`
 * Only the audio one is returned: an article feed's image/video enclosure must not change the
 * raw item shape the normalizer sees.
 */
function audioEnclosureOf(block: string): FeedEnclosure | undefined {
  const candidates: Array<{ url: string; type?: string; length?: string }> = []
  const collect = (attrs: string, urlAttr: string) => {
    const url = attr(attrs, urlAttr)
    if (url) candidates.push({ url, type: attr(attrs, 'type'), length: attr(attrs, 'length') })
  }
  // RSS <enclosure> and Media RSS <media:content> — both carry url/type/length attributes.
  for (const m of block.matchAll(/<(?:[A-Za-z_][\w.-]*:)?enclosure\b([^>]*?)\/?>/gi)) collect(m[1] ?? '', 'url')
  for (const m of block.matchAll(/<(?:[A-Za-z_][\w.-]*:)?content\b([^>]*?)\/?>/gi)) collect(m[1] ?? '', 'url')
  // Atom <link rel="enclosure" href="…"> (rel is explicit; alternate/self were already skipped).
  for (const m of block.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    const attrs = m[1] ?? ''
    if ((attr(attrs, 'rel') ?? '').toLowerCase() !== 'enclosure') continue
    collect(attrs, 'href')
  }
  const audio = candidates.find((c) => isAudioEnclosure(c.url, c.type))
  if (!audio) return undefined
  const length = audio.length && /^\d+$/.test(audio.length) ? Number(audio.length) : undefined
  return { url: audio.url, ...(audio.type ? { type: audio.type } : {}), ...(length != null ? { length } : {}) }
}

/** <itunes:image href="…"/> — Podcasting 2.0 / iTunes episode artwork. */
function itunesImageOf(block: string): string | undefined {
  for (const m of block.matchAll(/<(?:[A-Za-z_][\w.-]*:)?image\b([^>]*?)\/?>/gi)) {
    const href = attr(m[1] ?? '', 'href')
    if (href) return href
  }
  return undefined
}

export interface ParseFeedOptions {
  /** Optional cap on parsed entries; stops scanning as soon as `limit` valid items are collected. */
  limit?: number
}

export function parseFeed(xml: string, opts?: ParseFeedOptions): ParsedFeed {
  const body = xml.replace(/<\?xml[\s\S]*?\?>/, '').replace(/<!--[\s\S]*?-->/g, '')
  const firstEntryIdx = body.search(FIRST_ENTRY_RE)
  const beforeItems = firstEntryIdx >= 0 ? body.slice(0, firstEntryIdx) : body
  const isAtom = /<feed[\s>]/i.test(beforeItems)
  const limit = opts?.limit && opts.limit > 0 ? Math.floor(opts.limit) : undefined
  const items: FeedEntry[] = []
  for (const m of body.matchAll(BLOCK_SPLIT)) {
    const { masked, slots } = maskCdata(m[1])
    const guid = (isAtom ? inner(masked, 'id', slots) : inner(masked, 'guid', slots)) ?? atomLink(masked) ?? inner(masked, 'link', slots)
    if (!guid) continue // no identity, no item — a dedup-less re-harvest is worse than a gap
    const link = isAtom ? (atomLink(masked) ?? inner(masked, 'link', slots)) : inner(masked, 'link', slots)
    const entryTitle = inner(masked, 'title', slots)
    const enclosure = audioEnclosureOf(masked)
    const itunesDuration = inner(masked, 'duration', slots)
    const itunesImage = itunesImageOf(masked)
    const comments = inner(masked, 'comments', slots)
    items.push({
      guid,
      ...(link ? { link } : {}),
      ...(entryTitle ? { title: entryTitle } : {}),
      // content:encoded (RSS, namespaced) wins — it is the full body; description is the teaser.
      description:
        inner(masked, 'encoded', slots) ??
        inner(masked, 'content', slots) ??
        inner(masked, 'summary', slots) ??
        inner(masked, 'description', slots),
      pubDate:
        inner(masked, 'pubDate', slots) ??
        inner(masked, 'published', slots) ??
        inner(masked, 'updated', slots) ??
        inner(masked, 'date', slots),
      // <dc:creator> is standard in Medium/WordPress RSS 2.0 feeds where <author> is omitted.
      author: inner(masked, 'author', slots) ?? inner(masked, 'creator', slots) ?? inner(masked, 'name', slots),
      ...(comments ? { comments } : {}),
      ...(enclosure ? { enclosure } : {}),
      ...(itunesDuration ? { itunesDuration } : {}),
      ...(itunesImage ? { itunesImage } : {}),
    })
    if (limit !== undefined && items.length >= limit) break
  }
  // Channel title: first <title> that is not inside an item/entry block.
  const header = maskCdata(beforeItems)
  const title = inner(header.masked, 'title', header.slots)
  return { ...(title ? { title } : {}), items }
}
