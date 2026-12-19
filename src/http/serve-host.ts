import { createAdaptorServer, type ServerType } from '@hono/node-server'
import type { AddressInfo } from 'node:net'

export const DEFAULT_SERVE_HOST = '::'
export const FALLBACK_IPV4_HOST = '0.0.0.0'

/**
 * HTTP/1.1 keep-alive 空闲超时（120s）。
 *
 * Node.js `http.Server` 默认 `keepAliveTimeout` 仅 5s（加 1s buffer 约 6s），而 Go
 * `net/http.DefaultTransport` 等常见 MCP 客户端连接池空闲超时为 90s 且忽略服务端
 * `Keep-Alive: timeout=N` 响应头。服务端 5–6s 主动发 FIN 时若恰好撞上客户端复用连接发出
 * `POST /api/mcp`，非幂等 POST 不会自动重试，客户端直接报 `Post "http://.../api/mcp": EOF`。
 * 调高到 120s（> 90s），让客户端连接池先于服务端回收空闲连接，消除边界 EOF 竞态。
 */
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 120_000
/**
 * Node.js 要求 `headersTimeout > keepAliveTimeout`（默认仅 60s，低于 120s 时会过早切断 keep-alive 连接）。
 */
export const DEFAULT_HEADERS_TIMEOUT_MS = 125_000

const IPV6_UNAVAILABLE_CODES = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL'])

/**
 * 解析 HTTP+WS 监听地址：
 * - `STREAM_HOST` 显式设了非空值时按原样（去首尾空白）绑定，如 `127.0.0.1` / `0.0.0.0` / `::1` / Tailscale IPv6。
 * - 未设置或仅含空白时默认双栈 `'::'`，在现代 OS 上同时接受 IPv6（如 Tailscale IPv6）与 IPv4 连接。
 */
export function resolveServeHost(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.STREAM_HOST?.trim()
  return explicit ? explicit : DEFAULT_SERVE_HOST
}

/** 裸 IPv6 字面量拼进 URL 前补方括号，便于日志输出与 WHATWG URL 解析。 */
export function bracketIpv6Host(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** 格式化启动监听日志 URL（IPv6 自动加方括号，例如 `http://[::]:8900`）。 */
export function formatListenUrl(host: string, port: number): string {
  return `http://${bracketIpv6Host(host)}:${port}`
}

export interface ListenableServer {
  listen(port: number, hostname?: string): unknown
  once(event: 'listening', listener: () => void): unknown
  once(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown
  off(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown
  listenerCount(event: 'error'): number
  address(): AddressInfo | string | null
}

/**
 * 监听 `host:port`。仅在「未显式指定 `STREAM_HOST`、走默认双栈 `::`」且宿主禁用 IPv6
 * （`EAFNOSUPPORT` / `EADDRNOTAVAIL`）时回退到 `0.0.0.0`；显式指定或其它错误（如 `EADDRINUSE`）
 * 原样抛出，不掩盖配置问题。
 */
export function listenHttpServer(
  server: ListenableServer,
  opts: {
    port: number
    host: string
    allowIpv4Fallback: boolean
    onListening?: (info: AddressInfo) => void
    onIpv4Fallback?: (code: string) => void
  },
): void {
  const notifyListening = () => {
    const addr = server.address()
    if (addr && typeof addr === 'object') opts.onListening?.(addr)
  }

  const canFallback = opts.allowIpv4Fallback && opts.host === DEFAULT_SERVE_HOST
  if (!canFallback) {
    server.once('listening', notifyListening)
    server.listen(opts.port, opts.host)
    return
  }

  const onError = (err: NodeJS.ErrnoException) => {
    if (err.code && IPV6_UNAVAILABLE_CODES.has(err.code)) {
      opts.onIpv4Fallback?.(err.code)
      server.listen(opts.port, FALLBACK_IPV4_HOST)
      return
    }
    if (server.listenerCount('error') === 0) throw err
  }

  server.once('listening', () => {
    server.off('error', onError)
    notifyListening()
  })
  server.once('error', onError)
  server.listen(opts.port, opts.host)
}

/** 创建并监听 `@hono/node-server` HTTP 服务器（支持 `STREAM_HOST` 与默认双栈 `'::'`）。 */
export function startServeHttpServer(opts: {
  fetch: Parameters<typeof createAdaptorServer>[0]['fetch']
  port: number
  env?: NodeJS.ProcessEnv
  keepAliveTimeoutMs?: number
  headersTimeoutMs?: number
  onListening?: (info: AddressInfo) => void
  onIpv4Fallback?: (code: string) => void
}): ServerType {
  const env = opts.env ?? process.env
  const explicitHost = Boolean(env.STREAM_HOST?.trim())
  const host = resolveServeHost(env)
  // `createAdaptorServer` 的 `hostname` 仅在请求缺失 Host 头时作为 URL 默认主机名；
  // 传裸 `::` 会令 `new URL('http://::/...')` 报 400，因此这里传带方括号的形式，listen 仍传裸地址。
  const server = createAdaptorServer({
    fetch: opts.fetch,
    hostname: bracketIpv6Host(host),
  })
  // 调高 keep-alive 超时并保证 headersTimeout > keepAliveTimeout，避免与 Go net/http 等长连接池客户端在 5s 边界竞态报 EOF。
  if ('keepAliveTimeout' in server) {
    const keepAliveTimeout = opts.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS
    const headersTimeout = opts.headersTimeoutMs ?? Math.max(DEFAULT_HEADERS_TIMEOUT_MS, keepAliveTimeout + 5_000)
    server.keepAliveTimeout = keepAliveTimeout
    server.headersTimeout = headersTimeout
  }
  listenHttpServer(server, {
    port: opts.port,
    host,
    allowIpv4Fallback: !explicitHost,
    onListening: opts.onListening,
    onIpv4Fallback: opts.onIpv4Fallback,
  })
  return server
}
