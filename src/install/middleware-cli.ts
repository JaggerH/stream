/**
 * Unified Headless Middleware CLI subcommands:
 * - `stream import <horizon|opml|substack|osint> [fileOrSlug] [--apply]`
 * - `stream read <url> [--format markdown|json]`
 * - `stream query <graph|records> [options]`
 * - `stream doctor [--url <baseUrl>] [--token <tok>] [--json]`
 * - `stream skills install [--url <baseUrl>] [--token <tok>] [--json]`
 */
import Database from 'better-sqlite3'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { safeFetchText } from '../adapters/safe-fetch.ts'
import { htmlToMarkdown } from '../content/article-text.ts'
import { guardArticleText } from '../content/boilerplate-guard.ts'
import { extractArticleFromHtml } from '../content/extract.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { importSources, type ImportFormat } from '../middleware/importers/index.ts'
import {
  buildDailyDigest,
  renderDailyDigestMarkdown,
} from '../middleware/digest.ts'
import { buildPinnedExportPack } from '../middleware/export-pack.ts'
import {
  evaluateAccuracy,
  renderAccuracyEvalMarkdown,
} from '../middleware/accuracy-eval.ts'
import {
  buildApiEconomicsSnapshot,
  collectApiEconomics,
  type ApiEconomicsSnapshot,
} from '../middleware/api-economics.ts'
import {
  buildPrimaryMarketSnapshot,
  collectPrimaryMarket,
  type PrimaryMarketSnapshot,
} from '../middleware/primary-market.ts'
import {
  runMiddlewareCycle,
  type MiddlewareCycleReport,
  type MonitorsConfig,
  type SourceMetaFile,
} from '../middleware/cycle.ts'
import type { SafeFetchResponseFn } from '../middleware/diff/poller.ts'
import type { LlmClientConfig } from '../intelligence/index.ts'
import type { WebhookFetch } from '../webhooks/index.ts'
import { resolveAnyUseLauncherOptions } from '../replay/omni-use-launcher.ts'
import {
  ALL_HOSTS,
  installSkills,
  materializeSkills,
  type HostResult,
  type SkillHost,
} from '../skills/install.ts'
import { SKILLS_ROOT_REL } from '../skills/shipped.ts'
import { defaultDataDir } from './cli.ts'
import { DEFAULT_BACKEND_URL } from './mcp-command.ts'

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
}

export interface SharedMiddlewareDeps {
  fetch?: typeof globalThis.fetch
  env?: NodeJS.ProcessEnv
  port?: number
  dataDir?: string
  homeDir?: string
  io?: CliIo
}

export function resolveBackendBaseUrl(
  explicitUrl: string | undefined,
  deps: Pick<SharedMiddlewareDeps, 'env' | 'port'>,
): string {
  const env = deps.env ?? process.env
  const raw = explicitUrl?.trim()
    || (deps.port ? `http://127.0.0.1:${deps.port}` : undefined)
    || env.STREAM_BACKEND_URL?.trim()
    || DEFAULT_BACKEND_URL
  return raw.replace(/\/+$/, '')
}

export function resolveApiToken(
  explicitToken: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const tok = explicitToken?.trim() || env.STREAM_API_TOKEN?.trim()
  return tok || undefined
}

function authHeaders(token: string | undefined, jsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {}
  if (jsonBody) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

// ── 1. stream import ─────────────────────────────────────────────────────────────

export interface ImportCommand {
  kind: 'import'
  format: ImportFormat
  target?: string
  apply: boolean
  url?: string
  token?: string
  json: boolean
  categories?: string[]
}

export async function runImportCommand(
  cmd: ImportCommand,
  deps: SharedMiddlewareDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? globalThis.fetch

  let content: string | undefined
  let categories = cmd.categories

  if (cmd.format === 'horizon' || cmd.format === 'opml') {
    if (!cmd.target) {
      io.stderr(`stream import: format "${cmd.format}" requires a file path`)
      return 2
    }
    const candidatePath = resolve(cmd.target)
    if (existsSync(candidatePath)) {
      content = readFileSync(candidatePath, 'utf8')
    } else if (
      (cmd.format === 'horizon' && cmd.target.trim().startsWith('{'))
      || (cmd.format === 'opml' && /<(?:opml|\?xml)/i.test(cmd.target.trim()))
    ) {
      content = cmd.target
    } else {
      io.stderr(`stream import: file not found: ${cmd.target}`)
      return 2
    }
  } else if (cmd.format === 'substack') {
    if (!cmd.target) {
      io.stderr('stream import: format "substack" requires a publication URL or slug')
      return 2
    }
    content = cmd.target
  } else if (cmd.format === 'osint') {
    if (!categories?.length && cmd.target) {
      categories = cmd.target.split(',').map((s) => s.trim()).filter(Boolean)
    }
  }

  // Local dry-run (offline-capable, no daemon required)
  if (!cmd.apply) {
    try {
      const result = importSources({
        format: cmd.format,
        ...(content !== undefined ? { content } : {}),
        ...(categories?.length ? { categories } : {}),
      })
      if (cmd.json) {
        io.stdout(JSON.stringify({ ok: true, applied: false, data: result }, null, 2))
        return 0
      }
      io.stdout(`[dry-run] format=${result.format} sources=${result.sources.length} warnings=${result.warnings.length}`)
      for (const src of result.sources) {
        io.stdout(`  - ${src.sourceId}  [${src.adapter}]  ${src.name}  ${src.url}`)
      }
      for (const w of result.warnings) {
        io.stderr(`  warn: ${w}`)
      }
      io.stdout('Pass --apply to submit these sources to a running Stream server.')
      return 0
    } catch (err) {
      io.stderr(`stream import: ${(err as Error).message}`)
      return 2
    }
  }

  // Apply to running server via POST /api/v1/sources/import
  const base = resolveBackendBaseUrl(cmd.url, deps)
  const token = resolveApiToken(cmd.token, env)
  try {
    const res = await fetchImpl(`${base}/api/v1/sources/import`, {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify({
        format: cmd.format,
        ...(content !== undefined ? { content } : {}),
        ...(categories?.length ? { categories } : {}),
        apply: true,
      }),
    })
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      error?: string
      data?: { format?: string; sources?: Array<{ sourceId?: string; id?: string; adapter: string; name: string; url: string }>; warnings?: string[] }
    }
    if (!res.ok || body.ok === false) {
      io.stderr(`stream import --apply failed (HTTP ${res.status}): ${body.error ?? res.statusText}`)
      return 1
    }
    if (cmd.json) {
      io.stdout(JSON.stringify({ ...body, applied: true }, null, 2))
      return 0
    }
    const sources = body.data?.sources ?? []
    const warnings = body.data?.warnings ?? []
    io.stdout(`[applied] ${base}/api/v1/sources/import format=${body.data?.format ?? cmd.format} sources=${sources.length} warnings=${warnings.length}`)
    for (const src of sources) {
      io.stdout(`  - ${src.sourceId ?? src.id ?? 'source'}  [${src.adapter}]  ${src.name}  ${src.url}`)
    }
    for (const w of warnings) {
      io.stderr(`  warn: ${w}`)
    }
    return 0
  } catch (err) {
    io.stderr(`stream import: cannot reach ${base} (${(err as Error).message})`)
    return 5
  }
}

