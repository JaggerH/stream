/**
 * Payload slimming layer for MCP `stream_read` responses.
 *
 * Only applied at the MCP tool serialization boundary (`tool-catalog.ts`) when
 * `include_full_body !== true`. Stored items in `ItemStore`, `Scheduler.readStream()`,
 * and the `extract` snapshot (`extras.rememberItems`) keep the full original records.
 *
 * Why: RSS/Atom items frequently duplicate the full article body 4x across
 * `body_html`, `body_text`, `content.text`, and `raw.description` (~60–70 KB/item,
 * >1.2 MB for 20 items). On low-bandwidth links this turns a 20 ms ItemStore hit
 * into a multi-minute transfer timeout. Slimming strips redundant large blobs while
 * preserving structured metadata and the first 2,000 characters of `content.text`.
 */

export const STREAM_READ_DEFAULT_LIMIT = 20
export const STREAM_READ_MAX_LIMIT = 100
export const STREAM_READ_CONTENT_TEXT_MAX_CHARS = 2000
export const STREAM_READ_BODY_HTML_MAX_BYTES = 1024
export const STREAM_READ_BODY_TEXT_MAX_CHARS = 1024
export const STREAM_READ_RAW_FIELD_MAX_BYTES = 512
const STREAM_READ_RAW_FALLBACK_TRUNCATE_CHARS = 256
const STREAM_READ_RAW_MAX_DEPTH = 3
const STREAM_READ_RAW_MAX_ARRAY_ITEMS = 20

/** Large text/HTML keys commonly duplicated inside `item.raw` across RSS/Atom/browser adapters. */
const REDUNDANT_RAW_TEXT_KEYS = new Set([
  'description',
  'content',
  'summary',
  'html',
  'text',
  'body',
  'body_html',
  'body_text',
  'content_encoded',
  'content:encoded',
  'raw_html',
  'raw_text',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export function normalizeStreamReadLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    return STREAM_READ_DEFAULT_LIMIT
  }
  return Math.min(Math.floor(limit), STREAM_READ_MAX_LIMIT)
}

function slimRawObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue
    if (typeof val === 'string') {
      if (utf8Bytes(val) <= STREAM_READ_RAW_FIELD_MAX_BYTES) {
        out[key] = val
      } else if (!REDUNDANT_RAW_TEXT_KEYS.has(key.toLowerCase())) {
        out[key] = `${val.slice(0, STREAM_READ_RAW_FALLBACK_TRUNCATE_CHARS)}…`
      }
      continue
    }
    if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val
      continue
    }
    if (Array.isArray(val)) {
      if (depth >= STREAM_READ_RAW_MAX_DEPTH) continue
      const slimArr: unknown[] = []
      for (const el of val.slice(0, STREAM_READ_RAW_MAX_ARRAY_ITEMS)) {
        if (typeof el === 'string') {
          if (utf8Bytes(el) <= STREAM_READ_RAW_FIELD_MAX_BYTES) {
            slimArr.push(el)
          } else {
            slimArr.push(`${el.slice(0, STREAM_READ_RAW_FALLBACK_TRUNCATE_CHARS)}…`)
          }
        } else if (typeof el === 'number' || typeof el === 'boolean' || el === null) {
          slimArr.push(el)
        } else if (isPlainObject(el)) {
          const nested = slimRawObject(el, depth + 1)
          if (Object.keys(nested).length > 0) slimArr.push(nested)
        }
      }
      out[key] = slimArr
      continue
    }
    if (isPlainObject(val)) {
      if (depth >= STREAM_READ_RAW_MAX_DEPTH) continue
      const nested = slimRawObject(val, depth + 1)
      if (Object.keys(nested).length > 0) {
        out[key] = nested
      }
    }
  }
  return out
}

