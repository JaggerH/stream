/**
 * `stream` — Unified Headless AI Agent Data Middleware CLI (`@streamapp/stream`).
 *
 * Subcommands (`init`, `serve`, `mcp`, `import`, `read`, `query`, `doctor`, `skills install`,
 * `add`, `remove`, `update`, `restart`, `recipe run`, `recipe contribute`, `cdp-bind`) are
 * dispatched in `cli-entry.ts` without starting a full backend unless `serve` (or bare `stream`)
 * is invoked.
 */
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImportFormat } from '../middleware/importers/index.ts'
import type { SkillHost } from '../skills/install.ts'
import type { InitPreset } from './init-command.ts'
import type { McpProfile } from './mcp-command.ts'

const INIT_PRESETS_SET = new Set<string>(['ai-investing', 'osint-core', 'security-bounty'])
const IMPORT_FORMATS_SET = new Set<string>(['horizon', 'opml', 'substack', 'osint'])
const SKILL_HOSTS_SET = new Set<string>(['claude-code', 'codex'])

/**
 * 子命令。不给子命令（`command` 缺席）与 `stream serve` 都走起后端路径。
 * 缺席保留为 `undefined` 让“未写子命令”和“写了显式子命令”在类型上分明。
 */
export type CliCommand =
  | { kind: 'init'; preset?: InitPreset; dir?: string; force: boolean }
  | { kind: 'serve'; host?: string }
  | { kind: 'mcp'; profile?: McpProfile }
  | {
      kind: 'import'
      format: ImportFormat
      target?: string
      apply: boolean
      url?: string
      token?: string
      json: boolean
      categories?: string[]
    }
  | { kind: 'read'; url: string; format: 'markdown' | 'json' }
  | {
      kind: 'query'
      target: 'graph' | 'records'
      schema?: string
      namespace?: string
      entity?: string
      since?: string
      asOf?: string
      camp?: string
      where?: string
      limit?: number
      format: 'markdown' | 'json'
      url?: string
      token?: string
    }
  | { kind: 'doctor'; url?: string; token?: string; json: boolean }
  | {
      kind: 'cycle'
      monitorsFile?: string
      sourceMetaFile?: string
      channels?: string[]
      namespace?: string
      sinceHours: number
      llmBaseUrl?: string
      llmModel?: string
      llmApiKeyFile?: string
      dispatchWebhooks: boolean
      dryRun: boolean
      json: boolean
    }
  | {
      kind: 'digest'
      hours: number
      limit: number
      namespace?: string
      format: 'json' | 'markdown'
    }
  | {
      kind: 'export-pack'
      days: number
      hours: number
      limit: number
      channel: string
      namespace?: string
      format: 'json' | 'markdown' | 'opml'
      outDir?: string
      json: boolean
    }
  | {
      kind: 'eval-accuracy'
      hours: number
      days: number
      channel?: string
      namespace?: string
      format: 'json' | 'markdown'
    }
  | {
      kind: 'collect-api-economics'
      baseUrl?: string
      token?: string
      db?: string
      outSnapshot?: string
      asOf?: string
      timeoutMs?: number
      dryRun: boolean
      json: boolean
    }
  | {
      kind: 'collect-primary-market'
      baseUrl?: string
      token?: string
      db?: string
      snapshotsDir?: string
      dealsDir?: string
      cnDealsFile?: string
      cockpitJson?: string
      outPrimaryMarketDir?: string
      outSnapshot?: string
      asOf?: string
      timeoutMs?: number
      skipSec: boolean
      skipCn: boolean
      dryRun: boolean
      json: boolean
    }
  | {
      kind: 'export-hotfix'
      baseUrl?: string
      token?: string
      id?: string
      outDir?: string
      markSynced: boolean
      json: boolean
    }
  | { kind: 'skills-install'; url?: string; token?: string; hosts?: SkillHost[]; json: boolean }
  | { kind: 'add'; name: string; version?: string; restart?: RestartFlag }
  | { kind: 'remove'; name: string; restart?: RestartFlag }
  /** `stream update [<包>…] [--yes]`：内置层 + 已装第三方 vs npm 最新。不带包名 = 全查。 */
  | { kind: 'update'; names: string[]; yes: boolean; restart?: RestartFlag }
  /** `stream restart [--force]`：打 `POST /api/restart`。有任务在跑后端会拒（409），`--force` 越过。 */
  | { kind: 'restart'; force: boolean }
  | { kind: 'recipe-contribute'; sourceId: string; step?: string; area?: string }
  /** `stream recipe run <id>`：从命令行跑一条动作 recipe（`POST /api/recipes/action` 薄壳）。 */
  | { kind: 'recipe-run'; sourceId: string; params: Record<string, string>; yes: boolean; json: boolean }
  /** `stream cdp-bind --server <url> --state <file> [--cdp <url>]`：配对码只从 stdin 读。 */
  | { kind: 'cdp-bind'; cdpUrl?: string; serverUrl: string; stateFile: string }

/** 装 / 更 / 卸完要不要重启后端。 */
export type RestartFlag = 'yes' | 'no'