// ── 2. stream read <url> ─────────────────────────────────────────────────────────

export interface ReadCommand {
  kind: 'read'
  url: string
  format: 'markdown' | 'json'
}

export interface ReadCommandDeps extends SharedMiddlewareDeps {
  fetchPage?: (url: string) => Promise<{ html: string; finalUrl: string } | null>
}

export async function runReadCommand(
  cmd: ReadCommand,
  deps: ReadCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  try {
    const parsed = new URL(cmd.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      io.stderr(`stream read: URL must use http:// or https:// (got ${cmd.url})`)
      return 2
    }
  } catch {
    io.stderr(`stream read: invalid URL "${cmd.url}"`)
    return 2
  }

  const fetchPage = deps.fetchPage ?? ((u: string) => safeFetchText(u))
  let page: { html: string; finalUrl: string } | null
  try {
    page = await fetchPage(cmd.url)
  } catch (err) {
    io.stderr(`stream read: fetch failed for ${cmd.url}: ${(err as Error).message}`)
    return 1
  }

  if (!page?.html) {
    const msg = `unable to fetch HTML from ${cmd.url} (for JS-rendered or login-gated pages, use any-use)`
    if (cmd.format === 'json') {
      io.stdout(JSON.stringify({ ok: false, url: cmd.url, error: msg }))
    } else {
      io.stderr(`stream read: ${msg}`)
    }
    return 1
  }

  const article = extractArticleFromHtml(page.html, page.finalUrl)
  if (!article?.html) {
    const msg = `no readable article body extracted from ${page.finalUrl} (for JS-rendered or login-gated pages, use any-use)`
    if (cmd.format === 'json') {
      io.stdout(JSON.stringify({ ok: false, url: page.finalUrl, error: msg }))
    } else {
      io.stderr(`stream read: ${msg}`)
    }
    return 1
  }

  const rawMarkdown = htmlToMarkdown(article.html)
  const guarded = guardArticleText(rawMarkdown)
  if (!guarded.ok) {
    const msg = `blocked by boilerplate-guard (${guarded.reason ?? 'boilerplate'}) — for JS-rendered or login-gated pages, use any-use`
    if (cmd.format === 'json') {
      io.stdout(JSON.stringify({ ok: false, url: article.sourceUrl, reason: guarded.reason, error: msg }))
    } else {
      io.stderr(`stream read: ${msg}`)
    }
    return 1
  }

  if (cmd.format === 'json') {
    io.stdout(JSON.stringify({
      ok: true,
      url: article.sourceUrl,
      title: article.title,
      author: article.author,
      published: article.published,
      domain: article.domain,
      wordCount: article.wordCount,
      markdown: guarded.text,
    }, null, 2))
    return 0
  }

  const header: string[] = []
  if (article.title) header.push(`# ${article.title}`)
  const metaParts: string[] = []
  if (article.author) metaParts.push(`Author: ${article.author}`)
  if (article.published) metaParts.push(`Published: ${article.published}`)
  metaParts.push(`Source: ${article.sourceUrl}`)
  if (metaParts.length) header.push(metaParts.join(' | '))
  io.stdout(header.length ? `${header.join('\n')}\n\n${guarded.text}` : guarded.text)
  return 0
}

// ── 3. stream query <graph|records> ──────────────────────────────────────────────

export interface QueryCommand {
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

function formatRecordsMarkdown(schemaId: string, rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return `# ${schemaId}\n\n(no matching records)`
  const lines: string[] = [`# ${schemaId} (${rows.length} record${rows.length === 1 ? '' : 's'})`, '']
  for (const row of rows) {
    const payload = (row.data && typeof row.data === 'object' ? row.data : row) as Record<string, unknown>
    const pk = row.primaryKey ?? row.primary_key ?? payload.id ?? ''
    const title = payload.headline ?? payload.title ?? payload.name ?? pk
    const ts = row.observedAt ?? row.observed_at ?? row.updatedAt ?? row.updated_at ?? ''
    lines.push(`- **${String(title || pk || 'record')}**${ts ? ` (${String(ts)})` : ''}`)
    const preview = Object.entries(payload)
      .filter(([k]) => !['headline', 'title', 'name'].includes(k))
      .slice(0, 6)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' · ')
    if (preview) lines.push(`  ${preview}`)
  }
  return lines.join('\n')
}

