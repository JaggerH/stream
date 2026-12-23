import { describe, it, expect, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import {
  runMcpCommand,
  resolveSelfSpawnCmd,
  mcpEndpointPath,
  isNotFoundError,
  MCP_PROBE_TIMEOUT_MS,
} from './mcp-command.ts'

/** 一个够用的假 MCP Server：只要能 `connect` / `close`，`runMcpCommand` 就走得完。 */
function fakeServer() {
  const server = {
    connected: false,
    closed: false,
    async connect() { this.connected = true },
    async close() { this.closed = true },
  }
  return server
}

function harness(over: Record<string, unknown> = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines: string[] = []
  const exits: number[] = []
  const server = fakeServer()
  const deps = {
    stdin,
    stdout,
    log: (l: string) => void lines.push(l),
    exit: (c: number) => void exits.push(c),
    buildForward: vi.fn(async () => server as never),
    env: {} as NodeJS.ProcessEnv,
    ...over,
  }
  return { stdin, stdout, lines, exits, server, deps }
}

describe('stream mcp', () => {
  it('后端在场 → 默认 middleware profile 转发到 /api/mcp/v1，一次都不 spawn', async () => {
    const spawnBackend = vi.fn()
    const h = harness({ probe: vi.fn(async () => true), spawnBackend })
    await runMcpCommand(h.deps as never)
    expect(spawnBackend).not.toHaveBeenCalled()
    expect(h.deps.buildForward).toHaveBeenCalledWith('http://127.0.0.1:8900/api/mcp/v1')
    expect(h.server.connected).toBe(true)
  })

  it('--profile middleware 在旧版后端返回 404 时干净降级到 /api/mcp', async () => {
    const server = fakeServer()
    const err404 = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint (HTTP 404)'), { code: 404 })
    const buildForward = vi.fn()
      .mockRejectedValueOnce(err404)
      .mockResolvedValueOnce(server)
    const h = harness({ probe: vi.fn(async () => true), buildForward, profile: 'middleware' })
    await runMcpCommand(h.deps as never)
    expect(buildForward).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:8900/api/mcp/v1')
    expect(buildForward).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:8900/api/mcp')
    expect(server.connected).toBe(true)
    expect(h.lines.join('\n')).toMatch(/falling back to http:\/\/127\.0\.0\.1:8900\/api\/mcp/)
  })

  it('--profile legacy 直接连 /api/mcp（不尝试 /api/mcp/v1）', async () => {
    const h = harness({ probe: vi.fn(async () => true), profile: 'legacy' })
    await runMcpCommand(h.deps as never)
    expect(h.deps.buildForward).toHaveBeenCalledTimes(1)
    expect(h.deps.buildForward).toHaveBeenCalledWith('http://127.0.0.1:8900/api/mcp')
    expect(h.server.connected).toBe(true)
  })

  it('mcpEndpointPath 与 isNotFoundError 边界判据', () => {
    expect(mcpEndpointPath('middleware')).toBe('/api/mcp/v1')
    expect(mcpEndpointPath('legacy')).toBe('/api/mcp')
    expect(isNotFoundError(Object.assign(new Error('fail'), { code: 404 }))).toBe(true)
    expect(isNotFoundError(new Error('HTTP 404 Not Found'))).toBe(true)
    expect(isNotFoundError(new Error('connect ECONNREFUSED'))).toBe(false)
  })

  it('STREAM_BACKEND_URL 指到哪就探哪、转发到哪', async () => {
    const h = harness({
      probe: vi.fn(async () => true),
      env: { STREAM_BACKEND_URL: 'http://127.0.0.1:9001' } as NodeJS.ProcessEnv,
    })
    await runMcpCommand(h.deps as never)
    expect(h.deps.buildForward).toHaveBeenCalledWith('http://127.0.0.1:9001/api/mcp/v1')
  })

  /** 不在场 → 拉起一份，**拉起之后才转发**（转发档连的是那份刚起来的后端）。 */
  it('后端不在场 → spawn 一份再转发', async () => {
    const kill = vi.fn()
    const spawnBackend = vi.fn(async () => ({ url: 'http://127.0.0.1:8900', kill }))
    const h = harness({ probe: vi.fn(async () => false), spawnBackend })
    await runMcpCommand(h.deps as never)
    expect(spawnBackend).toHaveBeenCalledTimes(1)
    expect(h.deps.buildForward).toHaveBeenCalledWith('http://127.0.0.1:8900/api/mcp/v1')
    expect(h.lines.some((l) => l.startsWith('[stream mcp]'))).toBe(true)
  })

  it('探测只做一次', async () => {
    const probe = vi.fn(async () => true)
    const h = harness({ probe })
    await runMcpCommand(h.deps as never)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith('http://127.0.0.1:8900', MCP_PROBE_TIMEOUT_MS)
  })

  it('拉不起来 → 说人话并以非 0 退出，不吊死在那儿', async () => {
    const h = harness({
      probe: vi.fn(async () => false),
      spawnBackend: vi.fn(async () => { throw new Error('backend spawn timeout') }),
    })
    await runMcpCommand(h.deps as never)
    expect(h.exits).toEqual([1])
    expect(h.lines.join('\n')).toMatch(/spawn timeout|起不来|拉起/)
  })

  it('stdin 关掉 → 关 server、退出 0', async () => {
    const h = harness({ probe: vi.fn(async () => true) })
    await runMcpCommand(h.deps as never)
    h.stdin.resume()
    h.stdin.end()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(h.server.closed).toBe(true)
    expect(h.exits).toEqual([0])
  })

  it('自己 spawn 的后端在收摊时被杀掉', async () => {
    const kill = vi.fn()
    const h = harness({
      probe: vi.fn(async () => false),
      spawnBackend: vi.fn(async () => ({ url: 'http://127.0.0.1:8900', kill })),
    })
    await runMcpCommand(h.deps as never)
    h.stdin.resume()
    h.stdin.end()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(kill).toHaveBeenCalled()
  })

  it('收到 SIGTERM → 走收摊路径、杀掉自己 spawn 的后端', async () => {
    const kill = vi.fn()
    const handlers: Record<string, Array<() => void>> = {}
    const proc = { on: (ev: string, cb: () => void) => { (handlers[ev] ??= []).push(cb) } }
    const h = harness({
      probe: vi.fn(async () => false),
      spawnBackend: vi.fn(async () => ({ url: 'http://127.0.0.1:8900', kill })),
      proc,
    })
    await runMcpCommand(h.deps as never)
    handlers.SIGTERM.forEach((cb) => cb())
    await new Promise((r) => setImmediate(r))
    expect(h.server.closed).toBe(true)
    expect(kill).toHaveBeenCalled()
    expect(h.exits).toEqual([0])
  })

  it('收到 SIGINT → 同样走收摊路径', async () => {
    const handlers: Record<string, Array<() => void>> = {}
    const proc = { on: (ev: string, cb: () => void) => { (handlers[ev] ??= []).push(cb) } }
    const h = harness({ probe: vi.fn(async () => true), proc })
    await runMcpCommand(h.deps as never)
    handlers.SIGINT.forEach((cb) => cb())
    await new Promise((r) => setImmediate(r))
    expect(h.server.closed).toBe(true)
    expect(h.exits).toEqual([0])
  })

  it('转发建不起来（非 404）→ 不降级、杀掉自己 spawn 的后端、非 0 退出', async () => {
    const kill = vi.fn()
    const buildForward = vi.fn(async () => { throw new Error('connect ECONNREFUSED') })
    const h = harness({
      probe: vi.fn(async () => false),
      spawnBackend: vi.fn(async () => ({ url: 'http://127.0.0.1:8900', kill })),
      buildForward,
    })
    await runMcpCommand(h.deps as never)
    expect(buildForward).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalled()
    expect(h.exits).toEqual([1])
    expect(h.lines.join('\n')).toMatch(/ECONNREFUSED/)
  })

  it('后端以 75 退出 → 再 spawn 一份；其他退出码不拉起', async () => {
    let exitResolve!: (v: { code: number | null; signal: null }) => void
    const spawns: number[] = []
    const spawnBackend = vi.fn(async () => {
      spawns.push(1)
      return { url: 'http://127.0.0.1:8900', kill: vi.fn(), exited: new Promise<{ code: number | null; signal: null }>((r) => { exitResolve = r }) }
    })
    const h = harness({ probe: vi.fn(async () => false), spawnBackend })
    await runMcpCommand(h.deps as never)
    exitResolve({ code: 75, signal: null })
    await new Promise((r) => setImmediate(r))
    expect(spawns.length).toBe(2)
  })

  it('重启后再拉起失败 → 不是 unhandled rejection,只记日志,旧 handle 保留', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      let exitResolve!: (v: { code: number | null; signal: null }) => void
      const oldKill = vi.fn()
      const spawnBackend = vi.fn()
        .mockImplementationOnce(async () => ({
          url: 'http://127.0.0.1:8900',
          kill: oldKill,
          exited: new Promise<{ code: number | null; signal: null }>((r) => { exitResolve = r }),
        }))
        .mockImplementationOnce(async () => { throw new Error('backend spawn timeout') })
      const h = harness({ probe: vi.fn(async () => false), spawnBackend })
      await runMcpCommand(h.deps as never)
      exitResolve({ code: 75, signal: null })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      expect(spawnBackend).toHaveBeenCalledTimes(2)
      expect(h.lines.join('\n')).toMatch(/重启后再拉起失败/)
      h.stdin.resume()
      h.stdin.end()
      await new Promise((r) => setImmediate(r))
      expect(oldKill).toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })

  it('别人起的后端不许被收摊路径杀掉', async () => {
    const spawnBackend = vi.fn()
    const h = harness({ probe: vi.fn(async () => true), spawnBackend })
    await runMcpCommand(h.deps as never)
    h.stdin.resume()
    h.stdin.end()
    await new Promise((r) => setImmediate(r))
    expect(spawnBackend).not.toHaveBeenCalled()
  })
})

describe('拉起后端用哪条命令', () => {
  it('默认 = 当前 node + 自己这个入口，路径原样传（不拼成字符串——Windows 路径里有空格）', () => {
    const r = resolveSelfSpawnCmd({}, '/usr/lib/node_modules/@streamapp/stream/bin/stream.mjs', '/usr/bin/node')
    expect(r).toEqual({ cmd: '/usr/bin/node', args: ['/usr/lib/node_modules/@streamapp/stream/bin/stream.mjs'] })
  })

  it('STREAM_BACKEND_CMD 显式给了就听它（与 spawn-backend 的梯子同一条规矩）', () => {
    const r = resolveSelfSpawnCmd({ STREAM_BACKEND_CMD: 'pnpm dev' }, '/x/bin/stream.mjs', '/usr/bin/node')
    expect(r).toEqual({ cmd: 'pnpm', args: ['dev'] })
  })
})
