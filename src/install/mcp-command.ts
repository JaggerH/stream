/**
 * `stream mcp [--profile middleware|legacy]` —— 宿主（Claude Code / Codex / Cursor）指向 Stream 的
 * stdio 壳，把 `tools/list` / `tools/call` / `resources/*` 原样转给后端：
 * - `--profile middleware`（默认）→ `/api/mcp/v1`（若旧版后端回 404，自动干净降级到 `/api/mcp`）
 * - `--profile legacy` → `/api/mcp`
 *
 * **它不装载任何东西。** 聚合者只有一个——后端进程。工具逻辑全在那一头的
 * `createMcpServer()` 里执行，这里连一个 StreamService 都不建（结构上就打不开本地库）。
 *
 * 探不到后端就替用户起一份（等 `/api/health` 变绿再转发）。起的是**同一份
 * `bin/stream.mjs`**，不是另一条启动路径——发行形态的运行契约只有一份（`cli.ts` 头注）。
 */
import { spawnBackend, type SpawnedBackend } from '../mcp/spawn-backend.ts'
import { resolveSpawnCmd } from '../mcp/spawn-backend.ts'
import { probeBackend } from '../../shared/mcp/probe-backend.ts'
import { RESTART_EXIT_CODE } from '../restart/policy.ts'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { Readable, Writable } from 'node:stream'

/** 探一次给 2s。探不到就当"不在场"去拉起——宁可多起一份，也不要在一个可能永远不来的后端上干等。 */
export const MCP_PROBE_TIMEOUT_MS = 2000

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8900'

export type McpProfile = 'middleware' | 'legacy'

export function mcpEndpointPath(profile: McpProfile = 'middleware'): string {
  return profile === 'legacy' ? '/api/mcp' : '/api/mcp/v1'
}

export function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown }
  if (rec.code === 404 || rec.status === 404 || rec.statusCode === 404) return true
  if (typeof rec.message === 'string' && /\b404\b|not found/i.test(rec.message)) return true
  return false
}

/** 一个"能连能关"的 MCP server —— 这里只用到这两件，所以类型也只要这两件（转发档给的是
 *  SDK 的 `Server`，测试给的是个假的）。 */
export interface ForwardServer {
  connect(transport: StdioServerTransport): Promise<void>
  close(): Promise<void>
}