export async function runQueryCommand(
  cmd: QueryCommand,
  deps: SharedMiddlewareDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const base = resolveBackendBaseUrl(cmd.url, deps)
  const token = resolveApiToken(cmd.token, env)

  let endpoint: string
  if (cmd.target === 'graph') {
    const params = new URLSearchParams()
    if (cmd.namespace) params.set('namespace', cmd.namespace)
    if (cmd.entity) params.set('entityQuery', cmd.entity)
    if (cmd.asOf) params.set('asOfValidAt', cmd.asOf)
    if (cmd.camp) params.set('campTag', cmd.camp)
    if (cmd.limit !== undefined) params.set('limit', String(cmd.limit))
    params.set('format', cmd.format)
    endpoint = `${base}/api/v1/graph/beliefs?${params.toString()}`
  } else {
    if (!cmd.schema) {
      io.stderr('stream query records: missing required --schema <schemaId>')
      return 2
    }
    const params = new URLSearchParams()
    if (cmd.since) params.set('since', cmd.since)
    if (cmd.where) params.set('where', cmd.where)
    if (cmd.limit !== undefined) params.set('limit', String(cmd.limit))
    const qs = params.toString()
    endpoint = `${base}/api/v1/schemas/${encodeURIComponent(cmd.schema)}/records${qs ? `?${qs}` : ''}`
  }

  try {
    const res = await fetchImpl(endpoint, { headers: authHeaders(token) })
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      error?: string
      format?: string
      data?: unknown
    }
    if (!res.ok || body.ok === false) {
      io.stderr(`stream query failed (HTTP ${res.status}): ${body.error ?? res.statusText}`)
      return 1
    }
    if (cmd.format === 'json') {
      io.stdout(JSON.stringify(body, null, 2))
      return 0
    }
    if (cmd.target === 'graph') {
      if (typeof body.data === 'string') {
        io.stdout(body.data.trim() ? body.data : '(no matching beliefs)')
      } else {
        io.stdout(JSON.stringify(body.data ?? [], null, 2))
      }
      return 0
    }
    const rows = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : []
    io.stdout(formatRecordsMarkdown(cmd.schema!, rows))
    return 0
  } catch (err) {
    io.stderr(`stream query: cannot reach ${base} (${(err as Error).message})`)
    return 5
  }
}

// ── 4. stream doctor ─────────────────────────────────────────────────────────────

export interface DoctorCommand {
  kind: 'doctor'
  url?: string
  token?: string
  json: boolean
}

export interface DoctorCheck {
  name: string
  status: 'pass' | 'warn' | 'fail'
  detail: string
  meta?: Record<string, unknown>
}

export interface DoctorCommandDeps extends SharedMiddlewareDeps {
  nodeVersion?: string
}

function findExistingPath(candidates: string[]): string | undefined {
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return undefined
}

function checkTokenConfig(dataDir: string, explicitToken: string | undefined, env: NodeJS.ProcessEnv): DoctorCheck {
  const fromArgOrEnv = resolveApiToken(explicitToken, env)
  if (fromArgOrEnv) {
    return {
      name: 'api_token',
      status: 'pass',
      detail: explicitToken ? 'configured via --token' : 'configured via STREAM_API_TOKEN',
      meta: { source: explicitToken ? 'flag' : 'env' },
    }
  }
  const tokenFile = findExistingPath([join(dataDir, 'api-token'), join(dataDir, 'data', 'api-token')])
  if (tokenFile) {
    const content = readFileSync(tokenFile, 'utf8').trim()
    if (content) {
      const mode = statSync(tokenFile).mode & 0o777
      const tight = process.platform === 'win32' || (mode & 0o077) === 0
      return {
        name: 'api_token',
        status: tight ? 'pass' : 'warn',
        detail: tight
          ? `present at ${tokenFile} (mode 0${mode.toString(8)})`
          : `present at ${tokenFile} but permissions are 0${mode.toString(8)} (recommend 0600)`,
        meta: { source: 'file', path: tokenFile, mode: `0${mode.toString(8)}` },
      }
    }
  }
  const cfgPath = findExistingPath([join(dataDir, 'config.yaml')])
  if (cfgPath) {
    try {
      const parsed = parseYaml(readFileSync(cfgPath, 'utf8')) as { api_token?: string } | null
      if (parsed?.api_token?.trim()) {
        return {
          name: 'api_token',
          status: 'pass',
          detail: `configured in ${cfgPath}`,
          meta: { source: 'config.yaml', path: cfgPath },
        }
      }
    } catch {
      // ignore malformed YAML here
    }
  }
  return {
    name: 'api_token',
    status: 'warn',
    detail: `no api-token found under ${dataDir} (run \`stream init\` to generate a 0600 token)`,
  }
}

export async function runDoctorCommand(
  cmd: DoctorCommand,
  deps: DoctorCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const homeDir = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, homeDir))
  const base = resolveBackendBaseUrl(cmd.url, deps)
  const token = resolveApiToken(cmd.token, env)

  const checks: DoctorCheck[] = []

  // 1. Node.js version (>= 20)
  const nodeVer = deps.nodeVersion ?? process.versions.node
  const major = Number(nodeVer.split('.')[0])
  checks.push({
    name: 'node_version',
    status: Number.isFinite(major) && major >= 20 ? 'pass' : 'fail',
    detail: Number.isFinite(major) && major >= 20
      ? `Node.js v${nodeVer} (>= 20 required)`
      : `Node.js v${nodeVer} is too old (Node 20+ required)`,
    meta: { version: nodeVer, major },
  })

  // 2. Running Stream daemon `/api/health` (`browserBackend`)
  try {
    const res = await fetchImpl(`${base}/api/health`, {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(2500),
    })
    if (res.ok) {
      const health = (await res.json().catch(() => ({}))) as { ok?: boolean; browserBackend?: string }
      const backend = health.browserBackend ?? 'unknown'
      checks.push({
        name: 'daemon_health',
        status: health.ok ? 'pass' : 'fail',
        detail: health.ok
          ? `${base}/api/health ok (browserBackend=${backend})`
          : `${base}/api/health returned ok=false`,
        meta: { url: `${base}/api/health`, ok: Boolean(health.ok), browserBackend: backend },
      })
    } else {
      checks.push({
        name: 'daemon_health',
        status: 'fail',
        detail: `${base}/api/health returned HTTP ${res.status}`,
        meta: { url: `${base}/api/health`, status: res.status },
      })
    }
  } catch (err) {
    checks.push({
      name: 'daemon_health',
      status: 'fail',
      detail: `unreachable at ${base}/api/health (${(err as Error).message}) — start with \`stream serve\``,
      meta: { url: `${base}/api/health` },
    })
  }

  // 3. `knowledge.db` presence
  const dbPath = findExistingPath([join(dataDir, 'knowledge.db'), join(dataDir, 'data', 'knowledge.db')])
  if (dbPath) {
    const sizeBytes = statSync(dbPath).size
    checks.push({
      name: 'knowledge_db',
      status: 'pass',
      detail: `found at ${dbPath} (${sizeBytes} bytes)`,
      meta: { path: dbPath, sizeBytes },
    })
  } else {
    checks.push({
      name: 'knowledge_db',
      status: 'warn',
      detail: `not created yet under ${dataDir} (created automatically on first \`stream serve\`)`,
      meta: { expectedPath: join(dataDir, 'knowledge.db') },
    })
  }

  // 4. API token status
  checks.push(checkTokenConfig(dataDir, cmd.token, env))

  // 5. `any-use` relay discovery & reachability
  let relayUrl: string | undefined
  let relayToken: string | undefined
  try {
    const resolved = resolveAnyUseLauncherOptions({ env, homeDir })
    relayUrl = resolved.relayUrl
    relayToken = resolved.relayToken
  } catch {
    // Not configured
  }

  if (!relayUrl) {
    checks.push({
      name: 'any_use_relay',
      status: 'warn',
      detail: 'not configured (public sources work; set ANY_USE_RELAYS or ~/.config/any-use/relays.json for login-gated capture)',
    })
  } else {
    try {
      const res = await fetchImpl(`${relayUrl}/health`, {
        headers: authHeaders(relayToken),
        signal: AbortSignal.timeout(2500),
      })
      if (res.ok) {
        checks.push({
          name: 'any_use_relay',
          status: 'pass',
          detail: `reachable at ${relayUrl}`,
          meta: { relayUrl, status: res.status },
        })
      } else if (res.status === 401 || res.status === 403) {
        checks.push({
          name: 'any_use_relay',
          status: 'warn',
          detail: `reachable at ${relayUrl} but auth rejected (HTTP ${res.status}) — check ANY_USE_RELAY_TOKEN`,
          meta: { relayUrl, status: res.status },
        })
      } else {
        checks.push({
          name: 'any_use_relay',
          status: 'warn',
          detail: `${relayUrl}/health returned HTTP ${res.status}`,
          meta: { relayUrl, status: res.status },
        })
      }
    } catch (err) {
      checks.push({
        name: 'any_use_relay',
        status: 'warn',
        detail: `configured (${relayUrl}) but unreachable (${(err as Error).message})`,
        meta: { relayUrl },
      })
    }
  }

  const ok = checks.every((c) => c.status !== 'fail')
  if (cmd.json) {
    io.stdout(JSON.stringify({ ok, checks }, null, 2))
  } else {
    io.stdout('Stream Middleware Doctor')
    for (const c of checks) {
      const badge = c.status === 'pass' ? '[PASS]' : c.status === 'warn' ? '[WARN]' : '[FAIL]'
      io.stdout(`  ${badge} ${c.name}: ${c.detail}`)
    }
  }
  return ok ? 0 : 1
}

