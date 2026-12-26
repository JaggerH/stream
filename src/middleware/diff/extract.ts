import { safeFetchResponse } from '../../adapters/safe-fetch.ts'
import { isPlainObject, nonEmptyString } from '../internal.ts'
import { evaluateJsonPath, normalizeJsonPath } from './jsonpath.ts'

export type CatalogExtractMode =
  | 'json'
  | 'html-next-data'
  | 'html-attr-json'
  | 'html-regex-json'
  | 'html-href-slugs'
  | 'framer-search-index'

export type CatalogNormalizeKeyMode = 'exact' | 'lower' | 'alnum'

export interface CatalogExtractConfig {
  extractMode?: CatalogExtractMode
  itemsPath?: string
  jsonPath?: string
  idField?: string
  attrName?: string
  itemRegex?: string
  hrefPrefix?: string
  pathPrefix?: string
  titleSuffixRegex?: string
  normalizeKey?: CatalogNormalizeKeyMode
  excludeValues?: string[]
  urlTemplate?: string
  publishedField?: string
  summaryField?: string
}

export interface CatalogExtractRuntime {
  baseUrl: string
  fetchText?: (url: string) => Promise<string | null>
  fetchResponse?: typeof safeFetchResponse
  userAgent?: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

export interface CatalogExtractOutput {
  records: unknown[]
  perRecordJsonPath?: string
}

export const CATALOG_EXTRACT_MODES: readonly CatalogExtractMode[] = [
  'json',
  'html-next-data',
  'html-attr-json',
  'html-regex-json',
  'html-href-slugs',
  'framer-search-index',
]

export const CATALOG_NORMALIZE_KEY_MODES: readonly CatalogNormalizeKeyMode[] = [
  'exact',
  'lower',
  'alnum',
]

const NAMED_HTML_ENTITIES: Record<string, string> = {
  quot: '"',
  amp: '&',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
}

/** Decode standard HTML named and numeric character references. */
export function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (named) {
      const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()]
      if (mapped !== undefined) return mapped
    }
    return full
  })
}

/** Normalize a snapshot identity key according to `exact`, `lower`, or `alnum`. */
export function normalizeCatalogKey(
  raw: string,
  mode: CatalogNormalizeKeyMode = 'exact',
): string {
  const trimmed = raw.trim()
  if (!trimmed || mode === 'exact') return trimmed
  if (mode === 'lower') return trimmed.toLowerCase()
  const cleaned = trimmed
    .replace(/[\s*†‡•·.,;:!?]+$/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
  return cleaned || trimmed.toLowerCase()
}

/** Traverse a dot-delimited path (with optional array indices or leading `$.`). */
export function readDotPath(root: unknown, path: string): unknown {
  const trimmed = path.trim()
  if (!trimmed) return root
  const normalized = trimmed.replace(/^\$\.?/, '')
  if (!normalized) return root

  let cursor: unknown = root
  const segments = normalized.split('.').filter(Boolean)
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) return undefined
    const bracketMatch = /^([^[\]]*)\[(\d+)\]$/.exec(seg)
    if (bracketMatch) {
      const prop = bracketMatch[1]
      const idx = Number(bracketMatch[2])
      if (prop) {
        if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, prop)) return undefined
        cursor = cursor[prop]
      }
      if (!Array.isArray(cursor) || idx < 0 || idx >= cursor.length) return undefined
      cursor = cursor[idx]
      continue
    }
    if (Array.isArray(cursor) && /^\d+$/.test(seg)) {
      const idx = Number(seg)
      cursor = cursor[idx]
      continue
    }
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined
    }
    cursor = cursor[seg]
  }
  return cursor
}

/** Convert a URL slug such as `acme-robotics-ai` into a human-readable title. */
export function slugToTitle(slug: string): string {
  let decoded = slug
  try {
    decoded = decodeURIComponent(slug)
  } catch {
    decoded = slug
  }
  const cleaned = decoded
    .replace(/^\/+|\/+$/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return slug
  return cleaned.replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase())
}

