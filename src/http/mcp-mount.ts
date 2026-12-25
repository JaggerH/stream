import type { Context, Hono } from 'hono'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createMcpServer, type McpExtras } from '../mcp/server.ts'
import { createMiddlewareMcpServer } from '../mcp/v1-middleware-server.ts'
import type { StreamServiceLike } from '../mcp/tools.ts'
import { httpGzip } from './gzip.ts'

async function handleStatelessMcp(
  c: Context,
  routeLabel: string,
  buildServer: () => McpServer,
): Promise<Response> {
  try {
    const mcpServer = buildServer()
    // Stateless per-request MCP POST returns a single JSON-RPC response (no server push /
    // SSE streaming needed). Using `enableJsonResponse: true` serves standard
    // `Content-Type: application/json` for POST (allowing HTTP gzip compression), while
    // `GET` standalone SSE continues to return uncompressed `text/event-stream`.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await mcpServer.connect(transport)
    const reqSignal = c.req.raw.signal
    if (!reqSignal) {
      return await transport.handleRequest(c.req.raw)
    }
    let onAbort: (() => void) | undefined
    try {
      return await new Promise<Response>((resolve, reject) => {
        onAbort = () => {
          void transport.close().catch(() => {})
          resolve(new Response(null, { status: 499 }))
        }
        if (reqSignal.aborted) {
          onAbort()
          return
        }
        reqSignal.addEventListener('abort', onAbort, { once: true })
        transport.handleRequest(c.req.raw).then(resolve, reject)
      })
    } finally {
      if (onAbort) reqSignal.removeEventListener('abort', onAbort)
    }
  } catch (e) {
    // **停机窗口里的调用要干净拒绝，不能变成未捕获错误。** agent 修复/探索会话的子进程在
    // 后端关停的那几分钟里还活着（它们的 kill 有宽限期），会照常打工具；而 cordis 域已经
    // inactive、库已经关上，工具一碰 `ctx` 就抛（活体 2026-11-15：`cannot get required
    // service "packages" in inactive context`、`unhandledRejection: The database connection
    // is not open`）。回一个 MCP 客户端认得的 JSON-RPC 错误信封，让它把这轮判成失败自己
    // 放弃，而不是把正在退出的进程炸出裸栈。
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 300)
    console.error(`[mcp] ${routeLabel} 请求被拒绝（服务关停中或处理失败）：${message}`)
    return c.json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: `stream 服务正在关停或暂时不可用，MCP 调用被拒绝：${message}` },
    }, 503)
  }
}

/**
 * Mounts Stream's MCP servers in stateless mode (fresh McpServer + transport per request):
 * - `ALL /api/mcp/v1`: clean 12-tool Middleware-Only MCP (`stream-middleware`), strictly
 *   `snake_case`, split read/write with `readOnlyHint` annotations.
 * - `ALL /api/mcp`: legacy full MCP surface (backward-compatible), plus `?profile=middleware`
 *   routing to the same clean 12-tool `stream-middleware` server.
 *
 * Both inherit the app's existing `/api/*` access guard and CORS middleware.
 */
export async function mountMcp(app: Hono, service: StreamServiceLike, extras: McpExtras): Promise<void> {
  // Also attach gzip directly on MCP endpoints so standalone `mountMcp(new Hono(), ...)`
  // callers get compression (when mounted on `createHttpApp`, the outer `/api/*` gzip
  // middleware sees `Content-Encoding: gzip` already present and safely no-ops).
  const mcpGzip = httpGzip()
  app.use('/api/mcp/v1', mcpGzip)
  app.use('/api/mcp', mcpGzip)

  app.all('/api/mcp/v1', (c) =>
    handleStatelessMcp(c, '/api/mcp/v1', () => createMiddlewareMcpServer(extras)),
  )

  app.all('/api/mcp', (c) => {
    const profile = c.req.query('profile')?.trim().toLowerCase()
    if (profile === 'middleware') {
      return handleStatelessMcp(c, '/api/mcp?profile=middleware', () => createMiddlewareMcpServer(extras))
    }
    return handleStatelessMcp(c, '/api/mcp', () => createMcpServer(service, extras))
  })
}