/** Connect a stdio-facing low-level MCP Server to any Streamable HTTP MCP endpoint URL. */
export async function makeEndpointForwardServer(
  endpointUrl: string,
  apiToken?: string,
): Promise<ForwardServer> {
  const client = new Client({ name: 'stream-stdio-forward', version: '0.1.0' })
  const transportOpts = apiToken
    ? { requestInit: { headers: { Authorization: `Bearer ${apiToken}` } } }
    : undefined
  await client.connect(new StreamableHTTPClientTransport(new URL(endpointUrl), transportOpts))

  const server = new Server({ name: 'stream', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => client.listTools())
  server.setRequestHandler(CallToolRequestSchema, (req) => client.callTool(req.params))
  server.setRequestHandler(ListResourcesRequestSchema, () => client.listResources())
  server.setRequestHandler(ReadResourceRequestSchema, (req) => client.readResource(req.params))
  server.onclose = () => void client.close()
  return server
}

/**
 * 后端该用哪条命令起。
 *
 * 默认是**这一份 `bin/stream.mjs` 自己，不带子命令**（= 起后端那条老路）。不能用
 * `spawn-backend.ts` 的默认梯子：那条按 `../serve.ts` 相对自身解析，在打包产物里指向
 * `cli/serve.ts`——一个不存在的文件。
 *
 * `STREAM_BACKEND_CMD` 显式给了仍然听它（与那条梯子同一条规矩），其余情况**把路径原样放进
 * argv**，不拼成一个字符串再切词——Windows 上 node 的路径里就有空格。
 */
export function resolveSelfSpawnCmd(
  env: NodeJS.ProcessEnv,
  selfEntry: string,
  execPath: string,
): { cmd: string; args: string[] } {
  if (env.STREAM_BACKEND_CMD?.trim()) return resolveSpawnCmd(env, import.meta.url)
  return { cmd: execPath, args: [selfEntry] }
}

export interface McpCommandDeps {
  env?: NodeJS.ProcessEnv
  /** MCP endpoint profile: `middleware` (default → `/api/mcp/v1` with 404 fallback to `/api/mcp`) or `legacy` (`/api/mcp`). */
  profile?: McpProfile
  stdin?: Readable
  stdout?: Writable
  /** 默认写 stderr。**stdout 永远只有 JSON-RPC**——往那儿打一个字就把这条 MCP 连接弄坏了。 */
  log?(line: string): void
  exit?(code: number): void
  probe?(baseUrl: string, timeoutMs: number): Promise<boolean>
  /** Receives the resolved HTTP MCP endpoint URL (e.g. `http://127.0.0.1:8900/api/mcp/v1`). */
  buildForward?(endpointUrl: string): Promise<ForwardServer>
  spawnBackend?(opts: Parameters<typeof spawnBackend>[0]): Promise<SpawnedBackend>
  /** 这一份可执行入口的路径（拉起后端时要再跑一次它）。默认 `process.argv[1]`。 */
  selfEntry?: string
  execPath?: string
  /** 收 SIGTERM/SIGINT 的那个对象，默认 `process`。测试注入一个假的以触发信号路径而不必真的
   *  给这个测试进程发信号。 */
  proc?: Pick<NodeJS.Process, 'on'>
}

export async function runMcpCommand(deps: McpCommandDeps = {}): Promise<void> {
  const env = deps.env ?? process.env
  const profile: McpProfile = deps.profile ?? (env.STREAM_MCP_PROFILE === 'legacy' ? 'legacy' : 'middleware')
  const apiToken = env.STREAM_API_TOKEN?.trim() || undefined
  const log = deps.log ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const exit = deps.exit ?? ((code: number) => {
    process.exitCode = code
    setTimeout(() => process.exit(code), 1000).unref()
  })
  const probe = deps.probe ?? probeBackend
  const forward = deps.buildForward ?? ((endpointUrl: string) => makeEndpointForwardServer(endpointUrl, apiToken))
  const spawn = deps.spawnBackend ?? spawnBackend
  const stdin = deps.stdin ?? process.stdin
  const stdout = deps.stdout ?? process.stdout

  const backendUrl = (env.STREAM_BACKEND_URL ?? DEFAULT_BACKEND_URL).replace(/\/+$/, '')
  const primaryEndpoint = `${backendUrl}${mcpEndpointPath(profile)}`
  const legacyEndpoint = `${backendUrl}/api/mcp`

  // **探测只做一次。** 后端中途起来 / 停掉都不切换——切换意味着工具面在会话中间变，而宿主的
  // 工具快照跟不上；表现是模型照着一份过期清单调一个已经不在的工具。要切就重开会话。
  const present = await probe(backendUrl, MCP_PROBE_TIMEOUT_MS)

  /** 我们自己拉起来的那份。别人起的后端不在这里——**收摊时只杀我们自己的**。 */
  let spawned: SpawnedBackend | undefined
  if (present) {
    log(`[stream mcp] forwarding (${profile}) to ${primaryEndpoint}`)
  } else {
    log(`[stream mcp] ${backendUrl} 上没人应答，替你起一份后端…`)
    const spawnOpts: Parameters<typeof spawn>[0] = {
      env,
      resolveCmd: (e) => resolveSelfSpawnCmd(
        e,
        deps.selfEntry ?? process.argv[1],
        deps.execPath ?? process.execPath,
      ),
    }
    try {
      spawned = await spawn(spawnOpts)
    } catch (err) {
      log(`[stream mcp] 后端拉起失败：${(err as Error).message}`)
      log(`[stream mcp] 先自己跑一次 \`stream serve\` 看它报什么，或用 STREAM_BACKEND_URL 指向已经在跑的那一份。`)
      exit(1)
      return
    }
    log(`[stream mcp] 后端已起（这一份不跑采集调度；要采集就另外跑 \`stream serve\`），转发到 ${spawned.url}${mcpEndpointPath(profile)}`)

    const respawnLoop = (s: SpawnedBackend): void => {
      void s.exited?.then(async (info) => {
        if (info.code !== RESTART_EXIT_CODE) return
        log(`[stream mcp] 后端按请求重启（exit ${info.code}），再拉起一份`)
        try {
          const next = await spawn(spawnOpts)
          spawned = next
          respawnLoop(next)
        } catch (err) {
          log(`[stream mcp] 重启后再拉起失败：${(err as Error).message}——转发目标不变，下一次调用会再探/再拉`)
        }
      })
    }
    respawnLoop(spawned)
  }

  let server: ForwardServer
  try {
    try {
      server = await forward(primaryEndpoint)
    } catch (err) {
      if (profile === 'middleware' && isNotFoundError(err)) {
        log(`[stream mcp] ${primaryEndpoint} returned 404 (older daemon), falling back to ${legacyEndpoint}`)
        server = await forward(legacyEndpoint)
      } else {
        throw err
      }
    }
  } catch (err) {
    log(`[stream mcp] 连接后端失败：${(err as Error).message}`)
    spawned?.kill()
    exit(1)
    return
  }

  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await server.close()
    } catch {
      // 已经关过了 / 对端先走了，都不影响退出。
    }
    spawned?.kill()
    log('[stream mcp] disposed')
    exit(0)
  }

  stdin.once('end', () => void shutdown())

  const proc = deps.proc ?? process
  proc.on('SIGTERM', () => void shutdown())
  proc.on('SIGINT', () => void shutdown())

  await server.connect(new StdioServerTransport(stdin, stdout))
}
