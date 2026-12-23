/**
 * `stream init [--preset ai-investing|osint-core|security-bounty] [--dir <path>] [--force]`
 *
 * Scaffolds a clean Headless Stream data directory:
 * - `config.yaml` (minimal headless SQLite middleware config, zero Obsidian/NAS paths)
 * - `api-token` (64-char hex secret, mode 0600)
 * - Optional `starter-pack.json` when `--preset` is selected (sources + Mode B custom schema)
 * - Prints ready-to-paste `STREAM_API_TOKEN` and Claude Code / Codex / Cursor MCP snippets.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defaultDataDir } from './cli.ts'

export const INIT_PRESETS = ['ai-investing', 'osint-core', 'security-bounty'] as const
export type InitPreset = (typeof INIT_PRESETS)[number]

export interface InitCommand {
  kind: 'init'
  preset?: InitPreset
  dir?: string
  force: boolean
}

export interface StarterPackSchema {
  schemaId: string
  name: string
  description: string
  primaryKey: string
  dedupKey: string
  updatePolicy: 'upsert' | 'append' | 'versioned'
  jsonSchema: Record<string, unknown>
}

export interface StarterPackSource {
  id: string
  name: string
  type: 'rss' | 'json' | 'substack' | 'osint' | 'github'
  url: string
  credibilityTier: 1 | 2 | 3 | 4
  campTag?: string
  notes?: string
}

export interface StarterPack {
  preset: InitPreset
  version: 1
  description: string
  schemas: StarterPackSchema[]
  sources: StarterPackSource[]
}

export function isInitPreset(value: string): value is InitPreset {
  return (INIT_PRESETS as readonly string[]).includes(value)
}

export function buildStarterPack(preset: InitPreset): StarterPack {
  switch (preset) {
    case 'ai-investing':
      return {
        preset: 'ai-investing',
        version: 1,
        description: 'AI supply chain, SEC filings, big-tech IR, and primary-market venture signals.',
        schemas: [
          {
            schemaId: 'ai_investing_signal',
            name: 'AI Investing Signal',
            description: 'Structured investment signals from SEC filings, IR releases, and research newsletters.',
            primaryKey: 'signal_id',
            dedupKey: 'source_url',
            updatePolicy: 'upsert',
            jsonSchema: {
              type: 'object',
              required: ['signal_id', 'entity', 'signal_type', 'headline', 'source_url', 'published_at'],
              properties: {
                signal_id: { type: 'string' },
                entity: { type: 'string' },
                ticker: { type: 'string' },
                signal_type: { type: 'string', enum: ['filing', 'ir_release', 'supply_chain', 'vc_round', 'research'] },
                headline: { type: 'string' },
                summary: { type: 'string' },
                source_url: { type: 'string' },
                published_at: { type: 'string' },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
              },
            },
          },
        ],
        sources: [
          {
            id: 'ai-inv-nvidia-news',
            name: 'NVIDIA Newsroom',
            type: 'rss',
            url: 'https://nvidianews.nvidia.com/releases.xml',
            credibilityTier: 1,
            campTag: 'primary_ir',
          },
          {
            id: 'ai-inv-openai-news',
            name: 'OpenAI News',
            type: 'rss',
            url: 'https://openai.com/news/rss.xml',
            credibilityTier: 1,
            campTag: 'primary_ir',
          },
          {
            id: 'ai-inv-sec-edgar',
            name: 'SEC EDGAR Recent Filings',
            type: 'rss',
            url: 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&output=atom',
            credibilityTier: 1,
            campTag: 'regulatory',
          },
          {
            id: 'ai-inv-semianalysis',
            name: 'SemiAnalysis',
            type: 'substack',
            url: 'https://www.semianalysis.com/feed',
            credibilityTier: 2,
            campTag: 'independent_research',
          },
        ],
      }

    case 'osint-core':
      return {
        preset: 'osint-core',
        version: 1,
        description: 'Open-source intelligence wire feeds, seismic/geo alerts, and macro indicators.',
        schemas: [
          {
            schemaId: 'osint_event',
            name: 'OSINT Event',
            description: 'Timestamped geopolitical, infrastructure, and macro OSINT events with camp attribution.',
            primaryKey: 'event_id',
            dedupKey: 'source_url',
            updatePolicy: 'versioned',
            jsonSchema: {
              type: 'object',
              required: ['event_id', 'category', 'headline', 'source_url', 'observed_at'],
              properties: {
                event_id: { type: 'string' },
                region: { type: 'string' },
                category: { type: 'string', enum: ['wire', 'macro', 'seismic', 'maritime', 'aviation', 'conflict'] },
                severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
                headline: { type: 'string' },
                source_url: { type: 'string' },
                observed_at: { type: 'string' },
                camp_tag: { type: 'string' },
              },
            },
          },
        ],
        sources: [
          {
            id: 'osint-usgs-quakes',
            name: 'USGS Significant Earthquakes',
            type: 'json',
            url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.geojson',
            credibilityTier: 1,
            campTag: 'official_sensor',
          },
          {
            id: 'osint-bbc-world',
            name: 'BBC World News',
            type: 'rss',
            url: 'https://feeds.bbci.co.uk/news/world/rss.xml',
            credibilityTier: 1,
            campTag: 'western_wire',
          },
          {
            id: 'osint-aljazeera',
            name: 'Al Jazeera World',
            type: 'rss',
            url: 'https://www.aljazeera.com/xml/rss/all.xml',
            credibilityTier: 2,
            campTag: 'mena_wire',
          },
          {
            id: 'osint-fed-releases',
            name: 'Federal Reserve Press Releases',
            type: 'rss',
            url: 'https://www.federalreserve.gov/feeds/press_all.xml',
            credibilityTier: 1,
            campTag: 'central_bank',
          },
        ],
      }

    case 'security-bounty':
      return {
        preset: 'security-bounty',
        version: 1,
        description: 'Bug-bounty scope changes, CISA KEV advisories, and GitHub security releases.',
        schemas: [
          {
            schemaId: 'bounty_program',
            name: 'Bug Bounty Program',
            description: 'Versioned bounty program scopes, reward tiers, and advisory updates.',
            primaryKey: 'program_id',
            dedupKey: 'program_url',
            updatePolicy: 'versioned',
            jsonSchema: {
              type: 'object',
              required: ['program_id', 'platform', 'name', 'program_url', 'status', 'updated_at'],
              properties: {
                program_id: { type: 'string' },
                platform: { type: 'string' },
                name: { type: 'string' },
                program_url: { type: 'string' },
                max_reward_usd: { type: 'number', minimum: 0 },
                scope_domains: { type: 'array', items: { type: 'string' } },
                status: { type: 'string', enum: ['active', 'paused', 'closed'] },
                updated_at: { type: 'string' },
              },
            },
          },
        ],
        sources: [
          {
            id: 'sec-cisa-kev',
            name: 'CISA Known Exploited Vulnerabilities',
            type: 'json',
            url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
            credibilityTier: 1,
            campTag: 'advisory',
          },
          {
            id: 'sec-gh-advisories',
            name: 'GitHub Security Advisories',
            type: 'github',
            url: 'https://github.com/advisories',
            credibilityTier: 1,
            campTag: 'advisory',
          },
          {
            id: 'sec-nvd-recent',
            name: 'NVD Recent CVEs',
            type: 'rss',
            url: 'https://nvd.nist.gov/feeds/xml/cve/misc/nvd-rss.xml',
            credibilityTier: 1,
            campTag: 'advisory',
          },
        ],
      }
  }
}

export function generateHeadlessConfigYaml(): string {
  return `# Stream — Headless AI Agent Data Middleware configuration
# Generated by \`stream init\`. Copy or edit as needed.
#
# Network & runtime environment variables:
#   STREAM_PORT=8900               # HTTP + MCP listening port (default: 8900)
#   STREAM_HOST=::                 # Bind address (default: :: dual-stack)
#   STREAM_DATA_DIR=~/.stream      # Writable state dir (knowledge.db, items.db, api-token)
#   STREAM_API_TOKEN=<token>       # Optional override for <data_dir>/api-token
#   ANY_USE_RELAYS='{"default":{"url":"http://127.0.0.1:8766"}}'  # Login-gated browser capture

# Pure headless SQLite storage (Mode A bi-temporal graph + Mode B JSON schemas in knowledge.db)
vault_enabled: false
item_db: ./data/items.db
dedup_db: ./data/dedup.db

# Built-in packages directory (default resolves to Stream's install packages/)
# packages_dir: ./packages

# API access token for non-loopback / remote clients.
# Left unset so Stream reads the auto-generated 0600 <data_dir>/api-token file.
# api_token: ""

# Allowed Host header domains when exposed behind a reverse proxy (DNS-rebinding protection).
# trusted_hosts:
#   - stream.example.com

# Optional SSRF private-IP guard for caller-supplied URL fetches (enable on multi-tenant servers).
# caller_fetch_guard:
#   reject_private: true
#   allow:
#     - 127.0.0.1
`
}

export interface InitCommandDeps {
  env?: NodeJS.ProcessEnv
  dataDir?: string
  port?: number
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  randomHex32?: () => string
}

export interface InitCommandResult {
  exitCode: number
  dir: string
  configPath: string
  tokenPath: string
  token: string
  starterPackPath?: string
  configStatus: 'created' | 'overwritten' | 'kept'
  tokenStatus: 'created' | 'overwritten' | 'reused'
  starterPackStatus?: 'created' | 'overwritten' | 'kept'
}

export function runInitCommand(cmd: InitCommand, deps: InitCommandDeps = {}): InitCommandResult {
  const env = deps.env ?? process.env
  const stdout = deps.stdout ?? ((line: string) => console.log(line))
  const port = deps.port ?? (Number(env.STREAM_PORT) || 8900)
  const dir = resolve(cmd.dir ?? deps.dataDir ?? defaultDataDir(env))
  mkdirSync(dir, { recursive: true })

  // 1. config.yaml
  const configPath = join(dir, 'config.yaml')
  const configExisted = existsSync(configPath)
  let configStatus: InitCommandResult['configStatus']
  if (!configExisted || cmd.force) {
    writeFileSync(configPath, generateHeadlessConfigYaml(), 'utf8')
    configStatus = configExisted ? 'overwritten' : 'created'
  } else {
    configStatus = 'kept'
  }

  // 2. api-token (64-hex, mode 0600)
  const tokenPath = join(dir, 'api-token')
  const tokenExisted = existsSync(tokenPath)
  const existingToken = tokenExisted ? readFileSync(tokenPath, 'utf8').trim() : ''
  let token: string
  let tokenStatus: InitCommandResult['tokenStatus']
  if (existingToken && !cmd.force) {
    token = existingToken
    chmodSync(tokenPath, 0o600)
    tokenStatus = 'reused'
  } else {
    token = (deps.randomHex32 ?? (() => randomBytes(32).toString('hex')))()
    writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 })
    chmodSync(tokenPath, 0o600)
    tokenStatus = tokenExisted ? 'overwritten' : 'created'
  }

  // 3. Optional starter-pack.json
  let starterPackPath: string | undefined
  let starterPackStatus: InitCommandResult['starterPackStatus']
  if (cmd.preset) {
    starterPackPath = join(dir, 'starter-pack.json')
    const packExisted = existsSync(starterPackPath)
    if (!packExisted || cmd.force) {
      const pack = buildStarterPack(cmd.preset)
      writeFileSync(starterPackPath, `${JSON.stringify(pack, null, 2)}\n`, 'utf8')
      starterPackStatus = packExisted ? 'overwritten' : 'created'
    } else {
      starterPackStatus = 'kept'
    }
  }

  const mcpHttpUrl = `http://127.0.0.1:${port}/api/mcp/v1`

  stdout(`Stream Headless Middleware initialized in ${dir}`)
  stdout(`  config.yaml       : ${configPath} (${configStatus})`)
  stdout(`  api-token (0600)  : ${tokenPath} (${tokenStatus})`)
  if (starterPackPath) {
    stdout(`  starter-pack.json : ${starterPackPath} (${starterPackStatus}, preset: ${cmd.preset})`)
  }
  stdout('')
  stdout('Export API token:')
  stdout(`  export STREAM_API_TOKEN="${token}"`)
  stdout('')
  stdout('Connect MCP clients:')
  stdout('  # Claude Code (HTTP middleware profile)')
  stdout(`  claude mcp add --transport http stream ${mcpHttpUrl} --header "Authorization: Bearer ${token}"`)
  stdout('  # Claude Code (stdio shim — auto-starts backend when offline)')
  stdout('  claude mcp add stream -- stream mcp')
  stdout('')
  stdout('  # Codex (~/.codex/config.toml)')
  stdout('  [mcp_servers.stream]')
  stdout('  command = "stream"')
  stdout('  args = ["mcp"]')
  stdout('')
  stdout('  # Cursor (.cursor/mcp.json)')
  stdout(JSON.stringify({
    mcpServers: {
      stream: {
        url: mcpHttpUrl,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  }, null, 2))
  stdout('')
  stdout('Next steps:')
  stdout(`  stream serve --data "${dir}"`)
  stdout('  stream doctor')
  stdout('  stream skills install')

  return {
    exitCode: 0,
    dir,
    configPath,
    tokenPath,
    token,
    ...(starterPackPath ? { starterPackPath, starterPackStatus } : {}),
    configStatus,
    tokenStatus,
  }
}
