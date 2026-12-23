import Database from 'better-sqlite3'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mountMcp } from '../http/mcp-mount.ts'
import {
  createMiddlewareMcpServer,
  MIDDLEWARE_MCP_TOOL_NAMES,
  MIDDLEWARE_READ_ONLY_TOOL_NAMES,
  MIDDLEWARE_WRITE_TOOL_NAMES,
} from './v1-middleware-server.ts'
import { StreamService } from './tools.ts'
import { Registry } from '../registry/registry.ts'
import { Scheduler } from '../scheduler.ts'
import { DedupStore } from '../dedup-store.ts'
import { UserStore } from '../store/user-store.ts'
import type { Adapter } from '../adapters/types.ts'
import type { SourceManifest } from '../manifest/types.ts'
import { KnowledgeMiddlewareStore, type JsonSchema } from '../knowledge/index.ts'
import { verifyWebhookSignature, type WebhookFetch } from '../webhooks/index.ts'

const VULBOX_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['project_id', 'name', 'min_bounty', 'status'],
  properties: {
    project_id: { type: 'string' },
    name: { type: 'string' },
    min_bounty: { type: 'number', minimum: 0 },
    status: { type: 'string', enum: ['open', 'paused', 'closed'] },
  },
  additionalProperties: false,
}

const OPML = `<opml version="2.0"><body>
  <outline text="Tech"><outline text="Alpha" type="rss" xmlUrl="https://alpha.example/feed.xml"/></outline>
</body></opml>`

const SNAKE_CASE_RE = /^[a-z][a-z0-9_]*$/

type CallResult = { content: Array<{ type: string; text?: string }>; isError?: boolean }

const textOf = (result: unknown): string => (result as CallResult).content[0]?.text ?? ''
const jsonOf = (result: unknown): unknown => JSON.parse(textOf(result))

function collectSchemaKeys(schema: unknown, prefix = ''): string[] {
  if (!schema || typeof schema !== 'object') return []
  const obj = schema as Record<string, unknown>
  const keys: string[] = []
  if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    for (const [key, child] of Object.entries(obj.properties as Record<string, unknown>)) {
      keys.push(prefix ? `${prefix}.${key}` : key)
      keys.push(...collectSchemaKeys(child, prefix ? `${prefix}.${key}` : key))
    }
  }
  if (obj.items) keys.push(...collectSchemaKeys(obj.items, `${prefix}[]`))
  for (const branchKey of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(obj[branchKey])) {
      for (const branch of obj[branchKey] as unknown[]) {
        keys.push(...collectSchemaKeys(branch, prefix))
      }
    }
  }
  return keys
}

function mkManifest(id: string): SourceManifest {
  return {
    schema_version: 1,
    adapter: 'fake',
    type: 'post',
    description: id,
    topics: [],
    example_queries: [],
    capabilities: ['timeline'],
    auth: { type: 'none' },
    params_schema: {},
    cadence_hint_seconds: 1800,
    discoverable: true,
    id,
  }
}