const SUBCOMMANDS = [
  'init',
  'serve',
  'mcp',
  'import',
  'read',
  'query',
  'doctor',
  'cycle',
  'digest',
  'export-pack',
  'eval-accuracy',
  'collect-api-economics',
  'collect-primary-market',
  'export-hotfix',
  'skills',
  'add',
  'remove',
  'update',
  'restart',
  'recipe',
  'cdp-bind',
] as const

/** `<包名>[@<版本>]` 的拆法（scope 那个 `@` 不是分隔符）。 */
export function parsePackageSpec(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf('@')
  if (at <= 0) return { name: spec }
  return { name: spec.slice(0, at), version: spec.slice(at + 1) }
}

export interface CliOptions {
  /** 监听端口。缺省 8900。 */
  port?: number
  /** 监听地址（`--host <addr>`，传递给 `STREAM_HOST`）。 */
  host?: string
  /** 可写状态的根（`knowledge.db` / `items.db` / `api-token` / `recipes/`）。缺省见 `defaultDataDir`。 */
  dataDir?: string
  help: boolean
  version: boolean
  /** 第一个非 flag 参数认出来的子命令。缺席 = 起后端那条老路。 */
  command?: CliCommand
  /** 子命令自己的用法错误。调用方据此报错退出，不许静默起后端。 */
  error?: string
  /** 认不出来的参数原样带出——不静默吞掉。 */
  unknown: string[]
}

function splitFlag(arg: string): [flag: string, inline: string | undefined] {
  const eq = arg.indexOf('=')
  return eq > 0 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined]
}

