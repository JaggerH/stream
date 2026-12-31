import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HELP } from './cli.ts'
import {
  runCollectApiEconomicsCommand,
  runCollectPrimaryMarketCommand,
  runCycleCommand,
  runDoctorCommand,
  runExportHotfixCommand,
  runImportCommand,
  runQueryCommand,
  runReadCommand,
  runSkillsInstallCommand,
} from './middleware-cli.ts'
import { API_ECONOMICS_ENDPOINTS } from '../middleware/api-economics.ts'
import { ItemStore } from '../item-store.ts'

function captureIo() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    io: {
      stdout: (line: string) => { stdout.push(line) },
      stderr: (line: string) => { stderr.push(line) },
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('stream import', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stream-import-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('dry-runs Horizon config offline without calling fetch', async () => {
    const file = join(dir, 'horizon.json')
    writeFileSync(file, JSON.stringify({
      sources: {
        rss: [{ name: 'OpenAI Blog', url: 'https://openai.com/news/rss.xml' }],
        hackernews: { enabled: true, fetch_type: 'top', limit: 20 },
      },
    }), 'utf8')
    const fetchMock = vi.fn()
    const cap = captureIo()

    const code = await runImportCommand(
      { kind: 'import', format: 'horizon', target: file, apply: false, json: true },
      { fetch: fetchMock as unknown as typeof fetch, io: cap.io, env: {} },
    )

    expect(code).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
    const parsed = JSON.parse(cap.stdout.join('\n'))
    expect(parsed.ok).toBe(true)
    expect(parsed.applied).toBe(false)
    expect(parsed.data.format).toBe('horizon')
    expect(parsed.data.sources.length).toBeGreaterThanOrEqual(2)
    expect(parsed.data.sources.some((s: { url: string }) => s.url === 'https://openai.com/news/rss.xml')).toBe(true)
  })

  it('dry-runs Substack and OSINT presets offline', async () => {
    const capSub = captureIo()
    const subCode = await runImportCommand(
      { kind: 'import', format: 'substack', target: 'stratechery', apply: false, json: true },
      { io: capSub.io, env: {} },
    )
    expect(subCode).toBe(0)
    expect(JSON.parse(capSub.stdout.join('\n')).data.sources[0].url).toContain('stratechery')

    const capOsint = captureIo()
    const osintCode = await runImportCommand(
      { kind: 'import', format: 'osint', apply: false, json: false },
      { io: capOsint.io, env: {} },
    )
    expect(osintCode).toBe(0)
    expect(capOsint.stdout.join('\n')).toContain('[dry-run] format=osint')
  })

  it('submits POST /api/v1/sources/import with apply:true and Bearer token when --apply is set', async () => {
    const opmlFile = join(dir, 'feeds.opml')
    const xml = '<opml version="2.0"><body><outline text="Tech" xmlUrl="https://example.com/rss.xml"/></body></opml>'
    writeFileSync(opmlFile, xml, 'utf8')

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:9123/api/v1/sources/import')
      expect(init?.method).toBe('POST')
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer secret-tok')
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({ format: 'opml', content: xml, apply: true })
      return jsonResponse({
        ok: true,
        data: {
          format: 'opml',
          sources: [{ id: 'src-1', adapter: 'rss', name: 'Tech', url: 'https://example.com/rss.xml' }],
          warnings: [],
        },
      })
    })
    const cap = captureIo()

    const code = await runImportCommand(
      {
        kind: 'import',
        format: 'opml',
        target: opmlFile,
        apply: true,
        url: 'http://127.0.0.1:9123',
        token: 'secret-tok',
        json: false,
      },
      { fetch: fetchMock as unknown as typeof fetch, io: cap.io, env: {} },
    )

    expect(code).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(cap.stdout.join('\n')).toContain('[applied]')
    expect(cap.stdout.join('\n')).toContain('https://example.com/rss.xml')
  })
})