/** Interpolate `{field}` placeholders (supporting dot-paths) from a record. */
export function interpolateUrlTemplate(template: string, record: unknown): string | undefined {
  if (!isPlainObject(record)) return undefined
  let missing = false
  const rendered = template.replace(/\{([^{}]+)\}/g, (_, rawKey: string) => {
    const key = rawKey.trim()
    const val = readDotPath(record, key)
    if (typeof val === 'string' && val.trim()) return encodeURIComponent(val.trim())
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    missing = true
    return ''
  })
  if (missing || !rendered.trim()) return undefined
  try {
    const parsed = new URL(rendered)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    return undefined
  }
  return undefined
}

function unescapeJsonStringFragment(raw: string): string {
  const safe = raw.replace(/\r/g, '\\r').replace(/\n/g, '\\n')
  try {
    const parsed = JSON.parse(`"${safe}"`)
    if (typeof parsed === 'string') return parsed
  } catch {
    // Fall back to lightweight unescaping
  }
  return raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
}

function extractRecordsFromJsonPayload(
  payload: unknown,
  itemsPath: string | undefined,
  jsonPath: string | undefined,
): CatalogExtractOutput {
  const dotExpr = nonEmptyString(itemsPath)
  if (dotExpr) {
    const traversed = readDotPath(payload, dotExpr)
    if (Array.isArray(traversed)) return { records: traversed }
    if (isPlainObject(traversed)) return { records: [traversed] }
    return { records: [] }
  }

  const expr = nonEmptyString(jsonPath)
  if (Array.isArray(payload)) {
    if (expr) {
      const normalized = normalizeJsonPath(expr)
      if (normalized.startsWith('$[')) {
        return { records: evaluateJsonPath(payload, normalized) }
      }
      return { records: payload, perRecordJsonPath: expr }
    }
    return { records: payload }
  }

  if (expr) {
    const matched = evaluateJsonPath(payload, expr)
    if (matched.length === 1 && Array.isArray(matched[0])) {
      return { records: matched[0] as unknown[] }
    }
    return { records: matched }
  }

  if (isPlainObject(payload)) {
    for (const key of ['items', 'records', 'data', 'results', 'entries'] as const) {
      if (Array.isArray(payload[key])) {
        return { records: payload[key] as unknown[] }
      }
    }
    return { records: [payload] }
  }

  return { records: [] }
}