// ── 5. stream skills install ─────────────────────────────────────────────────────

export interface SkillsInstallCommand {
  kind: 'skills-install'
  url?: string
  token?: string
  hosts?: SkillHost[]
  json: boolean
}

export interface SkillsInstallDeps extends SharedMiddlewareDeps {
  sourceRoot?: string
}

function findBundledSkillsRoot(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', 'resources'),
    resolve(here, '..', '..'),
    process.cwd(),
  ]
  for (const root of candidates) {
    if (existsSync(join(root, SKILLS_ROOT_REL))) return root
  }
  return undefined
}

function printSkillHosts(
  io: CliIo,
  dir: string,
  hosts: HostResult[],
  via: 'api' | 'local',
): void {
  io.stdout(`Installed Stream skills (${via}) → ${dir}`)
  for (const h of hosts) {
    const linked = h.landings.filter((l) => l.mode === 'link').length
    const copied = h.landings.filter((l) => l.mode === 'copy').length
    const skipped = h.landings.filter((l) => l.skipped).length
    io.stdout(`  ${h.host} (${h.root}): ${linked} linked, ${copied} copied, ${skipped} skipped`)
  }
}

export async function runSkillsInstallCommand(
  cmd: SkillsInstallCommand,
  deps: SkillsInstallDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const base = resolveBackendBaseUrl(cmd.url, deps)
  const token = resolveApiToken(cmd.token, env)

  // 1. Try running daemon POST /api/skills/install first
  try {
    const res = await fetchImpl(`${base}/api/skills/install`, {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify(cmd.hosts ? { hosts: cmd.hosts } : {}),
    })
    const body = (await res.json().catch(() => ({}))) as {
      dir?: string
      hosts?: HostResult[]
      error?: string
    }
    if (res.ok && body.dir && Array.isArray(body.hosts)) {
      if (cmd.json) {
        io.stdout(JSON.stringify({ ok: true, via: 'api', ...body }, null, 2))
      } else {
        printSkillHosts(io, body.dir, body.hosts, 'api')
      }
      return 0
    }
    io.stderr(`stream skills install failed (HTTP ${res.status}): ${body.error ?? res.statusText}`)
    return 1
  } catch {
    // Daemon unreachable — fall back to direct local skill installation
  }

  const sourceRoot = deps.sourceRoot ?? findBundledSkillsRoot()
  if (!sourceRoot) {
    io.stderr(`stream skills install: daemon unreachable at ${base} and bundled ${SKILLS_ROOT_REL} not found`)
    return 1
  }
  const home = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, home))
  try {
    const { dir } = materializeSkills({ sourceRoot, dataDir })
    const hosts = installSkills({ dataDir, home, hosts: cmd.hosts ?? ALL_HOSTS })
    if (cmd.json) {
      io.stdout(JSON.stringify({ ok: true, via: 'local', dir, hosts }, null, 2))
    } else {
      printSkillHosts(io, dir, hosts, 'local')
    }
    return 0
  } catch (err) {
    io.stderr(`stream skills install: ${(err as Error).message}`)
    return 1
  }
}

// ── 6. stream cycle ──────────────────────────────────────────────────────────────