describe('Stream M4-A clean Middleware MCP (/api/mcp/v1 + ?profile=middleware)', () => {
  let dir: string
  let db: Database.Database
  let dedup: DedupStore
  let knowledge: KnowledgeMiddlewareStore
  let httpServer: ReturnType<typeof serve>
  let baseUrl: string
  let v1Client: Client
  let webhookCalls: Array<{ url: string; init: RequestInit }>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-v1-'))
    mkdirSync(join(dir, 'vault', 'tech'), { recursive: true })
    dedup = new DedupStore(join(dir, 'dedup.db'))
    db = new Database(':memory:')
    webhookCalls = []
    const mockFetch: WebhookFetch = async (url, init) => {
      webhookCalls.push({ url, init })
      return { status: 200, ok: true, text: async () => 'ok' }
    }
    knowledge = new KnowledgeMiddlewareStore(db, { fetch: mockFetch, allowPrivateHosts: true })

    const fakeAdapter: Adapter = {
      id: 'fake',
      init: async () => {},
      fetch: async () => [{ guid: '1', title: 't' }],
    }
    const manifests = [mkManifest('hn-best')]
    const scheduler = new Scheduler({
      registry: new Registry(manifests),
      streams: [],
      adapters: new Map([['fake', fakeAdapter]]),
      resolveCreds: async () => ({}),
      vaultRoot: join(dir, 'vault'),
      dedup,
    })
    const service = new StreamService({
      registry: new Registry(manifests),
      scheduler,
      channels: new UserStore(join(dir, 'stream.db')),
    })

    const app = new Hono()
    await mountMcp(app, service, {
      isCommunitySource: () => false,
      knowledge,
      readUrl: async (url) => {
        if (url.includes('paywall.example')) {
          return {
            text: '',
            hint: 'Paywalled page — use any-use (https://github.com/JaggerH/any-use) to fetch via browser.',
          }
        }
        return {
          title: 'Clean Middleware Article',
          text: 'A'.repeat(250),
          published: '2026-12-20',
        }
      },
    })

    httpServer = await new Promise((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0 }, () => resolve(s))
    })
    const port = (httpServer.address() as AddressInfo).port
    baseUrl = `http://127.0.0.1:${port}`

    v1Client = new Client({ name: 'v1-middleware-test', version: '0.0.0' })
    await v1Client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp/v1`)))
  })

  afterEach(async () => {
    await v1Client.close()
    await new Promise((resolve) => httpServer.close(() => resolve(undefined)))
    db.close()
    dedup.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('/api/mcp/v1 exposes exactly the 12 clean middleware tools with zero legacy bloat', async () => {
    expect(v1Client.getServerVersion()?.name).toBe('stream-middleware')
    const { tools } = await v1Client.listTools()
    const names = tools.map((t) => t.name)

    expect(tools).toHaveLength(12)
    expect(names).toEqual([...MIDDLEWARE_MCP_TOOL_NAMES])

    // Zero legacy personal-app bloat
    for (const legacy of [
      'purchase_decide',
      'netdisk_bindings',
      'cdp_look',
      'cdp_act',
      'stream_subscribe',
      'stream_unsubscribe',
      'stream_schema_register',
      'stream_webhook_subscribe',
      'stream_feedback',
    ]) {
      expect(names).not.toContain(legacy)
    }
  })

  it('all 6 read-only tools declare readOnlyHint:true, all 6 write tools declare readOnlyHint:false, and zero camelCase params exist', async () => {
    const { tools } = await v1Client.listTools()
    const byName = new Map(tools.map((t) => [t.name, t]))

    for (const name of MIDDLEWARE_READ_ONLY_TOOL_NAMES) {
      const tool = byName.get(name)
      expect(tool, `missing read-only tool ${name}`).toBeDefined()
      expect(tool!.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    }

    for (const name of MIDDLEWARE_WRITE_TOOL_NAMES) {
      const tool = byName.get(name)
      expect(tool, `missing write tool ${name}`).toBeDefined()
      expect(tool!.annotations?.readOnlyHint, name).toBe(false)
    }

    // Strict snake_case check across every tool's inputSchema (including nested object properties)
    for (const tool of tools) {
      const keys = collectSchemaKeys(tool.inputSchema)
      for (const path of keys) {
        const leaf = path.split('.').pop()!.replace(/\[\]$/, '')
        expect(leaf, `${tool.name} has non-snake_case param "${path}"`).toMatch(SNAKE_CASE_RE)
      }
    }
  })

  it('/api/mcp?profile=middleware serves the same 12 tools while legacy /api/mcp stays backward-compatible', async () => {
    const profileClient = new Client({ name: 'profile-test', version: '0.0.0' })
    await profileClient.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp?profile=middleware`)),
    )
    try {
      expect(profileClient.getServerVersion()?.name).toBe('stream-middleware')
      const profileNames = (await profileClient.listTools()).tools.map((t) => t.name)
      expect(profileNames).toEqual([...MIDDLEWARE_MCP_TOOL_NAMES])
    } finally {
      await profileClient.close()
    }

    const legacyClient = new Client({ name: 'legacy-test', version: '0.0.0' })
    await legacyClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp`)))
    try {
      expect(legacyClient.getServerVersion()?.name).toBe('stream')
      const legacyNames = (await legacyClient.listTools()).tools.map((t) => t.name)
      expect(legacyNames).toContain('stream_subscribe')
      expect(legacyNames).toContain('stream_list')
      expect(legacyNames).toContain('stream_schema_register')
      expect(legacyNames).toContain('stream_webhook_subscribe')
      expect(legacyNames.length).toBeGreaterThan(12)
    } finally {
      await legacyClient.close()
    }
  })

  it('stream_read_url returns clean extracted article fields and declines paywalls with any-use hint', async () => {
    const okRes = await v1Client.callTool({
      name: 'stream_read_url',
      arguments: { url: 'https://example.com/article-1', max_chars: 100 },
    })
    expect(okRes.isError).not.toBe(true)
    const okData = jsonOf(okRes) as {
      url: string
      title: string
      text: string
      chars: number
      truncated: boolean
      published_at: string
    }
    expect(okData).toMatchObject({
      url: 'https://example.com/article-1',
      title: 'Clean Middleware Article',
      chars: 250,
      truncated: true,
      published_at: '2026-12-20',
    })
    expect(okData.text).toContain('truncated, total 250 chars')

    const declinedRes = await v1Client.callTool({
      name: 'stream_read_url',
      arguments: { url: 'https://paywall.example/secret' },
    })
    expect(declinedRes.isError).not.toBe(true)
    const declined = jsonOf(declinedRes) as { url: string; error: string; hint: string }
    expect(declined.error).toContain('any-use')
    expect(declined.hint).toContain('https://github.com/JaggerH/any-use')
  })

  it('stream_import_sources imports OPML and OSINT presets', async () => {
    const opmlRes = await v1Client.callTool({
      name: 'stream_import_sources',
      arguments: { format: 'opml', content: OPML },
    })
    expect(opmlRes.isError).not.toBe(true)
    expect(jsonOf(opmlRes)).toMatchObject({
      format: 'opml',
      count: 1,
    })

    const osintRes = await v1Client.callTool({
      name: 'stream_import_sources',
      arguments: { format: 'osint', categories: ['macro'] },
    })
    expect(osintRes.isError).not.toBe(true)
    const osint = jsonOf(osintRes) as { format: string; sources: Array<{ sourceId: string }> }
    expect(osint.sources.map((s) => s.sourceId).sort()).toEqual(['osint:fred-cpi', 'osint:fred-gdp'])
  })

  it('end-to-end custom schema lifecycle: stream_register_schema -> stream_list_schemas -> stream_write_records -> stream_query_records', async () => {
    const reg = await v1Client.callTool({
      name: 'stream_register_schema',
      arguments: {
        schema_id: 'vulbox_project',
        name: 'Vulbox Project',
        description: 'Bug bounty programs',
        primary_key: 'project_id',
        dedup_key: 'project_id',
        update_policy: 'upsert',
        json_schema: VULBOX_SCHEMA,
      },
    })
    expect(reg.isError).not.toBe(true)
    expect(jsonOf(reg)).toMatchObject({
      schema_id: 'vulbox_project',
      version: 1,
      primary_key: 'project_id',
      update_policy: 'upsert',
    })

    const listed = await v1Client.callTool({ name: 'stream_list_schemas', arguments: {} })
    expect(listed.isError).not.toBe(true)
    expect(jsonOf(listed)).toMatchObject({
      count: 1,
      schemas: [expect.objectContaining({ schema_id: 'vulbox_project' })],
    })

    const wrote = await v1Client.callTool({
      name: 'stream_write_records',
      arguments: {
        schema_id: 'vulbox_project',
        source_id: 'src:vulbox',
        records: [
          { project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open' },
          { project_id: 'p2', name: 'Beta', min_bounty: 250, status: 'open' },
          { project_id: 'p3', name: 'Gamma', min_bounty: 900, status: 'paused' },
        ],
      },
    })
    expect(wrote.isError).not.toBe(true)
    const writeData = jsonOf(wrote) as {
      inserted: number
      updated: number
      rows: Array<{ updated_at: string }>
    }
    expect(writeData).toMatchObject({ inserted: 3, updated: 0 })
    const since = writeData.rows[0].updated_at

    const queried = await v1Client.callTool({
      name: 'stream_query_records',
      arguments: {
        schema_id: 'vulbox_project',
        where: { status: 'open' },
        sort_by: 'min_bounty',
        sort_dir: 'desc',
        limit: 1,
      },
    })
    expect(queried.isError).not.toBe(true)
    expect(jsonOf(queried)).toMatchObject({
      schema_id: 'vulbox_project',
      count: 1,
      records: [expect.objectContaining({ record_key: 'p1', data: expect.objectContaining({ min_bounty: 500 }) })],
    })

    // Update one record and query incremental diff with `since`
    await v1Client.callTool({
      name: 'stream_write_records',
      arguments: {
        schema_id: 'vulbox_project',
        records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 1500, status: 'open' }],
      },
    })
    const diff = await v1Client.callTool({
      name: 'stream_query_records',
      arguments: { schema_id: 'vulbox_project', since },
    })
    expect(jsonOf(diff)).toMatchObject({
      count: 1,
      records: [expect.objectContaining({ record_key: 'p1', data: expect.objectContaining({ min_bounty: 1500 }) })],
    })

    // Schema validation error returns isError: true
    const bad = await v1Client.callTool({
      name: 'stream_write_records',
      arguments: {
        schema_id: 'vulbox_project',
        records: [{ project_id: 'p9', name: 'Invalid', min_bounty: -50, status: 'open' }],
      },
    })
    expect(bad.isError).toBe(true)
    expect(textOf(bad)).toMatch(/min_bounty/)
  })

  it('end-to-end bi-temporal graph: stream_mutate_graph -> stream_query_graph (time-travel + markdown)', async () => {
    const ins = await v1Client.callTool({
      name: 'stream_mutate_graph',
      arguments: {
        action: 'insert',
        namespace: 'markets',
        entity_id: 'org:acme',
        entity_name: 'Acme Corp',
        relation: 'pricing',
        claim_text: 'Acme Pro costs $29/mo',
        confidence: 0.8,
        valid_from: '2026-01-01T00:00:00.000Z',
        recorded_at: '2026-01-01T00:00:00.000Z',
      },
    })
    expect(ins.isError).not.toBe(true)
    const first = jsonOf(ins) as { belief: { id: string; lifecycle: string }; markdown: string }
    expect(first.belief.lifecycle).toBe('active')
    expect(first.markdown).not.toContain(first.belief.id)
    expect(first.markdown).not.toContain('org:acme')

    const sup = await v1Client.callTool({
      name: 'stream_mutate_graph',
      arguments: {
        action: 'supersede',
        old_id: first.belief.id,
        claim_text: 'Acme Pro costs $39/mo',
        confidence: 0.9,
        valid_at: '2026-06-01T00:00:00.000Z',
      },
    })
    expect(sup.isError).not.toBe(true)
    const supData = jsonOf(sup) as {
      old: { id: string; lifecycle: string; superseded_by: string }
      next: { id: string; claim_text: string; entity_id: string }
    }
    expect(supData.old).toMatchObject({
      id: first.belief.id,
      lifecycle: 'superseded',
      superseded_by: supData.next.id,
    })
    expect(supData.next).toMatchObject({
      claim_text: 'Acme Pro costs $39/mo',
      entity_id: 'org:acme',
    })

    const rein = await v1Client.callTool({
      name: 'stream_mutate_graph',
      arguments: {
        action: 'reinforce',
        id: supData.next.id,
        signal_id: 'sig:42',
        boost_confidence: 0.05,
        verified_at: '2026-06-02T00:00:00.000Z',
      },
    })
    expect(rein.isError).not.toBe(true)
    const reinData = jsonOf(rein) as {
      belief: { reuse_count: number; confidence: number; source_signal_ids: string[] }
    }
    expect(reinData.belief.reuse_count).toBe(1)
    expect(reinData.belief.confidence).toBeCloseTo(0.95)
    expect(reinData.belief.source_signal_ids).toEqual(['sig:42'])

    // Current view returns only the active replacement
    const nowView = await v1Client.callTool({
      name: 'stream_query_graph',
      arguments: { namespace: 'markets', entity_query: 'acme' },
    })
    expect(jsonOf(nowView)).toMatchObject({
      count: 1,
      beliefs: [expect.objectContaining({ id: supData.next.id, claim_text: 'Acme Pro costs $39/mo' })],
    })

    // Time-travel query returns historical claim as clean raw Markdown
    const pastMd = await v1Client.callTool({
      name: 'stream_query_graph',
      arguments: {
        namespace: 'markets',
        as_of_valid_at: '2026-03-01T00:00:00.000Z',
        format: 'markdown',
      },
    })
    expect(pastMd.isError).not.toBe(true)
    const mdText = textOf(pastMd)
    expect(mdText).toContain('Acme Pro costs $29/mo')
    expect(mdText).not.toContain(first.belief.id)
    expect(mdText).not.toContain('org:acme')
    expect(mdText.startsWith('{')).toBe(false)

    // Historical-intent query routes automatically to superseded timeline with zero ID leakage
    const histView = await v1Client.callTool({
      name: 'stream_query_graph',
      arguments: {
        namespace: 'markets',
        query: 'What was the previous price of Acme Pro before the change?',
      },
    })
    expect(histView.isError).not.toBe(true)
    const histData = jsonOf(histView) as {
      count: number
      history_routing_applied: boolean
      matched_triggers: string[]
      beliefs: Array<{ id: string; lifecycle: string }>
      markdown: string
    }
    expect(histData.count).toBe(2)
    expect(histData.history_routing_applied).toBe(true)
    expect(histData.matched_triggers).toContain('previous')
    expect(histData.markdown).toContain('Acme Pro costs $29/mo')
    expect(histData.markdown).toContain('Acme Pro costs $39/mo')
    expect(histData.markdown).toContain('superseded')
    expect(histData.markdown).not.toContain(first.belief.id)
    expect(histData.markdown).not.toContain(supData.next.id)

    // Explicit include_history: false suppresses auto-routing
    const suppressedView = await v1Client.callTool({
      name: 'stream_query_graph',
      arguments: {
        namespace: 'markets',
        query: 'What was the previous price of Acme Pro?',
        include_history: false,
      },
    })
    expect(jsonOf(suppressedView)).toMatchObject({
      count: 1,
      history_routing_applied: false,
    })

    // Explicit include_history: true without query includes history
    const explicitHistView = await v1Client.callTool({
      name: 'stream_query_graph',
      arguments: {
        namespace: 'markets',
        include_history: true,
      },
    })
    expect(jsonOf(explicitHistView)).toMatchObject({
      count: 2,
      history_routing_applied: true,
    })
  })

  it('end-to-end L5 feedback & source health: stream_record_feedback -> stream_source_health', async () => {
    const fb1 = await v1Client.callTool({
      name: 'stream_record_feedback',
      arguments: {
        source_id: 'src:hn',
        signal_id: 'sig:1',
        action: 'cite',
      },
    })
    expect(fb1.isError).not.toBe(true)
    const fb1Data = jsonOf(fb1) as {
      source_id: string
      action: string
      alpha: number
      beta: number
      mean: number
      status: string
    }
    expect(fb1Data).toMatchObject({ source_id: 'src:hn', action: 'cite', status: 'active' })
    expect(fb1Data.alpha).toBeGreaterThan(2)
    expect(fb1Data.mean).toBeGreaterThan(0.5)

    const health = await v1Client.callTool({
      name: 'stream_source_health',
      arguments: { source_id: 'src:hn' },
    })
    expect(health.isError).not.toBe(true)
    expect(jsonOf(health)).toMatchObject({
      source: expect.objectContaining({
        source_id: 'src:hn',
        total_feedback: 1,
        status: 'active',
      }),
      sources: [expect.objectContaining({ source_id: 'src:hn' })],
      metabolism: expect.objectContaining({ total_sources: 1 }),
      sandbox: [],
    })
  })

  it('end-to-end signed webhooks: stream_manage_webhook -> stream_write_records(dispatch_webhooks) -> stream_list_webhooks', async () => {
    const created = await v1Client.callTool({
      name: 'stream_manage_webhook',
      arguments: {
        action: 'create',
        name: 'bounty-hook',
        webhook_url: 'http://127.0.0.1:9999/hook',
        filter: { schema_id: 'vulbox_project', event_types: ['records.changed'] },
      },
    })
    expect(created.isError).not.toBe(true)
    const createdData = jsonOf(created) as {
      subscription_id: string
      signing_secret: string
      subscription: { signing_secret: string }
    }
    expect(createdData.signing_secret).toMatch(/^whsec_/)
    expect(createdData.subscription.signing_secret).toContain('****')
    expect(createdData.subscription.signing_secret).not.toBe(createdData.signing_secret)

    // Register schema & write with dispatch_webhooks: true
    await v1Client.callTool({
      name: 'stream_register_schema',
      arguments: {
        schema_id: 'vulbox_project',
        name: 'Vulbox Project',
        primary_key: 'project_id',
        update_policy: 'upsert',
        json_schema: VULBOX_SCHEMA,
      },
    })
    const writeRes = await v1Client.callTool({
      name: 'stream_write_records',
      arguments: {
        schema_id: 'vulbox_project',
        records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 800, status: 'open' }],
        dispatch_webhooks: true,
      },
    })
    expect(writeRes.isError).not.toBe(true)
    const writeData = jsonOf(writeRes) as {
      webhook_matched: number
      webhook_deliveries: Array<{ status: string; event_type: string }>
    }
    expect(writeData.webhook_matched).toBe(1)
    expect(writeData.webhook_deliveries[0]).toMatchObject({
      status: 'delivered',
      event_type: 'records.changed',
    })

    // Verify HMAC-SHA256 signature on actual outbound delivery
    expect(webhookCalls).toHaveLength(1)
    const headers = webhookCalls[0].init.headers as Record<string, string>
    const rawBody = String(webhookCalls[0].init.body)
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: createdData.signing_secret,
        timestampSec: headers['X-Stream-Timestamp'],
        signature: headers['X-Stream-Signature'],
      }),
    ).toBe(true)

    // List webhooks with masked secrets + delivery audit rows
    const listed = await v1Client.callTool({
      name: 'stream_list_webhooks',
      arguments: {
        subscription_id: createdData.subscription_id,
        include_deliveries: true,
        limit: 10,
      },
    })
    expect(listed.isError).not.toBe(true)
    const listData = jsonOf(listed) as {
      count: number
      subscriptions: Array<{ signing_secret: string }>
      deliveries: Array<{ status: string; event_type: string }>
    }
    expect(listData.count).toBe(1)
    expect(listData.subscriptions[0].signing_secret).toContain('****')
    expect(listData.deliveries).toHaveLength(1)
    expect(listData.deliveries[0]).toMatchObject({ status: 'delivered', event_type: 'records.changed' })

    // Update & delete subscription
    const updated = await v1Client.callTool({
      name: 'stream_manage_webhook',
      arguments: {
        action: 'update',
        subscription_id: createdData.subscription_id,
        name: 'bounty-hook-v2',
        enabled: false,
      },
    })
    expect(jsonOf(updated)).toMatchObject({
      action: 'update',
      subscription: expect.objectContaining({ name: 'bounty-hook-v2', enabled: false }),
    })

    const deleted = await v1Client.callTool({
      name: 'stream_manage_webhook',
      arguments: { action: 'delete', subscription_id: createdData.subscription_id },
    })
    expect(jsonOf(deleted)).toMatchObject({
      action: 'delete',
      subscription_id: createdData.subscription_id,
      deleted: true,
    })

    const afterDelete = await v1Client.callTool({ name: 'stream_list_webhooks', arguments: {} })
    expect(jsonOf(afterDelete)).toMatchObject({ count: 0, subscriptions: [] })
  })

  it('stream_read_url routes through unified UrlReaderLadder (Tier 0 → Tier 1 → Tier 2) and surfaces url_plugins in stream_source_health', async () => {
    const { UrlReaderLadder } = await import('../content/url-ladder.ts')
    let shouldFailTier0 = false
    const ladder = new UrlReaderLadder({
      healthStore: knowledge.urlPluginHealth,
      plugins: [
        {
          id: 'tier0-sample',
          tier: 0,
          urlPatterns: [/^https:\/\/posts\.example\.com\/p\/\d+/],
          canaryUrl: 'https://posts.example.com/p/1',
          read: async (url) => {
            if (shouldFailTier0) throw new Error('upstream 503')
            return {
              title: 'Tier 0 Structured Post',
              author: 'Alice (@alice)',
              text: 'Structured Tier 0 response body containing enough real technical prose for verification.',
              publishedAt: '2026-12-22T00:00:00.000Z',
              canonicalUrl: url,
              metrics: { views: 1200, likes: 45 },
              hasArticle: false,
            }
          },
        },
        {
          id: 'tier1-static',
          tier: 1,
          urlPatterns: [/^https:\/\//],
          trackHealth: false,
          read: async (url) => {
            if (url.includes('/hard')) return null
            return {
              title: 'Tier 1 Fallback Article',
              text: 'Tier 1 fallback body with complete article sentences after Tier 0 failed cleanly.',
            }
          },
        },
      ],
      browserFallback: async () => ({
        title: 'Tier 2 Browser Fallback',
        text: 'Tier 2 browser automation extracted the dynamic page cleanly after Tier 1 declined.',
      }),
    })

    const server = createMiddlewareMcpServer({ knowledge, urlLadder: ladder })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await server.connect(serverT)
    const client = new Client({ name: 'url-ladder-mcp-test', version: '0.0.0' })
    await client.connect(clientT)

    try {
      // 1) Tier 0 hit returns rich structured metadata
      const tier0Res = await client.callTool({
        name: 'stream_read_url',
        arguments: { url: 'https://posts.example.com/p/101' },
      })
      expect(tier0Res.isError).not.toBe(true)
      expect(jsonOf(tier0Res)).toMatchObject({
        url: 'https://posts.example.com/p/101',
        title: 'Tier 0 Structured Post',
        author: 'Alice (@alice)',
        canonical_url: 'https://posts.example.com/p/101',
        metrics: { views: 1200, likes: 45 },
        has_article: false,
        plugin_id: 'tier0-sample',
        tier: 0,
        cached: false,
      })

      // 2) Tier 0 failure falls through cleanly to Tier 1
      shouldFailTier0 = true
      const tier1Res = await client.callTool({
        name: 'stream_read_url',
        arguments: { url: 'https://posts.example.com/p/102' },
      })
      expect(tier1Res.isError).not.toBe(true)
      expect(jsonOf(tier1Res)).toMatchObject({
        title: 'Tier 1 Fallback Article',
        plugin_id: 'tier1-static',
        tier: 1,
      })

      // 3) Tier 1 decline falls through cleanly to Tier 2 browser fallback
      const tier2Res = await client.callTool({
        name: 'stream_read_url',
        arguments: { url: 'https://dynamic.example.com/hard' },
      })
      expect(tier2Res.isError).not.toBe(true)
      expect(jsonOf(tier2Res)).toMatchObject({
        title: 'Tier 2 Browser Fallback',
        plugin_id: 'browser-fallback',
        tier: 2,
      })

      // 4) stream_source_health surfaces url_plugins health telemetry
      const healthRes = await client.callTool({
        name: 'stream_source_health',
        arguments: {},
      })
      expect(healthRes.isError).not.toBe(true)
      const healthData = jsonOf(healthRes) as {
        url_plugins: Array<{ plugin_id: string; tier: number; state: string; total_successes: number; total_failures: number }>
      }
      expect(healthData.url_plugins).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            plugin_id: 'tier0-sample',
            tier: 0,
            state: 'healthy',
            total_successes: 1,
            total_failures: 1,
          }),
        ]),
      )
    } finally {
      await client.close()
    }
  })

  it('exposes all 12 tools even without knowledge wired, returning clean isError when a knowledge tool is called', async () => {
    const server = createMiddlewareMcpServer({})
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await server.connect(serverT)
    const client = new Client({ name: 'no-knowledge', version: '0.0.0' })
    await client.connect(clientT)
    try {
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(12)
      const res = await client.callTool({ name: 'stream_list_schemas', arguments: {} })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toMatch(/Knowledge middleware store is not configured/i)
    } finally {
      await client.close()
    }
  })
})
