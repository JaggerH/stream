import { EventEmitter } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Hono } from 'hono'
import { describe, it, expect } from 'vitest'
import { isLoopbackAddress, peerAddress } from './access-guard.ts'
import {
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_SERVE_HOST,
  FALLBACK_IPV4_HOST,
  bracketIpv6Host,
  formatListenUrl,
  listenHttpServer,
  resolveServeHost,
  startServeHttpServer,
  type ListenableServer,
} from './serve-host.ts'

describe('resolveServeHost', () => {
  it('defaults to dual-stack :: when STREAM_HOST is unset or blank', () => {
    expect(resolveServeHost({})).toBe('::')
    expect(resolveServeHost({ STREAM_HOST: undefined })).toBe(DEFAULT_SERVE_HOST)
    expect(resolveServeHost({ STREAM_HOST: '' })).toBe('::')
    expect(resolveServeHost({ STREAM_HOST: '   \t\n  ' })).toBe('::')
  })

  it('returns trimmed explicit STREAM_HOST verbatim', () => {
    expect(resolveServeHost({ STREAM_HOST: '127.0.0.1' })).toBe('127.0.0.1')
    expect(resolveServeHost({ STREAM_HOST: '0.0.0.0' })).toBe('0.0.0.0')
    expect(resolveServeHost({ STREAM_HOST: '  ::1  ' })).toBe('::1')
    expect(resolveServeHost({ STREAM_HOST: 'fd7a:115c:a1e0::3033:8e6b' })).toBe('fd7a:115c:a1e0::3033:8e6b')
    expect(resolveServeHost({ STREAM_HOST: ' :: ' })).toBe('::')
  })
})

describe('formatListenUrl / bracketIpv6Host', () => {
  it('brackets bare IPv6 literals and leaves IPv4/hostnames untouched', () => {
    expect(bracketIpv6Host('::')).toBe('[::]')
    expect(bracketIpv6Host('[::]')).toBe('[::]')
    expect(bracketIpv6Host('127.0.0.1')).toBe('127.0.0.1')
    expect(formatListenUrl('::', 8900)).toBe('http://[::]:8900')
    expect(formatListenUrl('::1', 8900)).toBe('http://[::1]:8900')
    expect(formatListenUrl('[::1]', 8900)).toBe('http://[::1]:8900')
    expect(formatListenUrl('fd7a:115c:a1e0::3033:8e6b', 8900)).toBe('http://[fd7a:115c:a1e0::3033:8e6b]:8900')
    expect(formatListenUrl('0.0.0.0', 8900)).toBe('http://0.0.0.0:8900')
    expect(formatListenUrl('127.0.0.1', 8900)).toBe('http://127.0.0.1:8900')
  })
})

class FakeServer extends EventEmitter implements ListenableServer {
  calls: Array<{ port: number; hostname?: string }> = []
  bound: AddressInfo | null = null
  behavior: (port: number, hostname?: string) => void

  constructor(behavior: (port: number, hostname?: string) => void) {
    super()
    this.behavior = behavior
  }

  listen(port: number, hostname?: string) {
    this.calls.push({ port, hostname })
    this.behavior(port, hostname)
    return this
  }

  address(): AddressInfo | null {
    return this.bound
  }
}

describe('listenHttpServer IPv6-disabled fallback', () => {
  it.each(['EAFNOSUPPORT', 'EADDRNOTAVAIL'])('falls back to 0.0.0.0 when default :: fails with %s', (code) => {
    const fallbacks: string[] = []
    const infos: AddressInfo[] = []
    const fake = new FakeServer((port, hostname) => {
      if (hostname === '::') {
        const err = Object.assign(new Error(`listen ${code}`), { code }) as NodeJS.ErrnoException
        fake.emit('error', err)
      } else {
        fake.bound = { address: hostname ?? FALLBACK_IPV4_HOST, family: 'IPv4', port }
        fake.emit('listening')
      }
    })

    listenHttpServer(fake, {
      port: 8900,
      host: '::',
      allowIpv4Fallback: true,
      onListening: (info) => infos.push(info),
      onIpv4Fallback: (c) => fallbacks.push(c),
    })

    expect(fake.calls).toEqual([
      { port: 8900, hostname: '::' },
      { port: 8900, hostname: '0.0.0.0' },
    ])
    expect(fallbacks).toEqual([code])
    expect(infos).toEqual([{ address: '0.0.0.0', family: 'IPv4', port: 8900 }])
  })

  it('does NOT fall back when STREAM_HOST was explicitly configured', () => {
    const seenErrors: NodeJS.ErrnoException[] = []
    const fake = new FakeServer(() => {})
    fake.on('error', (err) => seenErrors.push(err))

    listenHttpServer(fake, {
      port: 8900,
      host: '::',
      allowIpv4Fallback: false,
    })
    const err = Object.assign(new Error('no ipv6'), { code: 'EAFNOSUPPORT' }) as NodeJS.ErrnoException
    fake.emit('error', err)

    expect(fake.calls).toEqual([{ port: 8900, hostname: '::' }])
    expect(seenErrors).toEqual([err])
  })

  it('does NOT fall back on EADDRINUSE even when using default ::', () => {
    const fake = new FakeServer(() => {})

    listenHttpServer(fake, {
      port: 8900,
      host: '::',
      allowIpv4Fallback: true,
    })
    const err = Object.assign(new Error('port busy'), { code: 'EADDRINUSE' }) as NodeJS.ErrnoException
    expect(() => fake.emit('error', err)).toThrow('port busy')
    expect(fake.calls).toEqual([{ port: 8900, hostname: '::' }])
  })
})

