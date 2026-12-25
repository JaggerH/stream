import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { MiddlewareHandler } from 'hono'

const gzipAsync = promisify(gzip)

export const DEFAULT_GZIP_THRESHOLD_BYTES = 1024

const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform\s*(?:,|$)/i

const COMPRESSIBLE_EXACT_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/ecmascript',
  'application/xml',
  'application/xhtml+xml',
])

/**
 * Determine whether `Accept-Encoding` permits `gzip` per RFC 9110 q-values.
 * Explicit `gzip;q=0` forbids gzip even when `*` is present.
 */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false
  let gzipQ: number | undefined
  let wildcardQ: number | undefined

  for (const part of header.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [rawCoding, ...params] = trimmed.split(';')
    const coding = rawCoding?.trim().toLowerCase()
    if (!coding) continue

    let q = 1
    for (const p of params) {
      const [k, v] = p.split('=')
      if (k?.trim().toLowerCase() === 'q' && v !== undefined) {
        const parsed = Number(v.trim())
        if (Number.isFinite(parsed)) q = parsed
      }
    }

    if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q)
    } else if (coding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q)
    }
  }

  if (gzipQ !== undefined) return gzipQ > 0
  if (wildcardQ !== undefined) return wildcardQ > 0
  return false
}

/**
 * Compress only non-streaming JSON / text / XML / JS payloads.
 * Explicitly excludes SSE (`text/event-stream`), NDJSON (`application/x-ndjson`),
 * and binary/media types so streaming endpoints are never buffered or broken.
 */
export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!mime) return false
  if (mime === 'text/event-stream' || mime === 'application/x-ndjson') return false
  if (COMPRESSIBLE_EXACT_TYPES.has(mime)) return true
  if (mime.startsWith('text/')) return true
  if (mime.startsWith('application/') && (mime.endsWith('+json') || mime.endsWith('+xml'))) return true
  return false
}

function appendVaryAcceptEncoding(headers: Headers): void {
  const existing = headers.get('Vary')
  if (!existing) {
    headers.set('Vary', 'Accept-Encoding')
    return
  }
  const tokens = existing.split(',').map((t) => t.trim().toLowerCase())
  if (!tokens.includes('accept-encoding') && !tokens.includes('*')) {
    headers.set('Vary', `${existing}, Accept-Encoding`)
  }
}

export interface HttpGzipOptions {
  /** Minimum uncompressed body size in bytes to trigger gzip (default 1024). */
  threshold?: number
}

/**
 * Standard HTTP `gzip` response compression middleware for Hono.
 *
 * - Activates only when `Accept-Encoding` permits `gzip`, the response is a
 *   non-streaming JSON/text payload, is not already encoded, does not set
 *   `Cache-Control: no-transform` or `X-Accel-Buffering: no`, and has a body
 *   strictly larger than `threshold` bytes (default 1024).
 * - Never touches SSE (`text/event-stream`), NDJSON streams, byte-range media,
 *   or `/api/fwd/*` loopback proxy responses.
 * - Uses async `zlib.gzip` so compressing large responses does not stall the
 *   event loop.
 */
export function httpGzip(opts: HttpGzipOptions = {}): MiddlewareHandler {
  const threshold =
    opts.threshold !== undefined && Number.isFinite(opts.threshold) && opts.threshold >= 0
      ? Math.floor(opts.threshold)
      : DEFAULT_GZIP_THRESHOLD_BYTES

  return async function httpGzipMiddleware(c, next) {
    if (
      c.req.method === 'HEAD' ||
      c.req.method === 'OPTIONS' ||
      c.req.path.startsWith('/api/fwd/') ||
      !acceptsGzip(c.req.header('Accept-Encoding'))
    ) {
      await next()
      return
    }

    await next()

    const res = c.res
    if (!res || !res.body) return
    if (res.status < 200 || res.status === 204 || res.status === 304) return
    if (res.headers.has('Content-Encoding') || res.headers.has('Content-Range')) return

    const cacheControl = res.headers.get('Cache-Control')
    if (cacheControl && NO_TRANSFORM_RE.test(cacheControl)) return

    const accelBuffering = res.headers.get('X-Accel-Buffering')
    if (accelBuffering && accelBuffering.trim().toLowerCase() === 'no') return

    if (!isCompressibleContentType(res.headers.get('Content-Type'))) return

    const contentLengthHeader = res.headers.get('Content-Length')
    if (contentLengthHeader !== null) {
      const parsedLen = Number(contentLengthHeader)
      if (Number.isFinite(parsedLen) && parsedLen <= threshold) return
    }

    const raw = Buffer.from(await res.arrayBuffer())
    if (raw.byteLength <= threshold) {
      c.res = new Response(raw, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
      return
    }

    const compressed = await gzipAsync(raw)
    const headers = new Headers(res.headers)
    headers.set('Content-Encoding', 'gzip')
    headers.set('Content-Length', String(compressed.byteLength))
    appendVaryAcceptEncoding(headers)

    const etag = headers.get('ETag')
    if (etag && !etag.startsWith('W/')) {
      headers.set('ETag', `W/${etag}`)
    }

    c.res = new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
}