export interface CycleCommand {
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

export interface CycleCommandDeps extends SharedMiddlewareDeps {
  fetchResponse?: SafeFetchResponseFn
  webhookFetch?: WebhookFetch
  llmFetch?: typeof globalThis.fetch
  allowPrivateHosts?: boolean
  now?: () => string
}

function formatCycleReport(report: MiddlewareCycleReport): string {
  const lines = [
    `[stream cycle] method=${report.clusterMethod} scanned=${report.scannedItems} clusters=${report.clustersFormed} folded=${report.foldedItems} (${Math.round(report.foldRate * 100)}%)`,
    `  provenance=${report.provenanceResolved} beliefs=${report.beliefsWritten} contradictions=${report.contradictionsDetected} enriched=${report.enrichedPrimaryEvents} records=${report.recordsWritten} l5_sources=${report.l5SourcesUpdated} webhooks=${report.webhooksDispatched}`,
  ]
  if (report.catalogMonitors.length > 0) {
    lines.push(
      `  catalog_monitors=${report.catalogMonitors.map((m) => `${m.id}:${m.status}(+${m.added}/-${m.removed}/~${m.modified})`).join(', ')}`,
    )
  }
  if (report.pageMonitors.length > 0) {
    lines.push(
      `  page_monitors=${report.pageMonitors.map((m) => `${m.id}:${m.status}`).join(', ')}`,
    )
  }
  for (const w of report.warnings) {
    lines.push(`  warn: ${w}`)
  }
  return lines.join('\n')
}

export async function runCycleCommand(
  cmd: CycleCommand,
  deps: CycleCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, home))

  let monitorsConfig: MonitorsConfig | undefined
  const monitorsPath = cmd.monitorsFile
    ? resolve(cmd.monitorsFile)
    : existsSync(join(dataDir, 'monitors.json'))
      ? join(dataDir, 'monitors.json')
      : undefined

  if (cmd.monitorsFile && !existsSync(resolve(cmd.monitorsFile))) {
    io.stderr(`stream cycle: monitors file not found: ${cmd.monitorsFile}`)
    return 2
  }
  if (monitorsPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(monitorsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        io.stderr(`stream cycle: monitors file must contain a JSON object: ${monitorsPath}`)
        return 2
      }
      monitorsConfig = parsed as MonitorsConfig
    } catch (err) {
      io.stderr(`stream cycle: failed to parse monitors file (${monitorsPath}): ${(err as Error).message}`)
      return 2
    }
  }

  let sourceMeta: SourceMetaFile | undefined
  if (cmd.sourceMetaFile) {
    const metaPath = resolve(cmd.sourceMetaFile)
    if (!existsSync(metaPath)) {
      io.stderr(`stream cycle: source-meta file not found: ${cmd.sourceMetaFile}`)
      return 2
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        io.stderr(`stream cycle: source-meta file must contain a JSON object: ${metaPath}`)
        return 2
      }
      sourceMeta = parsed as SourceMetaFile
    } catch (err) {
      io.stderr(`stream cycle: failed to parse source-meta file (${metaPath}): ${(err as Error).message}`)
      return 2
    }
  }

  let llmApiKey: string | undefined
  if (cmd.llmApiKeyFile) {
    const keyPath = resolve(cmd.llmApiKeyFile)
    if (!existsSync(keyPath)) {
      io.stderr(`stream cycle: LLM API key file not found: ${cmd.llmApiKeyFile}`)
      return 2
    }
    try {
      const trimmed = readFileSync(keyPath, 'utf8').trim()
      if (trimmed) llmApiKey = trimmed
    } catch (err) {
      io.stderr(`stream cycle: failed to read LLM API key file (${keyPath}): ${(err as Error).message}`)
      return 2
    }
  } else {
    const envKey = env.STREAM_LLM_API_KEY?.trim() || env.OPENAI_API_KEY?.trim()
    if (envKey) llmApiKey = envKey
  }

  const llmBaseUrl = cmd.llmBaseUrl?.trim() || env.STREAM_LLM_BASE_URL?.trim() || undefined
  const llmModel = cmd.llmModel?.trim() || env.STREAM_LLM_MODEL?.trim() || undefined

  let llmConfig: LlmClientConfig | undefined
  if (llmBaseUrl && llmModel) {
    llmConfig = {
      baseUrl: llmBaseUrl,
      model: llmModel,
      ...(llmApiKey ? { apiKey: llmApiKey } : {}),
      ...(deps.llmFetch ? { fetchImpl: deps.llmFetch } : {}),
    }
  }

  const allowPrivateHosts =
    deps.allowPrivateHosts ?? (env.STREAM_WEBHOOK_ALLOW_PRIVATE_HOSTS === '1' || env.STREAM_WEBHOOK_ALLOW_PRIVATE_HOSTS === 'true')

  try {
    const report = await runMiddlewareCycle({
      dataDir,
      sinceHours: cmd.sinceHours,
      ...(cmd.channels?.length ? { channels: cmd.channels } : {}),
      ...(cmd.namespace ? { namespace: cmd.namespace } : {}),
      ...(sourceMeta ? { sourceMeta } : {}),
      ...(llmConfig ? { llmConfig } : {}),
      ...(monitorsConfig ? { monitorsConfig } : {}),
      dispatchWebhooks: cmd.dispatchWebhooks,
      dryRun: cmd.dryRun,
      allowPrivateHosts,
      ...(deps.fetchResponse ? { fetchResponse: deps.fetchResponse } : {}),
      ...(deps.webhookFetch ? { webhookFetch: deps.webhookFetch } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    })

    if (cmd.json) {
      io.stdout(JSON.stringify(report, null, 2))
    } else {
      io.stdout(formatCycleReport(report))
    }
    return 0
  } catch (err) {
    io.stderr(`stream cycle: ${(err as Error).message}`)
    return 1
  }
}

// ── 7. stream digest ─────────────────────────────────────────────────────────────

export interface DigestCommand {
  kind: 'digest'
  hours: number
  limit: number
  namespace?: string
  format: 'json' | 'markdown'
}

export interface DigestCommandDeps extends SharedMiddlewareDeps {
  nowIso?: string
}

export async function runDigestCommand(
  cmd: DigestCommand,
  deps: DigestCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, home))
  const dbPath = join(dataDir, 'knowledge.db')

  if (!existsSync(dbPath)) {
    io.stderr(`stream digest: knowledge.db not found under ${dataDir}`)
    return 1
  }

  let db: Database.Database | null = null
  try {
    db = new Database(dbPath)
    const knowledge = new KnowledgeMiddlewareStore(db)
    const digest = buildDailyDigest(knowledge, {
      hours: cmd.hours,
      limit: cmd.limit,
      ...(cmd.namespace ? { namespace: cmd.namespace } : {}),
      format: cmd.format,
      ...(deps.nowIso ? { nowIso: deps.nowIso } : {}),
    })
    if (cmd.format === 'markdown') {
      io.stdout(renderDailyDigestMarkdown(digest).trimEnd())
    } else {
      io.stdout(JSON.stringify(digest, null, 2))
    }
    return 0
  } catch (err) {
    io.stderr(`stream digest: ${(err as Error).message}`)
    return 1
  } finally {
    db?.close()
  }
}