function httpGetJson(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) as Record<string, unknown> })
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
  })
}

describe('startServeHttpServer dual-stack integration', () => {
  it('binds :: by default and accepts both IPv4 127.0.0.1 and IPv6 [::1] requests as loopback', async () => {
    const app = new Hono()
    app.get('/ping', (c) => {
      const peer = peerAddress(c)
      return c.json({ ok: true, peer, loopback: isLoopbackAddress(peer) })
    })

    let info!: AddressInfo
    let server!: ReturnType<typeof startServeHttpServer>
    await new Promise<void>((resolve, reject) => {
      server = startServeHttpServer({
        fetch: app.fetch,
        port: 0,
        env: {},
        onListening: (bound) => {
          info = bound
          resolve()
        },
      })
      server.once('error', reject)
    })

    try {
      expect(info.port).toBeGreaterThan(0)
      const v4 = await httpGetJson(`http://127.0.0.1:${info.port}/ping`)
      expect(v4.status).toBe(200)
      expect(v4.body.ok).toBe(true)
      expect(v4.body.loopback).toBe(true)

      if (info.family === 'IPv6') {
        expect(info.address).toBe('::')
        const v6 = await httpGetJson(`http://[::1]:${info.port}/ping`)
        expect(v6.status).toBe(200)
        expect(v6.body.ok).toBe(true)
        expect(v6.body.peer).toBe('::1')
        expect(v6.body.loopback).toBe(true)
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('honors explicit STREAM_HOST=127.0.0.1', async () => {
    const app = new Hono()
    app.get('/ping', (c) => c.json({ ok: true }))

    let info!: AddressInfo
    let server!: ReturnType<typeof startServeHttpServer>
    await new Promise<void>((resolve, reject) => {
      server = startServeHttpServer({
        fetch: app.fetch,
        port: 0,
        env: { STREAM_HOST: '127.0.0.1' },
        onListening: (bound) => {
          info = bound
          resolve()
        },
      })
      server.once('error', reject)
    })

    try {
      expect(info.address).toBe('127.0.0.1')
      const res = await httpGetJson(`http://127.0.0.1:${info.port}/ping`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('configures keepAliveTimeout > 90s and headersTimeout > keepAliveTimeout to prevent Go net/http POST /api/mcp EOF race', async () => {
    const app = new Hono()
    app.post('/api/mcp', async (c) => {
      const body = await c.req.json()
      return c.json({ ok: true, id: body.id })
    })

    let info!: AddressInfo
    let server!: ReturnType<typeof startServeHttpServer>
    await new Promise<void>((resolve, reject) => {
      server = startServeHttpServer({
        fetch: app.fetch,
        port: 0,
        env: { STREAM_HOST: '127.0.0.1' },
        onListening: (bound) => {
          info = bound
          resolve()
        },
      })
      server.once('error', reject)
    })

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const postMcp = (id: number) =>
      new Promise<{ status: number; keepAliveHeader: string | undefined; localPort: number | undefined; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const payload = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call' })
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: info.port,
              path: '/api/mcp',
              method: 'POST',
              agent,
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
                connection: 'keep-alive',
              },
            },
            (res) => {
              let data = ''
              res.setEncoding('utf8')
              res.on('data', (chunk) => { data += chunk })
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  keepAliveHeader: typeof res.headers['keep-alive'] === 'string' ? res.headers['keep-alive'] : undefined,
                  localPort: req.socket?.localPort,
                  body: JSON.parse(data) as Record<string, unknown>,
                })
              })
            },
          )
          req.on('error', reject)
          req.write(payload)
          req.end()
        },
      )

    try {
      const httpServer = server as http.Server
      expect(httpServer.keepAliveTimeout).toBe(DEFAULT_KEEP_ALIVE_TIMEOUT_MS)
      expect(httpServer.keepAliveTimeout).toBeGreaterThan(90_000)
      expect(httpServer.headersTimeout).toBe(DEFAULT_HEADERS_TIMEOUT_MS)
      expect(httpServer.headersTimeout).toBeGreaterThan(httpServer.keepAliveTimeout)

      // 连续两次 POST /api/mcp 复用同一条 TCP keep-alive 连接且返回与配置一致的 Keep-Alive timeout
      const first = await postMcp(1)
      const second = await postMcp(2)
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(first.body).toEqual({ ok: true, id: 1 })
      expect(second.body).toEqual({ ok: true, id: 2 })
      expect(first.localPort).toBeDefined()
      expect(second.localPort).toBe(first.localPort)
      expect(first.keepAliveHeader).toContain(`timeout=${Math.floor(DEFAULT_KEEP_ALIVE_TIMEOUT_MS / 1000)}`)
    } finally {
      agent.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
