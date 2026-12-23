/**
 * Isolated ephemeral local Stream HTTP + MCP server backed by a temp SQLite DB.
 *
 * Uses REAL `stream` modules:
 * - `KnowledgeMiddlewareStore` (temp SQLite DB, `allowPrivateHosts: true` for loopback webhooks)
 * - `mountMiddlewareRoutes` (`/api/v1/*` CaaS routes + outbound RSS/JSON feeds)
 * - `mountMcp` (`/api/mcp/v1` clean 12-tool Middleware-Only MCP server)
 * - `buildMiddlewareOpenApiSpec` (`/api/v1/openapi.json`)
 * - `buildLlmsTxt` (`/llms.txt`)
 * - `buildIdentity` (`/api/health` with `browserBackend: "any-use"`)
 * - `authorizeAccess` & `UNAUTHORIZED_REMOTE_MESSAGE` (optional fail-closed auth test)
 *
 * Always tears down cleanly (`server.close()`, `db.close()`, `rmSync(tempDir)`),
 * leaving zero lingering handles and zero tmp residue.
 */
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeMiddlewareStore } from '../../src/knowledge/index.ts'
import { mountMiddlewareRoutes } from '../../src/http/middleware-routes.ts'
import { mountMcp } from '../../src/http/mcp-mount.ts'
import { buildIdentity } from '../../src/http/build-identity.ts'
import { buildLlmsTxt, buildMiddlewareOpenApiSpec, requestBaseUrl } from '../../src/http/openapi.ts'
import {
  authorizeAccess,
  UNAUTHORIZED_REMOTE_MESSAGE,
} from '../../src/http/access-guard.ts'

export interface EphemeralServerOptions {
  /** Allow loopback / private webhook URLs (default true for local E2E testing). */
  allowPrivateHosts?: boolean
  /** Optional simulated remote auth token: when set, requests carrying `X-Test-Remote-Addr` are checked by `authorizeAccess`. */
  accessGuardToken?: string
}

export interface EphemeralStreamServer {
  baseUrl: string
  port: number
  dbPath: string
  tempDir: string
  db: Database.Database
  knowledge: KnowledgeMiddlewareStore
  app: Hono
  close: () => Promise<void>
}

export async function startEphemeralStreamServer(
  opts: EphemeralServerOptions = {},
): Promise<EphemeralStreamServer> {
  const tempDir = mkdtempSync(join(tmpdir(), 'stream-e2e-suite-'))
  const dbPath = join(tempDir, 'knowledge.db')
  const db = new Database(dbPath)
  const knowledge = new KnowledgeMiddlewareStore(db, {
    allowPrivateHosts: opts.allowPrivateHosts ?? true,
    dispatcher: {
      maxAttempts: 2,
      baseBackoffMs: 10,
      timeoutMs: 3_000,
    },
  })

  const app = new Hono()

  app.get('/', (c) =>
    c.json({
      ok: true,
      service: 'stream',
      mode: 'headless',
      health: '/api/health',
      openapi: '/api/v1/openapi.json',
      llms: '/llms.txt',
    }),
  )

  app.get('/llms.txt', (c) => {
    const body = buildLlmsTxt({ baseUrl: requestBaseUrl(c) })
    return c.body(body, 200, { 'Content-Type': 'text/markdown; charset=utf-8' })
  })

  app.get('/api/health', (c) => {
    let identity: Record<string, unknown> = {}
    try {
      identity = { ...buildIdentity() }
    } catch {
      identity = {}
    }
    return c.json({
      ok: true,
      ...identity,
      browserBackend: 'any-use',
    })
  })

  app.use('/api/*', cors({ origin: '*' }))

  app.get('/api/v1/openapi.json', (c) => {
    return c.json(buildMiddlewareOpenApiSpec({ baseUrl: requestBaseUrl(c) }))
  })

  if (opts.accessGuardToken) {
    const token = opts.accessGuardToken
    app.use('/api/*', async (c, next) => {
      const path = c.req.path
      if (path === '/api/health' || path === '/api/v1/openapi.json') {
        await next()
        return
      }
      // Honor explicit synthetic remote IP header ONLY in this ephemeral test harness
      // so offline tests can exercise the real `authorizeAccess` fail-closed 401 path.
      const simulatedRemote = c.req.header('X-E2E-Simulate-Remote')
      const verdict = authorizeAccess({
        remoteAddress: simulatedRemote ?? '127.0.0.1',
        bearer: c.req.header('Authorization'),
        queryToken: c.req.query('token'),
        token,
      })
      if (verdict === 'denied') {
        return c.json({ error: { code: 'unauthorized', message: UNAUTHORIZED_REMOTE_MESSAGE } }, 401)
      }
      await next()
    })
  }

  mountMiddlewareRoutes(app, { knowledge })
  await mountMcp(app, { list: () => [] } as never, {
    knowledge,
    isCommunitySource: () => false,
  })

  const httpServer = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s))
  })
  const port = (httpServer.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
      // Close idle keep-alive sockets so server.close() settles immediately.
      if ('closeAllConnections' in httpServer && typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections()
      }
    })
    try {
      db.close()
    } catch {
      /* already closed */
    }
    rmSync(tempDir, { recursive: true, force: true })
  }

  return {
    baseUrl,
    port,
    dbPath,
    tempDir,
    db,
    knowledge,
    app,
    close,
  }
}