/**
 * Lossless-metadata slimming of a single `stream_read` item.
 *
 * - Drops `body_html` when > 1024 bytes and marks `body_html_omitted: true`.
 * - Drops redundant `body_text` when `content.text` exists and `body_text.length > 1024`
 *   (or caps `body_text` at 2000 chars if `content.text` is absent).
 * - Caps `content.text` at 2000 chars and marks `content_truncated: true` + `full_length`.
 * - Drops large (> 512 bytes) redundant text/HTML fields inside `raw` while keeping all
 *   short structured metadata fields (`amount`, `chain`, `classification`, `technique`,
 *   `guid`, `link`, `title`, `pubDate`, `author`, nested `record`, etc.).
 * - Omits repetitive internal boilerplate (`source_type`, `source_route`, duplicate `content.title`)
 *   when slimming; `include_full_body: true` returns the untouched item verbatim.
 */
export function slimStreamReadItem(item: unknown): unknown {
  if (!isPlainObject(item)) return item

  const out: Record<string, unknown> = {}
  let bodyHtmlOmitted = false
  let contentTruncated = false
  let fullLength: number | undefined

  const rawContent = isPlainObject(item.content) ? item.content : undefined
  const hasContentText =
    rawContent !== undefined && typeof rawContent.text === 'string' && rawContent.text.length > 0

  for (const [key, val] of Object.entries(item)) {
    if (val === undefined) continue

    if (key === 'source_type' || key === 'source_route' || key === 'source_id' || key === 'type') {
      continue
    }

    if (key === 'body_html') {
      if (typeof val === 'string' && utf8Bytes(val) > STREAM_READ_BODY_HTML_MAX_BYTES) {
        bodyHtmlOmitted = true
        continue
      }
      out[key] = val
      continue
    }

    if (key === 'body_text') {
      if (typeof val === 'string') {
        if (hasContentText && (val.length > STREAM_READ_BODY_TEXT_MAX_CHARS || utf8Bytes(val) > STREAM_READ_BODY_TEXT_MAX_CHARS)) {
          continue
        }
        if (!hasContentText && val.length > STREAM_READ_CONTENT_TEXT_MAX_CHARS) {
          contentTruncated = true
          fullLength = val.length
          out[key] = val.slice(0, STREAM_READ_CONTENT_TEXT_MAX_CHARS)
          continue
        }
      }
      out[key] = val
      continue
    }

    if (key === 'content' && isPlainObject(val)) {
      const slimContent: Record<string, unknown> = {}
      for (const [ck, cv] of Object.entries(val)) {
        if (cv === undefined) continue
        if (ck === 'title' && typeof cv === 'string' && cv === item.title) {
          continue
        }
        if (ck === 'html' && typeof cv === 'string' && utf8Bytes(cv) > STREAM_READ_BODY_HTML_MAX_BYTES) {
          bodyHtmlOmitted = true
          continue
        }
        if (ck === 'text' && typeof cv === 'string') {
          if (cv.length > STREAM_READ_CONTENT_TEXT_MAX_CHARS) {
            contentTruncated = true
            fullLength = cv.length
            slimContent.text = cv.slice(0, STREAM_READ_CONTENT_TEXT_MAX_CHARS)
          } else {
            slimContent.text = cv
          }
          continue
        }
        slimContent[ck] = cv
      }
      out.content = slimContent
      continue
    }

    if (key === 'raw') {
      if (isPlainObject(val)) {
        const slimRaw = slimRawObject(val, 0)
        if (Object.keys(slimRaw).length > 0) {
          out.raw = slimRaw
        }
      } else if (typeof val === 'string') {
        if (utf8Bytes(val) <= STREAM_READ_RAW_FIELD_MAX_BYTES) {
          out.raw = val
        }
      } else {
        out.raw = val
      }
      continue
    }

    out[key] = val
  }

  if (bodyHtmlOmitted) {
    out.body_html_omitted = true
  }
  if (contentTruncated) {
    out.content_truncated = true
    if (fullLength !== undefined) {
      out.full_length = fullLength
    }
  }

  return out
}

export function slimStreamReadItems(
  items: readonly unknown[],
  opts: { includeFullBody?: boolean } = {},
): unknown[] {
  if (opts.includeFullBody === true) return items as unknown[]
  return items.map(slimStreamReadItem)
}