describe('stream read', () => {
  it('extracts clean markdown and JSON via Readability + boilerplate-guard', async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>AI Hardware Benchmarks</title>
          <meta name="author" content="Jane Doe" />
          <meta property="article:published_time" content="2026-06-01T00:00:00Z" />
        </head>
        <body>
          <article>
            <h1>AI Hardware Benchmarks</h1>
            <p>Modern inference middleware relies on deterministic extraction pipelines that strip navigation chrome and advertisements before indexing facts into SQLite.</p>
            <p>In our offline benchmark across 181 pages, pure-Node Readability paired with boilerplate guarding achieved 0.9517 F1 at 34.1ms median latency without needing a browser.</p>
          </article>
        </body>
      </html>`

    const capMd = captureIo()
    const codeMd = await runReadCommand(
      { kind: 'read', url: 'https://example.com/bench', format: 'markdown' },
      { fetchPage: async () => ({ html, finalUrl: 'https://example.com/bench' }), io: capMd.io },
    )
    expect(codeMd).toBe(0)
    expect(capMd.stdout.join('\n')).toContain('# AI Hardware Benchmarks')
    expect(capMd.stdout.join('\n')).toContain('0.9517 F1')

    const capJson = captureIo()
    const codeJson = await runReadCommand(
      { kind: 'read', url: 'https://example.com/bench', format: 'json' },
      { fetchPage: async () => ({ html, finalUrl: 'https://example.com/bench' }), io: capJson.io },
    )
    expect(codeJson).toBe(0)
    const parsed = JSON.parse(capJson.stdout.join('\n'))
    expect(parsed).toMatchObject({
      ok: true,
      url: 'https://example.com/bench',
      title: 'AI Hardware Benchmarks',
      author: 'Jane Doe',
    })
    expect(parsed.markdown).toContain('pure-Node Readability')
  })

  it('rejects anti-bot/JS-required boilerplate stubs with an any-use hint', async () => {
    const stubHtml = `<html><body><main><p>Access Denied. Please enable JavaScript and cookies to continue.</p></main></body></html>`
    const cap = captureIo()
    const code = await runReadCommand(
      { kind: 'read', url: 'https://example.com/gated', format: 'markdown' },
      { fetchPage: async () => ({ html: stubHtml, finalUrl: 'https://example.com/gated' }), io: cap.io },
    )
    expect(code).toBe(1)
    expect(cap.stderr.join('\n')).toContain('any-use')
  })
})

describe('stream query', () => {
  it('queries GET /api/v1/graph/beliefs with entity, as-of, namespace, and format', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input))
      expect(u.pathname).toBe('/api/v1/graph/beliefs')
      expect(u.searchParams.get('entityQuery')).toBe('nvidia')
      expect(u.searchParams.get('asOfValidAt')).toBe('2026-06-01T00:00:00Z')
      expect(u.searchParams.get('namespace')).toBe('investing')
      expect(u.searchParams.get('format')).toBe('markdown')
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
      return jsonResponse({ ok: true, format: 'markdown', data: '- **NVIDIA**: Blackwell shipping in volume' })
    })
    const cap = captureIo()

    const code = await runQueryCommand(
      {
        kind: 'query',
        target: 'graph',
        entity: 'nvidia',
        asOf: '2026-06-01T00:00:00Z',
        namespace: 'investing',
        format: 'markdown',
        url: 'http://127.0.0.1:8900',
        token: 'tok-1',
      },
      { fetch: fetchMock as unknown as typeof fetch, io: cap.io, env: {} },
    )

    expect(code).toBe(0)
    expect(cap.stdout.join('\n')).toContain('Blackwell shipping in volume')
  })

  it('queries GET /api/v1/schemas/:schemaId/records with --since and formats markdown or json', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input))
      expect(u.pathname).toBe('/api/v1/schemas/ai_investing_signal/records')
      expect(u.searchParams.get('since')).toBe('2026-06-01T00:00:00Z')
      return jsonResponse({
        ok: true,
        data: [
          {
            primaryKey: 'sig-1',
            observedAt: '2026-06-02T10:00:00Z',
            data: { signal_id: 'sig-1', headline: 'TSMC May revenue up 30%', ticker: 'TSM' },
          },
        ],
      })
    })

    const capMd = captureIo()
    const codeMd = await runQueryCommand(
      {
        kind: 'query',
        target: 'records',
        schema: 'ai_investing_signal',
        since: '2026-06-01T00:00:00Z',
        format: 'markdown',
      },
      { fetch: fetchMock as unknown as typeof fetch, io: capMd.io, env: {} },
    )
    expect(codeMd).toBe(0)
    expect(capMd.stdout.join('\n')).toContain('# ai_investing_signal (1 record)')
    expect(capMd.stdout.join('\n')).toContain('TSMC May revenue up 30%')

    const capJson = captureIo()
    const codeJson = await runQueryCommand(
      {
        kind: 'query',
        target: 'records',
        schema: 'ai_investing_signal',
        since: '2026-06-01T00:00:00Z',
        format: 'json',
      },
      { fetch: fetchMock as unknown as typeof fetch, io: capJson.io, env: {} },
    )
    expect(codeJson).toBe(0)
    expect(JSON.parse(capJson.stdout.join('\n')).data[0].primaryKey).toBe('sig-1')
  })
})

describe('stream doctor', () => {
  let dir: string
  let home: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-doc-data-'))
    home = mkdtempSync(join(tmpdir(), 'stream-doc-home-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  it('passes all 5 checks (node, /api/health browserBackend, knowledge.db, api-token, any-use relay)', async () => {
    writeFileSync(join(dir, 'knowledge.db'), 'sqlite-placeholder', 'utf8')
    writeFileSync(join(dir, 'api-token'), `${'f'.repeat(64)}\n`, { mode: 0o600 })
    mkdirSync(join(home, '.config', 'any-use'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'any-use', 'relays.json'),
      JSON.stringify({ default: { url: 'http://relay.local:8766', token: 'relay-tok' } }),
      'utf8',
    )

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u === 'http://127.0.0.1:8900/api/health') {
        return jsonResponse({ ok: true, browserBackend: 'any-use' })
      }
      if (u === 'http://relay.local:8766/health') {
        return jsonResponse({ ok: true })
      }
      return new Response('not found', { status: 404 })
    })
    const cap = captureIo()

    const code = await runDoctorCommand(
      { kind: 'doctor', json: true },
      {
        fetch: fetchMock as unknown as typeof fetch,
        dataDir: dir,
        homeDir: home,
        env: {},
        nodeVersion: '22.14.0',
        io: cap.io,
      },
    )

    expect(code).toBe(0)
    const report = JSON.parse(cap.stdout.join('\n')) as {
      ok: boolean
      checks: Array<{ name: string; status: string; detail: string }>
    }
    expect(report.ok).toBe(true)
    expect(report.checks.map((c) => [c.name, c.status])).toEqual([
      ['node_version', 'pass'],
      ['daemon_health', 'pass'],
      ['knowledge_db', 'pass'],
      ['api_token', 'pass'],
      ['any_use_relay', 'pass'],
    ])
    expect(report.checks[1]!.detail).toContain('browserBackend=any-use')
  })

  it('returns exit 1 when daemon is unreachable and still reports relay fallback from omni-use', async () => {
    mkdirSync(join(home, '.config', 'omni-use'), { recursive: true })
    writeFileSync(
      join(home, '.config', 'omni-use', 'relays.json'),
      JSON.stringify({ default: { url: 'http://legacy-relay:8766' } }),
      'utf8',
    )

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u === 'http://legacy-relay:8766/health') return jsonResponse({ ok: true })
      throw new Error('ECONNREFUSED')
    })
    const cap = captureIo()

    const code = await runDoctorCommand(
      { kind: 'doctor', json: true },
      {
        fetch: fetchMock as unknown as typeof fetch,
        dataDir: dir,
        homeDir: home,
        env: {},
        nodeVersion: '22.14.0',
        io: cap.io,
      },
    )

    expect(code).toBe(1)
    const report = JSON.parse(cap.stdout.join('\n')) as {
      ok: boolean
      checks: Array<{ name: string; status: string }>
    }
    expect(report.ok).toBe(false)
    expect(report.checks.find((c) => c.name === 'daemon_health')?.status).toBe('fail')
    expect(report.checks.find((c) => c.name === 'any_use_relay')?.status).toBe('pass')
  })
})

describe('stream skills install', () => {
  let dir: string
  let home: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-sk-data-'))
    home = mkdtempSync(join(tmpdir(), 'stream-sk-home-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  it('calls POST /api/skills/install when daemon is reachable', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:8900/api/skills/install')
      expect(init?.method).toBe('POST')
      return jsonResponse({
        dir: '/tmp/skills',
        hosts: [{ host: 'claude-code', root: '/home/u/.claude/skills', landings: [{ skill: 'stream-assistant', path: '/p', mode: 'link' }] }],
      })
    })
    const cap = captureIo()

    const code = await runSkillsInstallCommand(
      { kind: 'skills-install', json: true },
      { fetch: fetchMock as unknown as typeof fetch, io: cap.io, env: {} },
    )

    expect(code).toBe(0)
    const body = JSON.parse(cap.stdout.join('\n'))
    expect(body).toMatchObject({ ok: true, via: 'api', dir: '/tmp/skills' })
  })

  it('falls back to local materializeSkills + installSkills when daemon is unreachable', async () => {
    const repoRoot = resolve(import.meta.dirname, '../..')
    const fetchMock = vi.fn(async () => { throw new Error('ECONNREFUSED') })
    const cap = captureIo()

    const code = await runSkillsInstallCommand(
      { kind: 'skills-install', hosts: ['claude-code'], json: true },
      {
        fetch: fetchMock as unknown as typeof fetch,
        sourceRoot: repoRoot,
        dataDir: dir,
        homeDir: home,
        io: cap.io,
        env: {},
      },
    )

    expect(code).toBe(0)
    const body = JSON.parse(cap.stdout.join('\n'))
    expect(body.ok).toBe(true)
    expect(body.via).toBe('local')
    expect(body.hosts[0].host).toBe('claude-code')
    expect(body.hosts[0].landings.length).toBeGreaterThan(0)
  })
})

describe('stream cycle', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stream-cli-cycle-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('runs harvest -> L2-L5 cycle with --monitors-file, --llm-api-key-file, and --json', async () => {
    const items = new ItemStore(join(dir, 'cache.db'))
    items.addMany(
      [
        {
          id: 'cli-item-1',
          stream_id: 'sec-10k-feed',
          source_type: 'rsshub-bridge',
          source_route: '/feed',
          fetched_at: '2026-06-01T08:00:00.000Z',
          timestamp: '2026-06-01T07:45:00.000Z',
          title: 'Example Inc Files Annual 10-K Report',
          url: 'https://www.sec.gov/Archives/edgar/data/0000320193/filing-10k.htm',
          body_text: 'Annual Form 10-K filed with SEC.',
          raw: {},
        },
      ],
      'post',
    )
    items.close()

    const monitorsFile = join(dir, 'monitors.json')
    writeFileSync(
      monitorsFile,
      JSON.stringify({
        catalogMonitors: [
          {
            id: 'pricing',
            url: 'https://api.example.com/pricing.json',
            schemaId: 'pricing_catalog',
            idField: 'id',
          },
        ],
      }),
      'utf8',
    )

    const apiKeyFile = join(dir, 'llm.key')
    writeFileSync(apiKeyFile, 'example-test-key\n', 'utf8')

    const cap = captureIo()
    const code = await runCycleCommand(
      {
        kind: 'cycle',
        monitorsFile,
        sinceHours: 24,
        llmApiKeyFile: apiKeyFile,
        dispatchWebhooks: false,
        dryRun: false,
        json: true,
      },
      {
        dataDir: dir,
        io: cap.io,
        env: {},
        now: () => '2026-06-01T09:00:00.000Z',
        fetchResponse: async () =>
          new Response(JSON.stringify([{ id: 'sku-1', price: 100 }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
    )

    expect(code).toBe(0)
    const report = JSON.parse(cap.stdout.join('\n'))
    expect(report.scannedItems).toBe(1)
    expect(report.clustersFormed).toBe(1)
    expect(report.foldedItems).toBe(0)
    expect(report.clusterMethod).toBe('deterministic')
    expect(report.provenanceResolved).toBe(1)
    expect(report.recordsWritten).toBe(1)
    expect(report.beliefsWritten).toBe(1)
    expect(report.l5SourcesUpdated).toBe(2)
    expect(report.catalogMonitors).toHaveLength(1)
    expect(report.catalogMonitors[0].status).toBe('baseline_initialized')
  })

  it('returns exit code 2 when --monitors-file does not exist', async () => {
    const cap = captureIo()
    const code = await runCycleCommand(
      {
        kind: 'cycle',
        monitorsFile: join(dir, 'missing-monitors.json'),
        sinceHours: 24,
        dispatchWebhooks: false,
        dryRun: true,
        json: true,
      },
      { dataDir: dir, io: cap.io, env: {} },
    )
    expect(code).toBe(2)
    expect(cap.stderr.join('\n')).toContain('monitors file not found')
  })

  it('supports --channel, --namespace, and --source-meta-file via CLI and returns exit code 2 on missing source-meta file', async () => {
    const { UserStore } = await import('../store/user-store.ts')
    const { KnowledgeMiddlewareStore } = await import('../knowledge/index.ts')
    const Database = (await import('better-sqlite3')).default

    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putChannel({
      id: 'default-timeline',
      label: 'Default Timeline',
      present: 'timeline',
      stream_ids: ['feed-url-lab-a'],
      options: {},
    })
    userStore.putChannel({
      id: 'dev-engineering',
      label: 'Dev Engineering',
      present: 'timeline',
      stream_ids: ['feed-url-dev-b'],
      options: {},
    })
    userStore.close()

    const itemStore = new ItemStore(join(dir, 'cache.db'))
    itemStore.addMany(
      [
        {
          id: 'cli-lab-1',
          stream_id: 'feed-url-lab-a',
          source_id: 'feed-url',
          source_type: 'rsshub-bridge',
          source_route: '/feed',
          fetched_at: '2026-06-02T08:00:00.000Z',
          timestamp: '2026-06-02T07:50:00.000Z',
          title: 'Lab Model Launch',
          url: 'https://openai.com/index/cli-launch',
          body_text: 'Official launch.',
          raw: {},
        },
        {
          id: 'cli-dev-1',
          stream_id: 'feed-url-dev-b',
          source_id: 'feed-url',
          source_type: 'rsshub-bridge',
          source_route: '/feed',
          fetched_at: '2026-06-02T08:05:00.000Z',
          timestamp: '2026-06-02T07:55:00.000Z',
          title: 'Engineering Tooling Release',
          url: 'https://dev.example.com/tooling',
          body_text: 'Should be excluded by --channel default-timeline.',
          raw: {},
        },
      ],
      'post',
    )
    itemStore.close()

    const sourceMetaFile = join(dir, 'source-meta.json')
    writeFileSync(
      sourceMetaFile,
      JSON.stringify({
        'feed-url-lab-a': { campTag: 'ai_lab', credibilityTier: 1, role: 'official' },
        domains: {
          'sec.gov': { campTag: 'regulator_sec', credibilityTier: 1 },
        },
      }),
      'utf8',
    )

    const cap = captureIo()
    const code = await runCycleCommand(
      {
        kind: 'cycle',
        channels: ['default-timeline'],
        namespace: 'intel-main',
        sourceMetaFile,
        sinceHours: 24,
        dispatchWebhooks: false,
        dryRun: false,
        json: true,
      },
      { dataDir: dir, io: cap.io, env: {}, now: () => '2026-06-02T09:00:00.000Z' },
    )
    expect(code).toBe(0)
    const report = JSON.parse(cap.stdout.join('\n'))
    expect(report.scannedItems).toBe(1)
    expect(report.clustersFormed).toBe(1)

    const db = new Database(join(dir, 'knowledge.db'))
    const knowledge = new KnowledgeMiddlewareStore(db)
    const beliefs = knowledge.beliefs.queryGraph({ namespace: 'intel-main' })
    expect(beliefs).toHaveLength(1)
    expect(beliefs[0]!.campTag).toBe('ai_lab')
    const events = knowledge.schemas.queryRecords('intel_events')
    expect(events).toHaveLength(1)
    expect(events[0]!.data.campTag).toBe('ai_lab')
    expect(events[0]!.data.credibilityTier).toBe(1)
    expect(events[0]!.data.firstSeenAt).toBe('2026-06-02T08:00:00.000Z')
    db.close()

    const capMissing = captureIo()
    const missingCode = await runCycleCommand(
      {
        kind: 'cycle',
        sourceMetaFile: join(dir, 'missing-source-meta.json'),
        sinceHours: 24,
        dispatchWebhooks: false,
        dryRun: true,
        json: true,
      },
      { dataDir: dir, io: capMissing.io, env: {} },
    )
    expect(missingCode).toBe(2)
    expect(capMissing.stderr.join('\n')).toContain('source-meta file not found')
  })
})

describe('stream collect-api-economics', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stream-collect-econ-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('collects offline fixtures into --db and writes --out-snapshot with JSON summary', async () => {
    const dbPath = join(dir, 'knowledge.db')
    const snapshotPath = join(dir, 'api-economics-latest.json')
    const orHtml = `<script>self.__next_f.push([1,${JSON.stringify(
      JSON.stringify([
        {
          date: '2026-12-29',
          model_permaslug: 'anthropic/claude-opus-5.6',
          variant: 'standard',
          total_prompt_tokens: 800,
          total_completion_tokens: 200,
          count: 10,
        },
      ]),
    )}])</script>`
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === API_ECONOMICS_ENDPOINTS.openrouterModels) {
        return jsonResponse({
          data: [
            {
              id: 'anthropic/claude-opus-5.6',
              canonical_slug: 'anthropic/claude-opus-5.6',
              name: 'Claude Opus 5.6',
              created: 1762732800,
              pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' },
            },
          ],
        })
      }
      if (url === API_ECONOMICS_ENDPOINTS.openrouterRankings) {
        return new Response(orHtml, { status: 200 })
      }
      return new Response('outage', { status: 503 })
    }) as unknown as typeof fetch

    const cap = captureIo()
    const code = await runCollectApiEconomicsCommand(
      {
        kind: 'collect-api-economics',
        db: dbPath,
        outSnapshot: snapshotPath,
        asOf: '2026-12-30',
        dryRun: false,
        json: true,
      },
      {
        fetch: fetchMock,
        io: cap.io,
        env: {},
        now: '2026-12-30T10:00:00Z',
        maxRetries: 0,
        retryDelayMs: 0,
      },
    )

    // Partial success (OpenRouter ok, Requesty 503) exits 0 and persists healthy platform cleanly
    expect(code).toBe(0)
    const parsed = JSON.parse(cap.stdout.join('\n'))
    expect(parsed.status).toBe('partial')
    expect(parsed.platforms.openrouter.ok).toBe(true)
    expect(parsed.platforms.requesty.ok).toBe(false)
    expect(parsed.indexOpenrouterLatest.allPaidArticleWeightedUsd).toBe(4.616)
    expect(parsed.sync.ok).toBe(true)
    expect(JSON.parse(readFileSync(snapshotPath, 'utf8')).status).toBe('partial')

    // Dry-run returns 0 without touching DB
    const capDry = captureIo()
    const dryCode = await runCollectApiEconomicsCommand(
      {
        kind: 'collect-api-economics',
        asOf: '2026-12-30',
        dryRun: true,
        json: false,
      },
      {
        fetch: fetchMock,
        io: capDry.io,
        env: {},
        now: '2026-12-30T10:00:00Z',
        maxRetries: 0,
        retryDelayMs: 0,
      },
    )
    expect(dryCode).toBe(0)
    expect(capDry.stdout.join('\n')).toContain('[stream collect-api-economics] status=partial')
  })
})

describe('stream collect-primary-market', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stream-collect-pm-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('collects offline fixtures into --db, writes --out-snapshot & --out-primary-market-dir, and supports --dry-run', async () => {
    const dealsDir = join(dir, 'deals')
    const outPmDir = join(dir, 'pm-export')
    const dbPath = join(dir, 'knowledge.db')
    const snapOut = join(dir, 'pm-latest.json')
    mkdirSync(dealsDir, { recursive: true })
    writeFileSync(
      join(dealsDir, 'nvidia.jsonl'),
      JSON.stringify({
        deal_id: 'nvidia-embo-2026-11',
        investor: 'nvidia',
        vehicle: 'NVentures',
        company: 'Embo',
        round_date: '2026-11',
        round_stage: 'Seed',
        amount_total_usd_m: 110,
        investor_amount_usd_m: null,
        role: 'Participant',
        business_at_invest_time: '机器人世界模型实验室',
        sector_tags: ['robotics-physical-ai'],
        status: 'active',
        sources: [{ url: 'https://embo.com/introducing-embo', type: 'L1_company_pr', title: 'Embo Seed' }],
        confidence: 'L2',
      }) + '\n',
      'utf8',
    )

    const cap = captureIo()
    const code = await runCollectPrimaryMarketCommand(
      {
        kind: 'collect-primary-market',
        db: dbPath,
        dealsDir,
        outPrimaryMarketDir: outPmDir,
        outSnapshot: snapOut,
        asOf: '2026-12-31',
        skipSec: true,
        skipCn: true,
        dryRun: false,
        json: true,
      },
      {
        io: cap.io,
        env: {},
        now: '2026-12-31T06:00:00Z',
        skipOverseasLive: true,
      },
    )

    expect(code).toBe(0)
    const parsed = JSON.parse(cap.stdout.join('\n'))
    expect(parsed.ok).toBe(true)
    expect(parsed.counts.portfolioHoldings).toBe(1)
    expect(parsed.counts.fundingRounds).toBe(1)
    expect(parsed.sync.ok).toBe(true)
    expect(JSON.parse(readFileSync(snapOut, 'utf8')).counts.fundingRounds).toBe(1)
    expect(JSON.parse(readFileSync(join(outPmDir, 'snapshots', 'summary.json'), 'utf8')).investor_count).toBe(24)

    const capDry = captureIo()
    const dryCode = await runCollectPrimaryMarketCommand(
      {
        kind: 'collect-primary-market',
        dealsDir,
        asOf: '2026-12-31',
        skipSec: true,
        skipCn: true,
        dryRun: true,
        json: false,
      },
      {
        io: capDry.io,
        env: {},
        now: '2026-12-31T06:00:00Z',
        skipOverseasLive: true,
      },
    )
    expect(dryCode).toBe(0)
    expect(capDry.stdout.join('\n')).toContain('[stream collect-primary-market] status=ok')
  })
})

describe('stream export-hotfix', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stream-export-hotfix-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('exports unified diff + patched recipe JSON to --out-dir and marks synced when --mark-synced is set', async () => {
    const outDir = join(dir, 'patches')
    const marked: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/interventions/hotfixes')) {
        return jsonResponse({ ok: true, count: 1, hotfixes: [{ id: 'hf_abc' }] })
      }
      if (url.endsWith('/api/interventions/hotfixes/hf_abc/patch')) {
        return jsonResponse({
          ok: true,
          id: 'hf_abc',
          sourceId: 'local/acme/feed',
          pkgName: 'acme',
          recipePath: '/tmp/acme/feed.recipe.json',
          previousVersion: 1,
          newVersion: 2,
          baseSha256: 'aaa',
          patchedSha256: 'bbb',
          status: 'dirty',
          unifiedDiff: '--- a/acme/feed.recipe.json\n+++ b/acme/feed.recipe.json\n@@ -1,1 +1,1 @@\n-1\n+2\n',
          patchedJson: '{\n  "version": 2\n}\n',
        })
      }
      if (url.endsWith('/api/interventions/hotfixes/hf_abc/mark-synced') && init?.method === 'POST') {
        marked.push('hf_abc')
        return jsonResponse({ ok: true, hotfix: { id: 'hf_abc', status: 'synced' } })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const cap = captureIo()
    const code = await runExportHotfixCommand(
      {
        kind: 'export-hotfix',
        baseUrl: 'http://127.0.0.1:8900',
        outDir,
        markSynced: true,
        json: true,
      },
      { fetch: fetchMock, io: cap.io, env: {} },
    )
    expect(code).toBe(0)
    expect(marked).toEqual(['hf_abc'])
    const parsed = JSON.parse(cap.stdout.join('\n'))
    expect(parsed.ok).toBe(true)
    expect(parsed.count).toBe(1)
    expect(parsed.hotfixes[0].status).toBe('synced')
    expect(readFileSync(join(outDir, 'hf_abc.patch'), 'utf8')).toContain('+++ b/acme/feed.recipe.json')
    expect(readFileSync(join(outDir, 'hf_abc.recipe.json'), 'utf8')).toContain('"version": 2')
  })
})

describe('ghost-doc guard (HELP & READMEs)', () => {
  const root = resolve(import.meta.dirname, '../..')
  const files = ['README.md', 'README.zh-CN.md', 'cli/README.md', 'cli/README.zh-CN.md']

  it('HELP contains zero stale Web UI / Chrome extension / /api/browser-capability instructions', () => {
    expect(HELP).not.toMatch(/\/api\/browser-capability/)
    expect(HELP).not.toMatch(/Chrome\s*扩展|Chrome\s*extension|打开\s*http:\/\/127\.0\.0\.1:8900|web UI|Settings page/i)
    expect(HELP).toContain('stream init')
    expect(HELP).toContain('stream serve')
    expect(HELP).toContain('stream mcp')
    expect(HELP).toContain('stream import')
    expect(HELP).toContain('stream read')
    expect(HELP).toContain('stream query')
    expect(HELP).toContain('stream doctor')
    expect(HELP).toContain('stream skills install')
  })

  it.each(files)('%s contains zero ghost Web UI / Chrome extension / /api/browser-capability references', (rel) => {
    const content = readFileSync(join(root, rel), 'utf8')
    expect(content).not.toMatch(/\/api\/browser-capability/)
    expect(content).not.toMatch(/browser extension|load the Chrome extension|把\s*Chrome\s*扩展装上|装上扩展|打开\s*<http:\/\/127\.0\.0\.1:8900>|open\s+<http:\/\/127\.0\.0\.1:8900>/i)
    expect(content).not.toMatch(/stream install-skills/)
    expect(content).toContain('stream init --preset ai-investing')
    expect(content).toContain('stream serve')
    expect(content).toContain('stream doctor')
    expect(content).toContain('stream skills install')
    expect(content).toContain('/api/mcp/v1')
  })
})