function extractHtmlNextData(
  html: string,
  itemsPath: string | undefined,
  jsonPath: string | undefined,
): CatalogExtractOutput {
  const match = /<script\b[^>]*\bid\s*=\s*(?:"__NEXT_DATA__"|'__NEXT_DATA__'|__NEXT_DATA__)[^>]*>([\s\S]*?)<\/script>/i.exec(
    html,
  )
  if (!match || !match[1]) {
    throw new Error('Could not find <script id="__NEXT_DATA__"> in HTML document')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1].trim())
  } catch (err) {
    throw new Error(
      `Invalid JSON inside __NEXT_DATA__: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return extractRecordsFromJsonPayload(parsed, itemsPath, jsonPath)
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractHtmlAttrJson(
  html: string,
  attrName: string | undefined,
  itemsPath: string | undefined,
  jsonPath: string | undefined,
): CatalogExtractOutput {
  const attr = nonEmptyString(attrName)
  if (!attr) {
    throw new Error('extractMode "html-attr-json" requires a non-empty attrName')
  }
  const attrRe = new RegExp(
    `\\b${escapeRegExp(attr)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    'gi',
  )
  const matches: string[] = []
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(html)) !== null) {
    const val = m[1] ?? m[2]
    if (val !== undefined) matches.push(val)
  }
  if (matches.length === 0) {
    throw new Error(`Attribute "${attr}" not found in HTML document`)
  }

  if (matches.length === 1) {
    const decoded = decodeHtmlEntities(matches[0]!).trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch (err) {
      throw new Error(
        `Invalid JSON in attribute "${attr}": ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return extractRecordsFromJsonPayload(parsed, itemsPath, jsonPath)
  }

  const collected: unknown[] = []
  for (const raw of matches) {
    const decoded = decodeHtmlEntities(raw).trim()
    if (!decoded) continue
    try {
      const parsed: unknown = JSON.parse(decoded)
      const sub = extractRecordsFromJsonPayload(parsed, itemsPath, jsonPath)
      collected.push(...sub.records)
    } catch {
      // Skip non-JSON attribute occurrences when scanning multiple nodes
    }
  }
  return { records: collected }
}

function extractHtmlRegexJson(
  html: string,
  itemRegex: string | undefined,
  idField: string | undefined,
): CatalogExtractOutput {
  const pattern = nonEmptyString(itemRegex)
  if (!pattern) {
    throw new Error('extractMode "html-regex-json" requires a non-empty itemRegex')
  }
  let re: RegExp
  try {
    re = new RegExp(pattern, 'g')
  } catch (err) {
    throw new Error(`Invalid itemRegex "${pattern}": ${err instanceof Error ? err.message : String(err)}`)
  }

  const keyField = nonEmptyString(idField) ?? 'id'
  const seen = new Set<string>()
  const records: Array<Record<string, unknown>> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1
      continue
    }
    const captured = m[1]
    if (captured === undefined) continue
    const val = unescapeJsonStringFragment(captured).trim()
    if (!val || seen.has(val)) continue
    seen.add(val)
    records.push({
      [keyField]: val,
      name: val,
    })
  }
  return { records }
}

function extractHtmlHrefSlugs(
  html: string,
  hrefPrefix: string | undefined,
  baseUrl: string,
  idField: string | undefined,
): CatalogExtractOutput {
  const prefix = nonEmptyString(hrefPrefix)
  if (!prefix) {
    throw new Error('extractMode "html-href-slugs" requires a non-empty hrefPrefix')
  }

  const keyField = nonEmptyString(idField) ?? 'id'
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi
  const seen = new Set<string>()
  const records: Array<Record<string, unknown>> = []
  let normalizedPrefix = prefix
  let prefixIsAbsolute = /^https?:\/\//i.test(prefix)
  if (!prefixIsAbsolute && !normalizedPrefix.startsWith('/')) {
    normalizedPrefix = `/${normalizedPrefix}`
  }

  let m: RegExpExecArray | null
  while ((m = anchorRe.exec(html)) !== null) {
    const rawHref = decodeHtmlEntities((m[1] ?? m[2] ?? '').trim())
    if (!rawHref) continue

    let matchedSlug: string | undefined
    let resolvedUrl: string | undefined

    if (prefixIsAbsolute) {
      if (rawHref.startsWith(normalizedPrefix)) {
        const rest = rawHref.slice(normalizedPrefix.length)
        matchedSlug = rest.split(/[?#]/)[0]?.replace(/^\/+|\/+$/g, '')
        resolvedUrl = rawHref
      }
    } else {
      let candidatePath = rawHref
      if (/^https?:\/\//i.test(rawHref)) {
        try {
          const parsedHref = new URL(rawHref)
          const parsedBase = new URL(baseUrl)
          if (parsedHref.origin === parsedBase.origin) {
            candidatePath = parsedHref.pathname
          } else {
            continue
          }
        } catch {
          continue
        }
      }
      if (candidatePath.startsWith(normalizedPrefix)) {
        const rest = candidatePath.slice(normalizedPrefix.length)
        matchedSlug = rest.split(/[?#]/)[0]?.replace(/^\/+|\/+$/g, '')
        try {
          resolvedUrl = new URL(rawHref, baseUrl).toString()
        } catch {
          resolvedUrl = undefined
        }
      }
    }

    if (!matchedSlug || seen.has(matchedSlug)) continue
    seen.add(matchedSlug)
    records.push({
      [keyField]: matchedSlug,
      name: slugToTitle(matchedSlug),
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
    })
  }

  return { records }
}

const FRAMER_SEARCH_INDEX_RE =
  /https?:(?:\\\/\\\/|\/\/)framerusercontent\.com(?:\\\/|\/)sites(?:\\\/|\/)[^"'\s<>\\]+(?:\\\/|\/)searchIndex-[^"'\s<>\\]+\.json/i

async function extractFramerSearchIndex(
  html: string,
  config: CatalogExtractConfig,
  runtime: CatalogExtractRuntime,
): Promise<CatalogExtractOutput> {
  const pathPrefix = nonEmptyString(config.pathPrefix)
  if (!pathPrefix) {
    throw new Error('extractMode "framer-search-index" requires a non-empty pathPrefix')
  }

  const found = FRAMER_SEARCH_INDEX_RE.exec(html)
  if (!found || !found[0]) {
    throw new Error('Could not locate Framer searchIndex-*.json URL in HTML document')
  }
  const indexUrl = decodeHtmlEntities(found[0].replace(/\\\//g, '/'))

  let indexText: string | null = null
  if (runtime.fetchText) {
    indexText = await runtime.fetchText(indexUrl)
  } else {
    const fetchImpl = runtime.fetchResponse ?? safeFetchResponse
    const res = await fetchImpl(indexUrl, {
      maxBytes: runtime.maxBytes ?? 20_000_000,
      timeoutMs: runtime.timeoutMs ?? 20_000,
      ...(runtime.signal ? { signal: runtime.signal } : {}),
      ...(runtime.userAgent ? { userAgent: runtime.userAgent } : {}),
      ...(runtime.headers ? { headers: runtime.headers } : {}),
    })
    if (!res) {
      throw new Error(`Failed to fetch Framer search index from ${indexUrl}`)
    }
    indexText = await res.text()
  }

  if (indexText === null) {
    throw new Error(`Failed to fetch Framer search index from ${indexUrl}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(indexText)
  } catch (err) {
    throw new Error(
      `Invalid JSON in Framer search index (${indexUrl}): ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  let suffixRe: RegExp | undefined
  if (nonEmptyString(config.titleSuffixRegex)) {
    try {
      suffixRe = new RegExp(config.titleSuffixRegex!)
    } catch (err) {
      throw new Error(
        `Invalid titleSuffixRegex "${config.titleSuffixRegex}": ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const keyField = nonEmptyString(config.idField) ?? 'id'
  const entries: unknown[] = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed)
      ? Object.entries(parsed).map(([k, v]) =>
          isPlainObject(v) ? { path: typeof v.path === 'string' ? v.path : k, ...v } : { path: k },
        )
      : []

  const normalizedPrefix = pathPrefix.endsWith('/') ? pathPrefix : `${pathPrefix}`
  const trimmedPrefixNoSlash = pathPrefix.replace(/\/+$/, '')
  const seen = new Set<string>()
  const records: Array<Record<string, unknown>> = []

  for (const entry of entries) {
    if (!isPlainObject(entry)) continue
    const rawPath = nonEmptyString(entry.path) ?? nonEmptyString(entry.url)
    if (!rawPath) continue
    if (!rawPath.startsWith(normalizedPrefix)) continue
    if (rawPath === pathPrefix || rawPath.replace(/\/+$/, '') === trimmedPrefixNoSlash) continue

    const suffixPart = rawPath.slice(trimmedPrefixNoSlash.length).replace(/^\/+|\/+$/g, '')
    const slugOrPath = suffixPart || rawPath
    if (seen.has(slugOrPath)) continue
    seen.add(slugOrPath)

    const meta = isPlainObject(entry.meta) ? entry.meta : undefined
    let title =
      nonEmptyString(meta?.title) ??
      nonEmptyString(entry.title) ??
      slugToTitle(slugOrPath)
    if (suffixRe) {
      title = title.replace(suffixRe, '').trim() || slugToTitle(slugOrPath)
    }

    let resolvedUrl: string | undefined
    try {
      resolvedUrl = new URL(rawPath, runtime.baseUrl).toString()
    } catch {
      resolvedUrl = undefined
    }

    records.push({
      [keyField]: slugOrPath,
      name: title,
      path: rawPath,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
    })
  }

  return { records }
}

const DIRECT_URL_KEYS = [
  'canonicalUrl',
  'url',
  'link',
  'source',
  'sourceUrl',
  'websiteUrl',
  'website',
  'homepage',
  'reference',
] as const

function hasDirectHttpUrl(record: Record<string, unknown>): boolean {
  for (const key of DIRECT_URL_KEYS) {
    const val = nonEmptyString(record[key])
    if (!val) continue
    try {
      const parsed = new URL(val)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true
    } catch {
      // ignore
    }
  }
  return false
}

function postProcessExtractedRecords(
  records: unknown[],
  config: CatalogExtractConfig,
): unknown[] {
  const idField = nonEmptyString(config.idField)
  const urlTemplate = nonEmptyString(config.urlTemplate)
  const publishedField = nonEmptyString(config.publishedField)
  const summaryField = nonEmptyString(config.summaryField)
  const excludeSet = new Set(
    (config.excludeValues ?? [])
      .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
      .filter(Boolean),
  )

  const out: unknown[] = []
  for (const rawRecord of records) {
    let record = rawRecord
    if (isPlainObject(record)) {
      const objRecord = record
      let cloned: Record<string, unknown> | null = null
      const ensureClone = (): Record<string, unknown> => {
        if (cloned === null) cloned = { ...objRecord }
        return cloned
      }

      if (urlTemplate && !hasDirectHttpUrl(record)) {
        const rendered = interpolateUrlTemplate(urlTemplate, record)
        if (rendered) {
          ensureClone().url = rendered
        }
      }

      if (publishedField && record.publishedAt === undefined) {
        const pubVal = readDotPath(record, publishedField)
        if (pubVal !== undefined && pubVal !== null && pubVal !== '') {
          ensureClone().publishedAt = pubVal
        }
      }

      if (summaryField && record.summary === undefined) {
        const sumVal = readDotPath(record, summaryField)
        if (typeof sumVal === 'string' && sumVal.trim()) {
          ensureClone().summary = sumVal.trim()
        }
      }

      if (cloned) record = cloned
    }

    if (excludeSet.size > 0) {
      const candidates: string[] = []
      if (typeof record === 'string') {
        candidates.push(record)
      } else if (isPlainObject(record)) {
        if (idField) {
          const v = readDotPath(record, idField)
          if (typeof v === 'string' || typeof v === 'number') candidates.push(String(v))
        }
        for (const k of ['id', 'name', 'title', 'companyName', 'slug'] as const) {
          const v = record[k]
          if (typeof v === 'string' || typeof v === 'number') candidates.push(String(v))
        }
      }
      const excluded = candidates.some((c) => excludeSet.has(c.trim().toLowerCase()))
      if (excluded) continue
    }

    out.push(record)
  }

  return out
}

/**
 * Extract structured catalog records from raw response text (JSON or HTML) according to
 * `extractMode`, apply optional `urlTemplate`/`publishedField`/`summaryField` enrichment,
 * and filter out any `excludeValues`.
 */
export async function extractCatalogRecordsFromText(
  rawText: string,
  config: CatalogExtractConfig,
  runtime: CatalogExtractRuntime,
): Promise<CatalogExtractOutput> {
  const mode: CatalogExtractMode = config.extractMode ?? 'json'
  let extracted: CatalogExtractOutput

  if (mode === 'json') {
    let payload: unknown
    try {
      payload = JSON.parse(rawText)
    } catch (err) {
      throw new Error(
        `Invalid JSON payload from ${runtime.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    extracted = extractRecordsFromJsonPayload(payload, config.itemsPath, config.jsonPath)
  } else if (mode === 'html-next-data') {
    extracted = extractHtmlNextData(rawText, config.itemsPath, config.jsonPath)
  } else if (mode === 'html-attr-json') {
    extracted = extractHtmlAttrJson(rawText, config.attrName, config.itemsPath, config.jsonPath)
  } else if (mode === 'html-regex-json') {
    extracted = extractHtmlRegexJson(rawText, config.itemRegex, config.idField)
  } else if (mode === 'html-href-slugs') {
    extracted = extractHtmlHrefSlugs(rawText, config.hrefPrefix, runtime.baseUrl, config.idField)
  } else if (mode === 'framer-search-index') {
    extracted = await extractFramerSearchIndex(rawText, config, runtime)
  } else {
    throw new Error(`Unsupported extractMode: ${String(mode)}`)
  }

  return {
    records: postProcessExtractedRecords(extracted.records, config),
    ...(extracted.perRecordJsonPath ? { perRecordJsonPath: extracted.perRecordJsonPath } : {}),
  }
}
