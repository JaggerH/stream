import { describe, it, expect, afterEach } from 'vitest'
import { gunzipSync } from 'node:zlib'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { request as httpRequest } from 'node:http'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { acceptsGzip, httpGzip, isCompressibleContentType } from './gzip.ts'
import { createHttpApp } from './app.ts'
import { mountMcp } from './mcp-mount.ts'
import { StreamService } from '../mcp/tools.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { ItemStore } from '../item-store.ts'
import { UserStore } from '../store/user-store.ts'
import { FeedAdapter } from '../../packages/feed/adapter.ts'
import type { Adapter } from '../adapters/types.ts'
import type { SourceManifest } from '../manifest/types.ts'
import type { Stream } from '../streams/types.ts'

function mkManifest(id: string): SourceManifest {
  return {
    id,
    schema_version: 1,
    adapter: 'feed',
    type: 'post',
    description: id,
    topics: ['security'],
    example_queries: [],
    capabilities: ['timeline'],
    auth: { type: 'none' },
    params_schema: { url: { type: 'string', required: true } },
    cadence_hint_seconds: 1800,
    discoverable: true,
  }
}

function rawHttpRequest(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        )
      },
    )
    req.on('error', reject)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

describe('HTTP gzip response compression', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('parses Accept-Encoding q-values and filters compressible content types accurately', () => {
    expect(acceptsGzip(undefined)).toBe(false)
    expect(acceptsGzip('deflate, br')).toBe(false)
    expect(acceptsGzip('gzip')).toBe(true)
    expect(acceptsGzip('br, gzip;q=0.8, deflate;q=0.5')).toBe(true)
    expect(acceptsGzip('gzip;q=0, *;q=1')).toBe(false)
    expect(acceptsGzip('*')).toBe(true)

    expect(isCompressibleContentType('application/json; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('application/problem+json')).toBe(true)
    expect(isCompressibleContentType('text/plain; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('text/markdown; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('text/event-stream')).toBe(false)
    expect(isCompressibleContentType('text/event-stream; charset=utf-8')).toBe(false)
    expect(isCompressibleContentType('application/x-ndjson; charset=utf-8')).toBe(false)
    expect(isCompressibleContentType('audio/mpeg')).toBe(false)
    expect(isCompressibleContentType('application/octet-stream')).toBe(false)
  })

  it('compresses JSON/text > 1024 bytes losslessly, skips small/already-encoded responses, and never compresses SSE text/event-stream', async () => {
    const app = new Hono()
    app.use('*', httpGzip())

    const largePayload = {
      items: Array.from({ length: 40 }, (_, i) => ({
        id: `id-${i + 1}`,
        title: `Security Advisory #${i + 1}`,
        summary: 'Detailed vulnerability analysis covering smart contract invariants and state transitions.',
      })),
    }

    app.get('/api/v1/large', (c) => c.json(largePayload))
    app.get('/api/v1/small', (c) => c.json({ ok: true }))
    app.get('/api/v1/pre-encoded', (c) =>
      c.body('x'.repeat(2048), 200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'identity',
      }),
    )
    app.get('/api/v1/sse', () => {
      const encoder = new TextEncoder()
      const sseStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 30; i++) {
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ seq: i, padding: 'p'.repeat(80) })}\n\n`))
          }
          controller.close()
        },
      })
      return new Response(sseStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
      })
    })

    // 1. Large JSON with Accept-Encoding: gzip -> Content-Encoding: gzip & lossless gunzip
    const gzRes = await app.request('/api/v1/large', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    })
    expect(gzRes.status).toBe(200)
    expect(gzRes.headers.get('Content-Encoding')).toBe('gzip')
    expect(gzRes.headers.get('Vary')).toContain('Accept-Encoding')
    const gzBytes = Buffer.from(await gzRes.arrayBuffer())
    const expectedRaw = JSON.stringify(largePayload)
    expect(gzBytes.byteLength).toBeLessThan(Buffer.byteLength(expectedRaw) / 2)
    expect(JSON.parse(gunzipSync(gzBytes).toString('utf8'))).toEqual(largePayload)

    // 2. Large JSON without Accept-Encoding: gzip -> uncompressed
    const plainRes = await app.request('/api/v1/large')
    expect(plainRes.status).toBe(200)
    expect(plainRes.headers.get('Content-Encoding')).toBeNull()
    expect(await plainRes.json()).toEqual(largePayload)

    // 3. Small JSON <= 1024 bytes -> uncompressed even when client accepts gzip
    const smallRes = await app.request('/api/v1/small', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(smallRes.status).toBe(200)
    expect(smallRes.headers.get('Content-Encoding')).toBeNull()
    expect(await smallRes.json()).toEqual({ ok: true })

    // 4. Already-encoded response -> left untouched
    const preEncoded = await app.request('/api/v1/pre-encoded', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(preEncoded.headers.get('Content-Encoding')).toBe('identity')
    expect(await preEncoded.text()).toBe('x'.repeat(2048))

    // 5. SSE text/event-stream (> 2KB) with Accept-Encoding: gzip -> NOT compressed, events intact
    const sseRes = await app.request('/api/v1/sse', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('Content-Type')).toContain('text/event-stream')
    expect(sseRes.headers.get('Content-Encoding')).toBeNull()
    const sseBody = await sseRes.text()
    expect(sseBody).toContain('event: message\ndata: {"seq":0,')
    expect(sseBody).toContain('event: message\ndata: {"seq":29,')
  })

  it('compresses POST /api/mcp stream_read responses over real HTTP while keeping MCP SDK client and GET SSE intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'http-gzip-mcp-'))
    mkdirSync(join(dir, 'vault'), { recursive: true })
    const dedup = new DedupStore(join(dir, 'dedup.db'))
    const itemStore = new ItemStore(join(dir, 'items.db'))
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    cleanups.push(() => {
      dedup.close()
      itemStore.close()
      userStore.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Audit Feed</title>${Array.from(
      { length: 20 },
      (_, idx) => {
        const n = idx + 1
        const body = Array.from(
          { length: 70 },
          (__, p) => `<p>Report ${n}.${p}: Smart contract verification note covering invariant checks and oracle safety.</p>`,
        ).join('\n')
        return `<item><guid>https://sec.example.com/${n}</guid><title>Report #${n}</title><link>https://sec.example.com/${n}</link><pubDate>Thu, 25 Dec 2026 12:00:00 GMT</pubDate><description><![CDATA[${body}]]></description></item>`
      },
    ).join('')}</channel></rss>`

    const manifests = [mkManifest('@streamapp/feed/feed-url')]
    const registry = new Registry(manifests)
    const stream: Stream = {
      id: 'sec-gzip-20',
      description: 'Security Gzip Stream',
      sources: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://sec.example.com/rss.xml' } }],
      cadence_seconds: 1800,
      vault_subdir: 'sec-gzip',
    }
    const scheduler = new Scheduler({
      registry,
      streams: [stream],
      adapters: new Map<string, Adapter>([['feed', new FeedAdapter(async () => rssXml)]]),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      vaultEnabled: false,
      dedup,
      itemStore,
    })
    await scheduler.tick(stream.id)

    const service = new StreamService({ registry, scheduler, channels: userStore })
    const app = createHttpApp({
      service,
      itemStore,
      channelStore: userStore,
      health: async () => ({ cookies: { domains: [], updatedAt: null }, manifests: 1, streams: 1 }),
    })
    await mountMcp(app, service, { isCommunitySource: () => false })

    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0 }, () => resolve(s))
    })
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as AddressInfo).port

    // 1. Raw HTTP POST /api/mcp with Accept-Encoding: gzip -> Content-Encoding: gzip + lossless gunzip
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'stream_read', arguments: { id: stream.id } },
    })
    const rawRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/mcp',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Accept-Encoding': 'gzip',
      },
      body: rpcBody,
    })
    expect(rawRes.status).toBe(200)
    expect(rawRes.headers['content-type']).toContain('application/json')
    expect(rawRes.headers['content-encoding']).toBe('gzip')
    expect(rawRes.body.byteLength).toBeLessThan(8 * 1024)

    const decompressed = gunzipSync(rawRes.body).toString('utf8')
    const rpcJson = JSON.parse(decompressed) as { result: { content: Array<{ text: string }> } }
    const parsedItems = JSON.parse(rpcJson.result.content[0].text) as Array<Record<string, unknown>>
    expect(parsedItems).toHaveLength(20)
    expect(parsedItems[0].content_truncated).toBe(true)
    expect(parsedItems[0].body_html_omitted).toBe(true)

    // 2. OpenAPI JSON under /api/v1/openapi.json also compresses cleanly with gzip
    const openApiRes = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/openapi.json',
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(openApiRes.status).toBe(200)
    expect(openApiRes.headers['content-encoding']).toBe('gzip')
    const openApiJson = JSON.parse(gunzipSync(openApiRes.body).toString('utf8')) as { openapi: string }
    expect(openApiJson.openapi).toBeTruthy()

    // 3. Real MCP SDK StreamableHTTPClientTransport seamlessly talks to gzip-enabled /api/mcp
    const client = new Client({ name: 'gzip-test', version: '0.1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/api/mcp`)))
    cleanups.push(() => client.close())
    const toolRes = await client.callTool({ name: 'stream_read', arguments: { id: stream.id, limit: 5 } })
    const clientItems = JSON.parse((toolRes.content as Array<{ text: string }>)[0].text) as unknown[]
    expect(clientItems).toHaveLength(5)
  })
})