// ── 8. stream export-pack ────────────────────────────────────────────────────────

export interface ExportPackCommand {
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

export interface ExportPackCommandDeps extends SharedMiddlewareDeps {
  nowIso?: string
}

export async function runExportPackCommand(
  cmd: ExportPackCommand,
  deps: ExportPackCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, home))

  try {
    const pack = buildPinnedExportPack({
      dataDir,
      days: cmd.days,
      hours: cmd.hours,
      limit: cmd.limit,
      channel: cmd.channel,
      ...(cmd.namespace ? { namespace: cmd.namespace } : {}),
      ...(deps.nowIso ? { nowIso: deps.nowIso } : {}),
    })

    if (cmd.outDir) {
      const outDir = resolve(cmd.outDir)
      mkdirSync(outDir, { recursive: true })
      const jsonPath = join(outDir, 'pinned-pack.json')
      const mdPath = join(outDir, 'pinned-pack.md')
      const opmlPath = join(outDir, 'curated-sources.opml')
      writeFileSync(jsonPath, `${JSON.stringify(pack, null, 2)}\n`, 'utf8')
      writeFileSync(mdPath, pack.markdown, 'utf8')
      writeFileSync(opmlPath, pack.opml, 'utf8')
      if (cmd.json) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              outDir,
              files: { json: jsonPath, markdown: mdPath, opml: opmlPath },
              counts: {
                primaryCapitalRows: pack.primaryCapitalTable.length,
                digestCards: pack.dailyDigest.cards.length,
                contradictions: pack.dailyDigest.contradictions.length,
                curatedSources: pack.curatedSources.length,
              },
            },
            null,
            2,
          ),
        )
      } else {
        io.stdout(
          `[stream export-pack] wrote pinned-pack.json, pinned-pack.md, curated-sources.opml -> ${outDir} (bets=${pack.primaryCapitalTable.length}, digest=${pack.dailyDigest.cards.length}, sources=${pack.curatedSources.length})`,
        )
      }
      return 0
    }

    if (cmd.format === 'markdown') {
      io.stdout(pack.markdown.trimEnd())
    } else if (cmd.format === 'opml') {
      io.stdout(pack.opml.trimEnd())
    } else {
      io.stdout(JSON.stringify(pack, null, 2))
    }
    return 0
  } catch (err) {
    io.stderr(`stream export-pack: ${(err as Error).message}`)
    return 1
  }
}

// ── 9. stream eval-accuracy ──────────────────────────────────────────────────────

export interface EvalAccuracyCommand {
  kind: 'eval-accuracy'
  hours: number
  days: number
  channel?: string
  namespace?: string
  format: 'json' | 'markdown'
}

export interface EvalAccuracyCommandDeps extends SharedMiddlewareDeps {
  nowIso?: string
}

export async function runEvalAccuracyCommand(
  cmd: EvalAccuracyCommand,
  deps: EvalAccuracyCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const dataDir = resolve(deps.dataDir ?? defaultDataDir(env, home))

  try {
    const report = evaluateAccuracy({
      dataDir,
      hours: cmd.hours,
      days: cmd.days,
      ...(cmd.channel ? { channel: cmd.channel } : {}),
      ...(cmd.namespace ? { namespace: cmd.namespace } : {}),
      ...(deps.nowIso ? { nowIso: deps.nowIso } : {}),
    })
    if (cmd.format === 'markdown') {
      io.stdout(renderAccuracyEvalMarkdown(report).trimEnd())
    } else {
      io.stdout(JSON.stringify(report, null, 2))
    }
    return 0
  } catch (err) {
    io.stderr(`stream eval-accuracy: ${(err as Error).message}`)
    return 1
  }
}

// ── 10. stream collect-api-economics ─────────────────────────────────────────────