export function parseCliArgs(argv: string[]): CliOptions {
  const out: CliOptions = { help: false, version: false, unknown: [] }
  let seenSubcommand = false
  let restartFlag: RestartFlag | undefined
  let restartFlagArg: string | undefined
  let force = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const [flag, inline] = splitFlag(a)
    const take = () => inline ?? argv[++i]

    if (flag === '--help' || flag === '-h') out.help = true
    else if (flag === '--version' || flag === '-v') out.version = true
    else if (flag === '--restart' || flag === '--no-restart') {
      const v: RestartFlag = flag === '--restart' ? 'yes' : 'no'
      if (restartFlag !== undefined && restartFlag !== v) {
        out.error = `--restart 和 --no-restart 只能给一个`
        continue
      }
      restartFlag = v
      restartFlagArg = a
    } else if (flag === '--force') {
      force = true
    } else if (flag === '--port' || flag === '-p') {
      const n = Number(take())
      if (!Number.isInteger(n) || n <= 0 || n > 65535) out.unknown.push(a)
      else out.port = n
    } else if (flag === '--host') {
      const v = take()
      if (!v || (inline === undefined && v.startsWith('-'))) {
        out.error = '--host 要一个监听地址，例如 --host 127.0.0.1 或 --host ::'
      } else {
        out.host = v
      }
    } else if (flag === '--data' || flag === '--data-dir') {
      const v = take()
      if (!v) out.unknown.push(a)
      else out.dataDir = resolve(v)
    } else if (
      !seenSubcommand &&
      !a.startsWith('-') &&
      (SUBCOMMANDS as readonly string[]).includes(a)
    ) {
      seenSubcommand = true

      if (a === 'init') {
        let preset: InitPreset | undefined
        let dir: string | undefined
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--preset') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = '--preset 需要一个值（ai-investing | osint-core | security-bounty）'
              bad = true
              break
            }
            if (!INIT_PRESETS_SET.has(val)) {
              out.error = `未知 preset "${val}"（支持：ai-investing | osint-core | security-bounty）`
              bad = true
              break
            }
            preset = val as InitPreset
            i += inl === undefined ? 2 : 1
            continue
          }
          if (f === '--dir') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = '--dir 需要一个目录路径'
              bad = true
              break
            }
            dir = resolve(val)
            i += inl === undefined ? 2 : 1
            continue
          }
          if (f === '--force') {
            force = true
            i++
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'init',
          ...(preset ? { preset } : {}),
          ...(dir ? { dir } : {}),
          force: false, // attached after loop
        }
      } else if (a === 'serve') {
        let host: string | undefined
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--host') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = '--host 要一个监听地址，例如 --host 127.0.0.1 或 --host ::'
              bad = true
              break
            }
            host = val
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = { kind: 'serve', ...(host ? { host } : {}) }
      } else if (a === 'mcp') {
        let profile: McpProfile | undefined
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--profile') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = '--profile 需要一个值（middleware | legacy）'
              bad = true
              break
            }
            if (val !== 'middleware' && val !== 'legacy') {
              out.error = `未知 MCP profile "${val}"（支持：middleware | legacy）`
              bad = true
              break
            }
            profile = val
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = { kind: 'mcp', ...(profile ? { profile } : {}) }
      } else if (a === 'import') {
        const fmt = argv[i + 1]
        if (!fmt || fmt.startsWith('-')) {
          out.error = '用法：stream import <horizon|opml|substack|osint> [fileOrSlug] [--apply] [--url <baseUrl>] [--token <tok>] [--json]'
          continue
        }
        if (!IMPORT_FORMATS_SET.has(fmt)) {
          out.error = `不支持的 import 格式 "${fmt}"（支持：horizon | opml | substack | osint）`
          continue
        }
        i++
        let target: string | undefined
        if (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
          target = argv[++i]
        }
        let apply = false
        let url: string | undefined
        let token: string | undefined
        let json = false
        let categories: string[] | undefined
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--apply') { apply = true; i++; continue }
          if (f === '--json') { json = true; i++; continue }
          if (f === '--url' || f === '--token' || f === '--categories' || f === '--category') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--url') url = val
            else if (f === '--token') token = val
            else {
              const parts = val.split(',').map((s) => s.trim()).filter(Boolean)
              categories = [...(categories ?? []), ...parts]
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        if (fmt !== 'osint' && !target) {
          out.error = `用法：stream import ${fmt} <${fmt === 'substack' ? 'urlOrSlug' : 'file'}> [--apply] [--url <baseUrl>] [--token <tok>] [--json]`
          continue
        }
        out.command = {
          kind: 'import',
          format: fmt as ImportFormat,
          ...(target ? { target } : {}),
          apply,
          ...(url ? { url } : {}),
          ...(token ? { token } : {}),
          json,
          ...(categories?.length ? { categories } : {}),
        }
      } else if (a === 'read') {
        const targetUrl = argv[i + 1]
        if (!targetUrl || targetUrl.startsWith('-')) {
          out.error = '用法：stream read <url> [--format markdown|json]'
          continue
        }
        i++
        let format: 'markdown' | 'json' = 'markdown'
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { format = 'json'; i++; continue }
          if (f === '--format') {
            const val = inl ?? argv[i + 2]
            if (val !== 'markdown' && val !== 'json') {
              out.error = '--format 只支持 markdown 或 json'
              bad = true
              break
            }
            format = val
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = { kind: 'read', url: targetUrl, format }
      } else if (a === 'query') {
        const target = argv[i + 1]
        if (target !== 'graph' && target !== 'records') {
          out.error = '用法：stream query <graph|records> [--schema <id>] [--entity <q>] [--since <iso>] [--as-of <iso>] [--format markdown|json] [--url <baseUrl>] [--token <tok>] [--json]'
          continue
        }
        i++
        let schema: string | undefined
        let namespace: string | undefined
        let entity: string | undefined
        let since: string | undefined
        let asOf: string | undefined
        let camp: string | undefined
        let where: string | undefined
        let limit: number | undefined
        let format: 'markdown' | 'json' = 'markdown'
        let url: string | undefined
        let token: string | undefined
        let bad = false

        // Allow positional schemaId right after `stream query records <schemaId>`
        if (target === 'records' && i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
          schema = argv[++i]
        }

        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { format = 'json'; i++; continue }
          if (
            f === '--schema'
            || f === '--namespace'
            || f === '--entity'
            || f === '--since'
            || f === '--as-of'
            || f === '--camp'
            || f === '--where'
            || f === '--limit'
            || f === '--format'
            || f === '--url'
            || f === '--token'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--schema') schema = val
            else if (f === '--namespace') namespace = val
            else if (f === '--entity') entity = val
            else if (f === '--since') since = val
            else if (f === '--as-of') asOf = val
            else if (f === '--camp') camp = val
            else if (f === '--where') where = val
            else if (f === '--url') url = val
            else if (f === '--token') token = val
            else if (f === '--format') {
              if (val !== 'markdown' && val !== 'json') {
                out.error = '--format 只支持 markdown 或 json'
                bad = true
                break
              }
              format = val
            } else if (f === '--limit') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 0) {
                out.error = '--limit 必须是非负整数'
                bad = true
                break
              }
              limit = n
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        if (target === 'records' && !schema) {
          out.error = '用法：stream query records --schema <schemaId> [--since <iso>] [--where <json>] [--limit <n>] [--format markdown|json]'
          continue
        }
        out.command = {
          kind: 'query',
          target,
          ...(schema ? { schema } : {}),
          ...(namespace ? { namespace } : {}),
          ...(entity ? { entity } : {}),
          ...(since ? { since } : {}),
          ...(asOf ? { asOf } : {}),
          ...(camp ? { camp } : {}),
          ...(where ? { where } : {}),
          ...(limit !== undefined ? { limit } : {}),
          format,
          ...(url ? { url } : {}),
          ...(token ? { token } : {}),
        }
      } else if (a === 'doctor') {
        let url: string | undefined
        let token: string | undefined
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { json = true; i++; continue }
          if (f === '--url' || f === '--token') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--url') url = val
            else token = val
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'doctor',
          ...(url ? { url } : {}),
          ...(token ? { token } : {}),
          json,
        }
      } else if (a === 'cycle') {
        let monitorsFile: string | undefined
        let sourceMetaFile: string | undefined
        let channels: string[] | undefined
        let namespace: string | undefined
        let sinceHours = 24
        let llmBaseUrl: string | undefined
        let llmModel: string | undefined
        let llmApiKeyFile: string | undefined
        let dispatchWebhooks = false
        let dryRun = false
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--dispatch-webhooks') { dispatchWebhooks = true; i++; continue }
          if (f === '--dry-run') { dryRun = true; i++; continue }
          if (f === '--json') { json = true; i++; continue }
          if (
            f === '--data'
            || f === '--data-dir'
            || f === '--monitors-file'
            || f === '--source-meta-file'
            || f === '--channel'
            || f === '--namespace'
            || f === '--since-hours'
            || f === '--llm-base-url'
            || f === '--llm-model'
            || f === '--llm-api-key-file'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--data' || f === '--data-dir') out.dataDir = resolve(val)
            else if (f === '--monitors-file') monitorsFile = resolve(val)
            else if (f === '--source-meta-file') sourceMetaFile = resolve(val)
            else if (f === '--channel') {
              const trimmed = val.trim()
              if (trimmed) channels = [...(channels ?? []), trimmed]
            } else if (f === '--namespace') namespace = val.trim()
            else if (f === '--llm-base-url') llmBaseUrl = val
            else if (f === '--llm-model') llmModel = val
            else if (f === '--llm-api-key-file') llmApiKeyFile = resolve(val)
            else if (f === '--since-hours') {
              const n = Number(val)
              if (!Number.isFinite(n) || n <= 0) {
                out.error = '--since-hours 必须是正数'
                bad = true
                break
              }
              sinceHours = n
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'cycle',
          ...(monitorsFile ? { monitorsFile } : {}),
          ...(sourceMetaFile ? { sourceMetaFile } : {}),
          ...(channels?.length ? { channels } : {}),
          ...(namespace ? { namespace } : {}),
          sinceHours,
          ...(llmBaseUrl ? { llmBaseUrl } : {}),
          ...(llmModel ? { llmModel } : {}),
          ...(llmApiKeyFile ? { llmApiKeyFile } : {}),
          dispatchWebhooks,
          dryRun,
          json,
        }
      } else if (a === 'digest') {
        let hours = 24
        let limit = 8
        let namespace: string | undefined
        let format: 'json' | 'markdown' = 'json'
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { format = 'json'; i++; continue }
          if (
            f === '--data'
            || f === '--data-dir'
            || f === '--hours'
            || f === '--limit'
            || f === '--namespace'
            || f === '--format'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--data' || f === '--data-dir') out.dataDir = resolve(val)
            else if (f === '--namespace') namespace = val.trim()
            else if (f === '--hours') {
              const n = Number(val)
              if (!Number.isFinite(n) || n <= 0) {
                out.error = '--hours 必须是正数'
                bad = true
                break
              }
              hours = n
            } else if (f === '--limit') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 1 || n > 12) {
                out.error = '--limit 必须是 1..12 的整数'
                bad = true
                break
              }
              limit = n
            } else if (f === '--format') {
              if (val !== 'json' && val !== 'markdown') {
                out.error = '--format 只支持 json 或 markdown'
                bad = true
                break
              }
              format = val
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'digest',
          hours,
          limit,
          ...(namespace ? { namespace } : {}),
          format,
        }
      } else if (a === 'export-pack') {
        let days = 30
        let hours = 24
        let limit = 8
        let channel = 'default-timeline'
        let namespace: string | undefined
        let format: 'json' | 'markdown' | 'opml' = 'json'
        let outDir: string | undefined
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { json = true; format = 'json'; i++; continue }
          if (
            f === '--data'
            || f === '--data-dir'
            || f === '--days'
            || f === '--hours'
            || f === '--limit'
            || f === '--channel'
            || f === '--namespace'
            || f === '--format'
            || f === '--out-dir'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--data' || f === '--data-dir') out.dataDir = resolve(val)
            else if (f === '--channel') channel = val.trim()
            else if (f === '--namespace') namespace = val.trim()
            else if (f === '--out-dir') outDir = resolve(val)
            else if (f === '--days') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 1) {
                out.error = '--days 必须是正整数'
                bad = true
                break
              }
              days = n
            } else if (f === '--hours') {
              const n = Number(val)
              if (!Number.isFinite(n) || n <= 0) {
                out.error = '--hours 必须是正数'
                bad = true
                break
              }
              hours = n
            } else if (f === '--limit') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 1 || n > 12) {
                out.error = '--limit 必须是 1..12 的整数'
                bad = true
                break
              }
              limit = n
            } else if (f === '--format') {
              if (val !== 'json' && val !== 'markdown' && val !== 'opml') {
                out.error = '--format 只支持 json、markdown 或 opml'
                bad = true
                break
              }
              format = val
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'export-pack',
          days,
          hours,
          limit,
          channel,
          ...(namespace ? { namespace } : {}),
          format,
          ...(outDir ? { outDir } : {}),
          json,
        }
      } else if (a === 'eval-accuracy') {
        let hours = 24
        let days = 30
        let channel: string | undefined
        let namespace: string | undefined
        let format: 'json' | 'markdown' = 'json'
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { format = 'json'; i++; continue }
          if (
            f === '--data'
            || f === '--data-dir'
            || f === '--hours'
            || f === '--days'
            || f === '--channel'
            || f === '--namespace'
            || f === '--format'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--data' || f === '--data-dir') out.dataDir = resolve(val)
            else if (f === '--channel') channel = val.trim()
            else if (f === '--namespace') namespace = val.trim()
            else if (f === '--hours') {
              const n = Number(val)
              if (!Number.isFinite(n) || n <= 0) {
                out.error = '--hours 必须是正数'
                bad = true
                break
              }
              hours = n
            } else if (f === '--days') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 1) {
                out.error = '--days 必须是正整数'
                bad = true
                break
              }
              days = n
            } else if (f === '--format') {
              if (val !== 'json' && val !== 'markdown') {
                out.error = '--format 只支持 json 或 markdown'
                bad = true
                break
              }
              format = val
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'eval-accuracy',
          hours,
          days,
          ...(channel ? { channel } : {}),
          ...(namespace ? { namespace } : {}),
          format,
        }
      } else if (a === 'collect-api-economics') {
        let baseUrl: string | undefined
        let token: string | undefined
        let db: string | undefined
        let outSnapshot: string | undefined
        let asOf: string | undefined
        let timeoutMs: number | undefined
        let dryRun = false
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--dry-run') { dryRun = true; i++; continue }
          if (f === '--json') { json = true; i++; continue }
          if (
            f === '--base-url'
            || f === '--url'
            || f === '--token'
            || f === '--db'
            || f === '--out-snapshot'
            || f === '--as-of'
            || f === '--timeout-ms'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--base-url' || f === '--url') baseUrl = val
            else if (f === '--token') token = val
            else if (f === '--db') db = resolve(val)
            else if (f === '--out-snapshot') outSnapshot = resolve(val)
            else if (f === '--as-of') {
              if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
                out.error = '--as-of 必须是 YYYY-MM-DD 格式'
                bad = true
                break
              }
              asOf = val
            } else if (f === '--timeout-ms') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 100) {
                out.error = '--timeout-ms 必须是 >= 100 的整数'
                bad = true
                break
              }
              timeoutMs = n
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        if (baseUrl && db) {
          out.error = '--base-url 和 --db 不能同时指定（请二选一：HTTP 服务或直连 SQLite）'
          continue
        }
        out.command = {
          kind: 'collect-api-economics',
          ...(baseUrl ? { baseUrl } : {}),
          ...(token ? { token } : {}),
          ...(db ? { db } : {}),
          ...(outSnapshot ? { outSnapshot } : {}),
          ...(asOf ? { asOf } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          dryRun,
          json,
        }
      } else if (a === 'collect-primary-market') {
        let baseUrl: string | undefined
        let token: string | undefined
        let db: string | undefined
        let snapshotsDir: string | undefined
        let dealsDir: string | undefined
        let cnDealsFile: string | undefined
        let cockpitJson: string | undefined
        let outPrimaryMarketDir: string | undefined
        let outSnapshot: string | undefined
        let asOf: string | undefined
        let timeoutMs: number | undefined
        let skipSec = false
        let skipCn = false
        let dryRun = false
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--skip-sec') { skipSec = true; i++; continue }
          if (f === '--skip-cn') { skipCn = true; i++; continue }
          if (f === '--dry-run') { dryRun = true; i++; continue }
          if (f === '--json') { json = true; i++; continue }
          if (
            f === '--base-url'
            || f === '--url'
            || f === '--token'
            || f === '--db'
            || f === '--snapshots-dir'
            || f === '--deals-dir'
            || f === '--cn-deals-file'
            || f === '--cockpit-json'
            || f === '--out-primary-market-dir'
            || f === '--out-snapshot'
            || f === '--as-of'
            || f === '--timeout-ms'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--base-url' || f === '--url') baseUrl = val
            else if (f === '--token') token = val
            else if (f === '--db') db = resolve(val)
            else if (f === '--snapshots-dir') snapshotsDir = resolve(val)
            else if (f === '--deals-dir') dealsDir = resolve(val)
            else if (f === '--cn-deals-file') cnDealsFile = resolve(val)
            else if (f === '--cockpit-json') cockpitJson = resolve(val)
            else if (f === '--out-primary-market-dir') outPrimaryMarketDir = resolve(val)
            else if (f === '--out-snapshot') outSnapshot = resolve(val)
            else if (f === '--as-of') {
              if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
                out.error = '--as-of 必须是 YYYY-MM-DD 格式'
                bad = true
                break
              }
              asOf = val
            } else if (f === '--timeout-ms') {
              const n = Number(val)
              if (!Number.isInteger(n) || n < 100) {
                out.error = '--timeout-ms 必须是 >= 100 的整数'
                bad = true
                break
              }
              timeoutMs = n
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        if (baseUrl && db) {
          out.error = '--base-url 和 --db 不能同时指定（请二选一：HTTP 服务或直连 SQLite）'
          continue
        }
        out.command = {
          kind: 'collect-primary-market',
          ...(baseUrl ? { baseUrl } : {}),
          ...(token ? { token } : {}),
          ...(db ? { db } : {}),
          ...(snapshotsDir ? { snapshotsDir } : {}),
          ...(dealsDir ? { dealsDir } : {}),
          ...(cnDealsFile ? { cnDealsFile } : {}),
          ...(cockpitJson ? { cockpitJson } : {}),
          ...(outPrimaryMarketDir ? { outPrimaryMarketDir } : {}),
          ...(outSnapshot ? { outSnapshot } : {}),
          ...(asOf ? { asOf } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          skipSec,
          skipCn,
          dryRun,
          json,
        }
      } else if (a === 'export-hotfix') {
        let baseUrl: string | undefined
        let token: string | undefined
        let id: string | undefined
        let outDir: string | undefined
        let markSynced = false
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--mark-synced') { markSynced = true; i++; continue }
          if (f === '--json') { json = true; i++; continue }
          if (
            f === '--base-url'
            || f === '--url'
            || f === '--token'
            || f === '--id'
            || f === '--out-dir'
          ) {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--base-url' || f === '--url') baseUrl = val
            else if (f === '--token') token = val
            else if (f === '--id') id = val.trim()
            else if (f === '--out-dir') outDir = resolve(val)
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'export-hotfix',
          ...(baseUrl ? { baseUrl } : {}),
          ...(token ? { token } : {}),
          ...(id ? { id } : {}),
          ...(outDir ? { outDir } : {}),
          markSynced,
          json,
        }
      } else if (a === 'skills') {
        const verb = argv[i + 1]
        if (verb !== 'install') {
          out.error = '用法：stream skills install [--url <baseUrl>] [--token <tok>] [--hosts claude-code,codex] [--json]'
          continue
        }
        i++
        let url: string | undefined
        let token: string | undefined
        let hosts: SkillHost[] | undefined
        let json = false
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f === '--json') { json = true; i++; continue }
          if (f === '--url' || f === '--token' || f === '--hosts') {
            const val = inl ?? argv[i + 2]
            if (!val || (inl === undefined && val.startsWith('-'))) {
              out.error = `${f} 需要一个值`
              bad = true
              break
            }
            if (f === '--url') url = val
            else if (f === '--token') token = val
            else {
              const parsed = val.split(',').map((s) => s.trim()).filter(Boolean)
              const invalid = parsed.filter((h) => !SKILL_HOSTS_SET.has(h))
              if (invalid.length || parsed.length === 0) {
                out.error = `--hosts 只支持 claude-code,codex（收到：${val}）`
                bad = true
                break
              }
              hosts = parsed as SkillHost[]
            }
            i += inl === undefined ? 2 : 1
            continue
          }
          break
        }
        if (bad) continue
        out.command = {
          kind: 'skills-install',
          ...(url ? { url } : {}),
          ...(token ? { token } : {}),
          ...(hosts ? { hosts } : {}),
          json,
        }
      } else if (a === 'restart') {
        out.command = { kind: 'restart', force: false } // `--force` 在循环结束后挂上
      } else if (a === 'recipe') {
        const verb = argv[i + 1]
        const id = argv[i + 2]
        if (!verb || verb.startsWith('-')) {
          out.error = `用法：stream recipe run <recipe id> [--param k=v]… [--yes]\n      stream recipe contribute <recipe id> [--step <label> | --area <名字>]`
          continue
        }
        if (verb !== 'contribute' && verb !== 'run') {
          out.error = `recipe 子命令只认 run / contribute：stream recipe run <recipe id> [--param k=v]… [--yes] | stream recipe contribute <recipe id> [--step <label> | --area <名字>]`
          continue
        }
        if (!id || id.startsWith('-')) {
          out.error = verb === 'run'
            ? `用法：stream recipe run <recipe id> [--param 名字=值]… [--yes] [--json]`
            : `用法：stream recipe contribute <recipe id> [--step <label> | --area <名字>]`
          continue
        }
        i += 2
        if (verb === 'run') {
          const params: Record<string, string> = {}
          let yes = false
          let json = false
          let bad = false
          while (i + 1 < argv.length) {
            const f = argv[i + 1]
            if (f === '--yes' || f === '-y') { yes = true; i++; continue }
            if (f === '--json') { json = true; i++; continue }
            if (f === '--param') {
              const kv = argv[i + 2]
              const eqAt = kv?.indexOf('=') ?? -1
              if (!kv || kv.startsWith('-') || eqAt <= 0) {
                out.error = `--param 要跟 名字=值，例如 --param contact=张三`
                bad = true
                break
              }
              params[kv.slice(0, eqAt)] = kv.slice(eqAt + 1)
              i += 2
              continue
            }
            break
          }
          if (bad) continue
          out.command = { kind: 'recipe-run', sourceId: id, params, yes, json }
          continue
        }
        let step: string | undefined
        let area: string | undefined
        let bad = false
        while (argv[i + 1] === '--step' || argv[i + 1] === '--area') {
          const f = argv[i + 1]
          const val = argv[i + 2]
          i += 2
          if (!val || val.startsWith('-')) {
            out.error = f === '--step' ? `--step 要跟一个步骤 label` : `--area 要跟一个区域名字`
            bad = true
            break
          }
          if (f === '--step') step = val
          else area = val
        }
        if (bad) continue
        if (step !== undefined && area !== undefined) {
          out.error = `--step 和 --area 只能给一个`
          continue
        }
        out.command = { kind: 'recipe-contribute', sourceId: id, ...(step && { step }), ...(area && { area }) }
      } else if (a === 'cdp-bind') {
        let cdpUrl: string | undefined
        let serverUrl: string | undefined
        let stateFile: string | undefined
        let bad = false
        while (i + 1 < argv.length) {
          const raw = argv[i + 1]!
          const [f, inl] = splitFlag(raw)
          if (f !== '--cdp' && f !== '--server' && f !== '--state') break
          const val = inl ?? argv[i + 2]
          if (!val || (inl === undefined && val.startsWith('-'))) {
            out.error = `${f} 要一个值`
            bad = true
            break
          }
          if (f === '--cdp') cdpUrl = val
          else if (f === '--server') serverUrl = val
          else stateFile = resolve(val)
          i += inl === undefined ? 2 : 1
        }
        if (bad) continue
        if (!serverUrl || !stateFile) {
          out.error = '用法：stream cdp-bind --server <url> --state <file> [--cdp <url>]'
          continue
        }
        out.command = { kind: 'cdp-bind', ...(cdpUrl ? { cdpUrl } : {}), serverUrl, stateFile }
        continue
      } else if (a === 'update') {
        const names: string[] = []
        let yes = false
        while (i + 1 < argv.length) {
          const n = argv[i + 1]!
          if (n === '--yes') { yes = true; i++; continue }
          if (n.startsWith('-')) break
          names.push(n)
          i++
        }
        const versioned = names.find((n) => parsePackageSpec(n).version)
        if (versioned) {
          out.error = `update 不接受版本号（装的永远是 npm 上最新那版）：stream update ${parsePackageSpec(versioned).name}`
          continue
        }
        out.command = { kind: 'update', names, yes }
      } else {
        const next = argv[i + 1]
        if (!next || next.startsWith('-')) {
          out.error = `${a} 要一个包名，例如 stream ${a} @streamapp/netdisk`
          continue
        }
        i++
        const { name, version } = parsePackageSpec(next)
        if (a === 'remove' && version) {
          out.error = `remove 不接受版本号（装着的就那一份）：stream remove ${name}`
          continue
        }
        out.command = a === 'add' ? { kind: 'add', name, ...(version && { version }) } : { kind: 'remove', name }
      }
    } else {
      out.unknown.push(a)
    }
  }

  const cmd = out.command
  if (restartFlag !== undefined) {
    if (cmd && (cmd.kind === 'add' || cmd.kind === 'remove' || cmd.kind === 'update')) cmd.restart = restartFlag
    else out.unknown.push(restartFlagArg!)
  }
  if (force) {
    if (cmd?.kind === 'restart' || cmd?.kind === 'init') cmd.force = true
    else out.unknown.push('--force')
  }
  return out
}