export interface CollectApiEconomicsCommand {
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

export interface CollectApiEconomicsCommandDeps extends SharedMiddlewareDeps {
  streamFetch?: typeof globalThis.fetch
  now?: Date | string
  maxRetries?: number
  retryDelayMs?: number
}

function formatApiEconomicsSummary(snapshot: ApiEconomicsSnapshot): string {
  const lines = [
    `[stream collect-api-economics] status=${snapshot.status} asOf=${snapshot.asOfDate} month=${snapshot.priceMonth}`,
    `  openrouter: ok=${snapshot.platforms.openrouter.ok} catalog=${snapshot.catalogCounts.openrouterStandardModels} usage=${snapshot.platforms.openrouter.usageCount}` +
      (snapshot.indexOpenrouterLatest
        ? ` all=$${snapshot.indexOpenrouterLatest.allPaidArticleWeightedUsd}/Mtok (${snapshot.indexOpenrouterLatest.all1gwRoicPct}% ${snapshot.indexOpenrouterLatest.allStatusZone}) closed=$${snapshot.indexOpenrouterLatest.closedOnlyArticleWeightedUsd}/Mtok (${snapshot.indexOpenrouterLatest.closed1gwRoicPct}% ${snapshot.indexOpenrouterLatest.closedStatusZone})`
        : ''),
    `  requesty:   ok=${snapshot.platforms.requesty.ok} catalog=${snapshot.catalogCounts.requestyModels} weeks=${snapshot.indexRequestyWeekly.length}` +
      (snapshot.indexRequestyWeekly.length > 0
        ? (() => {
            const last = snapshot.indexRequestyWeekly[snapshot.indexRequestyWeekly.length - 1]!
            return ` latest(${last.periodKey}) all=$${last.allPaidArticleWeightedUsd}/Mtok (${last.all1gwRoicPct}% ${last.allStatusZone}) closed=$${last.closedOnlyArticleWeightedUsd}/Mtok (${last.closed1gwRoicPct}% ${last.closedStatusZone})`
          })()
        : ''),
  ]
  if (snapshot.sync) {
    const counts = Object.entries(snapshot.sync.ingested)
      .map(([id, s]) => `${id}=${s.count}(+${s.inserted}/~${s.updated}/=${s.unchanged})`)
      .join(', ')
    lines.push(`  sync(${snapshot.sync.target} -> ${snapshot.sync.location}): ok=${snapshot.sync.ok} ${counts}`)
  } else {
    lines.push('  sync: skipped (dry-run or all platforms failed)')
  }
  for (const w of snapshot.warnings) {
    lines.push(`  warn: ${w}`)
  }
  for (const e of snapshot.errors) {
    lines.push(`  error: ${e}`)
  }
  return lines.join('\n')
}

export async function runCollectApiEconomicsCommand(
  cmd: CollectApiEconomicsCommand,
  deps: CollectApiEconomicsCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env

  let db: Database.Database | null = null
  try {
    let store: KnowledgeMiddlewareStore['schemas'] | undefined
    let storeLocation: string | undefined
    let baseUrl: string | undefined
    let token: string | undefined

    if (!cmd.dryRun) {
      if (cmd.db) {
        const dbPath = resolve(cmd.db)
        mkdirSync(dirname(dbPath), { recursive: true })
        db = new Database(dbPath)
        const knowledge = new KnowledgeMiddlewareStore(db)
        store = knowledge.schemas
        storeLocation = dbPath
      } else {
        baseUrl = resolveBackendBaseUrl(cmd.baseUrl, deps)
        token = resolveApiToken(cmd.token, env)
      }
    }

    const result = await collectApiEconomics({
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(cmd.asOf ? { asOfDate: cmd.asOf } : {}),
      ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
      ...(deps.streamFetch ? { streamFetchImpl: deps.streamFetch } : {}),
      ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
      ...(deps.maxRetries !== undefined ? { maxRetries: deps.maxRetries } : {}),
      ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      ...(store ? { store, storeLocation } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(token ? { token } : {}),
      dryRun: cmd.dryRun,
      ...(cmd.outSnapshot ? { outSnapshotPath: resolve(cmd.outSnapshot) } : {}),
    })

    const snapshot = buildApiEconomicsSnapshot(result)
    if (cmd.json) {
      io.stdout(JSON.stringify(snapshot, null, 2))
    } else {
      io.stdout(formatApiEconomicsSummary(snapshot))
    }
    return result.ok ? 0 : 1
  } catch (err) {
    io.stderr(`stream collect-api-economics: ${(err as Error).message}`)
    return 1
  } finally {
    db?.close()
  }
}

// ── 11. stream collect-primary-market ────────────────────────────────────────────

export interface CollectPrimaryMarketCommand {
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

export interface CollectPrimaryMarketCommandDeps extends SharedMiddlewareDeps {
  streamFetch?: typeof globalThis.fetch
  now?: Date | string
  maxRetries?: number
  retryDelayMs?: number
  secDelayMs?: number
  skipOverseasLive?: boolean
}

function formatPrimaryMarketSummary(snapshot: PrimaryMarketSnapshot): string {
  const c = snapshot.counts
  const lines = [
    `[stream collect-primary-market] status=${snapshot.status} asOf=${snapshot.asOfDate}`,
    `  holdings=${c.portfolioHoldings} (shared_companies=${c.coInvestmentCompanies}) rounds=${c.fundingRounds} metrics=${c.companyMetrics}`,
    `  sec_filings=${c.secFilings} (form_d=${c.secFormD} n_port=${c.secNport} 13f=${c.sec13f} xbrl=${c.secXbrl}) china(hkex=${c.hkexAnnouncements} rss_events=${c.cnExtractedEvents})`,
  ]
  if (snapshot.sources.length > 0) {
    lines.push(
      `  sources: ${snapshot.sources.map((s) => `${s.source}=${s.ok ? s.count : 'ERR'}`).join(', ')}`,
    )
  }
  if (snapshot.sync) {
    const counts = Object.entries(snapshot.sync.ingested)
      .map(([id, s]) => `${id}=${s.count}(+${s.inserted}/~${s.updated}/=${s.unchanged})`)
      .join(', ')
    lines.push(`  sync(${snapshot.sync.target} -> ${snapshot.sync.location}): ok=${snapshot.sync.ok} ${counts}`)
  } else {
    lines.push('  sync: skipped (dry-run)')
  }
  if (snapshot.exportedSummaryPath) {
    lines.push(`  exported_summary: ${snapshot.exportedSummaryPath}`)
  }
  for (const w of snapshot.warnings.slice(0, 10)) {
    lines.push(`  warn: ${w}`)
  }
  for (const e of snapshot.errors.slice(0, 10)) {
    lines.push(`  error: ${e}`)
  }
  return lines.join('\n')
}

export async function runCollectPrimaryMarketCommand(
  cmd: CollectPrimaryMarketCommand,
  deps: CollectPrimaryMarketCommandDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env

  let db: Database.Database | null = null
  try {
    let store: KnowledgeMiddlewareStore['schemas'] | undefined
    let storeLocation: string | undefined
    let baseUrl: string | undefined
    let token: string | undefined

    if (cmd.db) {
      const dbPath = resolve(cmd.db)
      if (!cmd.dryRun || existsSync(dbPath)) {
        mkdirSync(dirname(dbPath), { recursive: true })
        db = new Database(dbPath)
        const knowledge = new KnowledgeMiddlewareStore(db)
        store = knowledge.schemas
        storeLocation = dbPath
      }
    } else if (!cmd.dryRun || cmd.baseUrl) {
      baseUrl = resolveBackendBaseUrl(cmd.baseUrl, deps)
      token = resolveApiToken(cmd.token, env)
    }

    const result = await collectPrimaryMarket({
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(cmd.asOf ? { asOfDate: cmd.asOf } : {}),
      ...(cmd.snapshotsDir ? { snapshotsDir: resolve(cmd.snapshotsDir) } : {}),
      ...(cmd.dealsDir ? { dealsDir: resolve(cmd.dealsDir) } : {}),
      ...(cmd.cnDealsFile ? { cnDealsFile: resolve(cmd.cnDealsFile) } : {}),
      ...(cmd.cockpitJson ? { cockpitJsonPath: resolve(cmd.cockpitJson) } : {}),
      ...(cmd.outPrimaryMarketDir ? { outPrimaryMarketDir: resolve(cmd.outPrimaryMarketDir) } : {}),
      ...(cmd.outSnapshot ? { outSnapshotPath: resolve(cmd.outSnapshot) } : {}),
      ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
      ...(deps.streamFetch ? { streamFetchImpl: deps.streamFetch } : {}),
      ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
      ...(deps.maxRetries !== undefined ? { maxRetries: deps.maxRetries } : {}),
      ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      ...(deps.secDelayMs !== undefined ? { secDelayMs: deps.secDelayMs } : {}),
      ...(deps.skipOverseasLive !== undefined ? { skipOverseasLive: deps.skipOverseasLive } : {}),
      skipSec: cmd.skipSec,
      skipCn: cmd.skipCn,
      ...(store ? { store, storeLocation } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(token ? { token } : {}),
      dryRun: cmd.dryRun,
    })

    const snapshot = buildPrimaryMarketSnapshot(result)
    if (cmd.json) {
      io.stdout(JSON.stringify(snapshot, null, 2))
    } else {
      io.stdout(formatPrimaryMarketSummary(snapshot))
    }
    return result.ok ? 0 : 1
  } catch (err) {
    io.stderr(`stream collect-primary-market: ${(err as Error).message}`)
    return 1
  } finally {
    db?.close()
  }
}

// ── 12. stream export-hotfix ─────────────────────────────────────────────────────

export interface ExportHotfixCommand {
  kind: 'export-hotfix'
  baseUrl?: string
  token?: string
  id?: string
  outDir?: string
  markSynced: boolean
  json: boolean
}

interface HotfixPatchPayload {
  ok?: boolean
  id: string
  sourceId: string
  pkgName: string
  recipePath: string
  proposalId?: string
  previousVersion?: number
  newVersion?: number
  baseSha256: string
  patchedSha256: string
  status: string
  unifiedDiff: string
  patchedJson: string
  createdAt?: string
  syncedAt?: string | null
  error?: { code?: string; message?: string } | string
}

export async function runExportHotfixCommand(
  cmd: ExportHotfixCommand,
  deps: SharedMiddlewareDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIo
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const base = resolveBackendBaseUrl(cmd.baseUrl, deps)
  const token = resolveApiToken(cmd.token, env)

  try {
    let targetIds: string[] = []
    if (cmd.id) {
      targetIds = [cmd.id]
    } else {
      const listRes = await fetchImpl(`${base}/api/interventions/hotfixes`, {
        headers: authHeaders(token),
      })
      const listBody = (await listRes.json().catch(() => ({}))) as {
        ok?: boolean
        hotfixes?: Array<{ id: string }>
        error?: { message?: string } | string
      }
      if (!listRes.ok || listBody.ok === false) {
        const msg = typeof listBody.error === 'string' ? listBody.error : listBody.error?.message ?? listRes.statusText
        io.stderr(`stream export-hotfix failed (HTTP ${listRes.status}): ${msg}`)
        return 1
      }
      targetIds = (listBody.hotfixes ?? []).map((h) => h.id)
    }

    const exported: Array<HotfixPatchPayload & { patchFile?: string; recipeFile?: string; markedSynced?: boolean }> = []
    if (cmd.outDir && targetIds.length > 0) {
      mkdirSync(resolve(cmd.outDir), { recursive: true })
    }

    for (const id of targetIds) {
      const patchRes = await fetchImpl(`${base}/api/interventions/hotfixes/${encodeURIComponent(id)}/patch`, {
        headers: authHeaders(token),
      })
      const patchBody = (await patchRes.json().catch(() => ({}))) as HotfixPatchPayload
      if (!patchRes.ok || patchBody.ok === false) {
        const msg = typeof patchBody.error === 'string' ? patchBody.error : patchBody.error?.message ?? patchRes.statusText
        io.stderr(`stream export-hotfix failed for ${id} (HTTP ${patchRes.status}): ${msg}`)
        return 1
      }

      const entry: HotfixPatchPayload & { patchFile?: string; recipeFile?: string; markedSynced?: boolean } = {
        ...patchBody,
      }

      if (cmd.outDir) {
        const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_')
        const patchFile = join(resolve(cmd.outDir), `${safeId}.patch`)
        const recipeFile = join(resolve(cmd.outDir), `${safeId}.recipe.json`)
        writeFileSync(patchFile, patchBody.unifiedDiff, 'utf8')
        writeFileSync(recipeFile, patchBody.patchedJson, 'utf8')
        entry.patchFile = patchFile
        entry.recipeFile = recipeFile
      }

      if (cmd.markSynced) {
        const syncRes = await fetchImpl(`${base}/api/interventions/hotfixes/${encodeURIComponent(id)}/mark-synced`, {
          method: 'POST',
          headers: authHeaders(token, true),
          body: JSON.stringify({}),
        })
        if (!syncRes.ok) {
          io.stderr(`stream export-hotfix: exported ${id} but mark-synced failed (HTTP ${syncRes.status})`)
          return 1
        }
        entry.status = 'synced'
        entry.markedSynced = true
      }

      exported.push(entry)
    }

    if (cmd.outDir && exported.length > 0) {
      writeFileSync(
        join(resolve(cmd.outDir), 'manifest.json'),
        JSON.stringify({ exportedAt: new Date().toISOString(), baseUrl: base, count: exported.length, hotfixes: exported }, null, 2) + '\n',
        'utf8',
      )
    }

    if (cmd.json) {
      io.stdout(JSON.stringify({ ok: true, count: exported.length, hotfixes: exported }, null, 2))
      return 0
    }

    if (exported.length === 0) {
      io.stdout(`No dirty runtime hotfixes found at ${base}.`)
      return 0
    }

    io.stdout(`Exported ${exported.length} runtime hotfix${exported.length === 1 ? '' : 'es'} from ${base}:`)
    for (const h of exported) {
      io.stdout(`  - ${h.id}  ${h.sourceId} (${h.pkgName})  v${h.previousVersion ?? '?'}→v${h.newVersion ?? '?'}  [${h.status}]`)
      if (h.patchFile) io.stdout(`    patch:  ${h.patchFile}`)
      if (h.recipeFile) io.stdout(`    recipe: ${h.recipeFile}`)
      if (!cmd.outDir && h.unifiedDiff) io.stdout(h.unifiedDiff.trimEnd())
    }
    return 0
  } catch (err) {
    io.stderr(`stream export-hotfix: cannot reach ${base} (${(err as Error).message})`)
    return 5
  }
}