/** 可写状态目录：默认 `~/.stream`；显式设置 `STREAM_DATA_DIR` 时优先采用。 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const explicit = env.STREAM_DATA_DIR
  if (explicit && explicit.trim()) return resolve(explicit)
  return join(home, '.stream')
}

export const HELP = `stream — Headless AI Agent Data Middleware (L1–L5)

Usage:
  stream init [--preset ai-investing|osint-core|security-bounty] [--dir <path>] [--force]
                                            Initialize headless config.yaml, 0600 api-token,
                                            optional starter-pack.json & MCP client snippets
  stream serve [--port <n>] [--host <addr>] [--data <dir>]
                                            Start the headless HTTP CaaS API (/api/v1/*) & MCP server
                                            (bare \`stream\` is an alias for \`stream serve\`)
  stream mcp [--profile middleware|legacy]  Stdio MCP shim (default middleware → /api/mcp/v1 with
                                            404 fallback to /api/mcp; auto-starts daemon if absent)
  stream import <horizon|opml|substack|osint> [fileOrSlug] [--apply] [--url <baseUrl>] [--token <tok>] [--json]
                                            Dry-run locally (works offline) or --apply to POST /api/v1/sources/import
  stream read <url> [--format markdown|json]
                                            Extract clean article markdown/JSON via Readability + boilerplate-guard
  stream query <graph|records> [options] [--url <baseUrl>] [--token <tok>] [--json]
                                            Query GET /api/v1/graph/beliefs or GET /api/v1/schemas/:id/records
                                            Options: --schema, --namespace, --entity, --since, --as-of, --camp, --limit, --format
  stream doctor [--url <baseUrl>] [--token <tok>] [--json]
                                            Check Node 20+, /api/health (browserBackend), knowledge.db,
                                            api-token, and any-use relay reachability
  stream cycle [--data-dir <dir>] [--monitors-file <path>] [--source-meta-file <path>]
               [--channel <id-or-label>]... [--namespace <ns>] [--since-hours <n>]
               [--llm-base-url <url>] [--llm-model <model>] [--llm-api-key-file <path>]
               [--dispatch-webhooks] [--dry-run] [--json]
                                            Run one L2–L5 middleware batch cycle (harvest -> attribution/
                                            clustering -> L3 knowledge.db + L5 health -> monitors -> webhooks)
  stream digest [--data-dir <dir>] [--hours <n>] [--limit <1..12>] [--namespace <ns>]
                [--format json|markdown] [--json]
                                            Build compressed daily top 5–8 digest + L4 blindspot + L3 contradictions
  stream export-pack [--data-dir <dir>] [--days <n>] [--hours <n>] [--limit <1..12>]
                     [--channel <id-or-label>] [--namespace <ns>] [--format json|markdown|opml]
                     [--out-dir <dir>] [--json]
                                            Export sanitized pinned-post pack (30-day table, 24h digest, OPML 2.0)
  stream eval-accuracy [--data-dir <dir>] [--hours <n>] [--days <n>] [--channel <id-or-label>]
                       [--namespace <ns>] [--format json|markdown] [--json]
                                            Run reproducible 100-point Accuracy Rubric v1.1 evaluation (target >= 85)
  stream collect-api-economics [--base-url <url>] [--token <tok>] [--db <path>]
                               [--out-snapshot <path>] [--as-of <YYYY-MM-DD>]
                               [--timeout-ms <n>] [--dry-run] [--json]
                                            Collect OpenRouter + Requesty API pricing & usage telemetry,
                                            compute 1GW GB300 ROIC weighted indices, and idempotently
                                            upsert api_weighted_index / api_usage_snapshots /
                                            api_model_prices_monthly custom schemas
  stream collect-primary-market [--base-url <url>] [--token <tok>] [--db <path>]
                                [--snapshots-dir <dir>] [--deals-dir <dir>] [--cn-deals-file <path>]
                                [--cockpit-json <path>] [--out-primary-market-dir <dir>]
                                [--out-snapshot <path>] [--as-of <YYYY-MM-DD>] [--timeout-ms <n>]
                                [--skip-sec] [--skip-cn] [--dry-run] [--json]
                                            Collect overseas + China primary-market portfolios, SEC L1
                                            filings (Form D / N-PORT / 13F-HR / XBRL), funding rounds &
                                            metrics, idempotently upsert pm_* custom schemas, and
                                            optionally export backflow summary.json
  stream export-hotfix [--base-url http://127.0.0.1:8900] [--token <tok>] [--id <id>]
                       [--out-dir <dir>] [--mark-synced] [--json]
                                            Export runtime hotfix unified diffs & patched recipes
                                            from /api/interventions/hotfixes for Git sync-back
  stream skills install [--url <baseUrl>] [--token <tok>] [--hosts claude-code,codex] [--json]
                                            Install Stream agent skills (POST /api/skills/install or local fallback)
  stream add <pkg>[@<ver>] [--restart|--no-restart]
                                            Install a capability / recipe package
  stream remove <pkg> [--restart|--no-restart]
                                            Remove an installed package
  stream update [<pkg>…] [--yes] [--restart|--no-restart]
                                            Update built-in / installed packages to npm latest
  stream restart [--force]                  Restart the running headless daemon (POST /api/restart)
  stream recipe run <id> [--param k=v]… [--yes] [--json]
                                            Run an action recipe without an agent in the loop
  stream recipe contribute <id> [--step <label> | --area <name>]
                                            Contribute local recipe fixes upstream
  stream cdp-bind --server <url> --state <file> [--cdp <url>]
                                            Bind a remote Chromium via CDP (pairing code read from stdin)

Global flags:
  --port, -p <n>     Listening or target daemon port (default 8900)
  --host <addr>      Listening bind address for serve (default :: dual-stack)
  --data <dir>       Writable state root (default ~/.stream; holds knowledge.db & api-token)
  --version, -v      Print CLI version
  --help, -h         Print this help

Quick verification checklist:
  1. stream init --preset ai-investing && stream serve
  2. stream doctor
     → /api/health returns {"ok":true,"browserBackend":"any-use"}
     → For login-gated sites, configure ANY_USE_RELAYS or ~/.config/any-use/relays.json
  3. stream import horizon config.json --apply
  4. Connect MCP:
     claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1
     (or stdio: claude mcp add stream -- stream mcp)
  5. stream skills install
     → check via curl -s 127.0.0.1:8900/api/skills

Docs & guides:
  npm docs @streamapp/stream   |   https://www.npmjs.com/package/@streamapp/stream
  https://github.com/JaggerH/stream
`

/** 启动前要塞进环境的那几个值（独立成函数以便单测）。 */
export function envForServer(
  opts: CliOptions,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const host = opts.host ?? (opts.command?.kind === 'serve' ? opts.command.host : undefined)
  return {
    ...base,
    STREAM_DATA_DIR: opts.dataDir ?? defaultDataDir(base),
    ...(opts.port ? { STREAM_PORT: String(opts.port) } : {}),
    ...(host ? { STREAM_HOST: host } : {}),
  }
}

// Allow running `tsx src/install/cli.ts ...` directly (e.g. `pnpm stream <cmd>`) without
// double-executing when bundled into `cli/bin/stream.mjs` or imported by unit tests.
const isDirectCliTsRun =
  !process.env.VITEST
  && Boolean(process.argv[1])
  && basename(fileURLToPath(import.meta.url)) === 'cli.ts'
  && resolve(process.argv[1]!) === resolve(fileURLToPath(import.meta.url))

if (isDirectCliTsRun) {
  void import('./cli-entry.ts')
}
