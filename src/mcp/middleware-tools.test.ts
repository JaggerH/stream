import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer, type McpExtras } from './server.ts'
import { toolCatalog } from './tool-catalog.ts'
import type { StreamServiceLike } from './tools.ts'
import { KnowledgeMiddlewareStore, type JsonSchema } from '../knowledge/index.ts'
import { verifyWebhookSignature, type WebhookFetch } from '../webhooks/index.ts'

const fakeService = {} as StreamServiceLike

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

type CallResult = { content: Array<{ type: string; text?: string }>; isError?: boolean }

async function makeClient(extras: McpExtras) {
  const server = createMcpServer(fakeService, extras)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'middleware-tools-test', version: '0.0.0' })
  await client.connect(clientTransport)
  return client
}

const parseText = (result: unknown): unknown => {
  const text = ((result as CallResult).content[0]?.text ?? '')
  return JSON.parse(text)
}

const textOf = (result: unknown): string => (result as CallResult).content[0]?.text ?? ''

describe('MCP Stream M2 middleware tools', () => {
  let db: Database.Database
  let knowledge: KnowledgeMiddlewareStore
  let client: Client
  let extras: McpExtras
  let webhookCalls: Array<{ url: string; init: RequestInit }>

  beforeEach(async () => {
    db = new Database(':memory:')
    webhookCalls = []
    const mockFetch: WebhookFetch = async (url, init) => {
      webhookCalls.push({ url, init })
      return { status: 200, ok: true, text: async () => 'ok' }
    }
    knowledge = new KnowledgeMiddlewareStore(db, { fetch: mockFetch, allowPrivateHosts: true })
    extras = { isCommunitySource: () => false, knowledge }
    client = await makeClient(extras)
  })

  afterEach(async () => {
    await client.close()
    db.close()
  })

  it('registers the seven middleware tools only when a knowledge store is wired', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name)
    const expected = [
      'stream_source_import',
      'stream_schema_register',
      'stream_query_records',
      'stream_query_graph',
      'stream_webhook_subscribe',
      'stream_feedback',
      'stream_source_health',
    ]
    expect(names).toEqual(expect.arrayContaining(expected))

    const withoutKnowledge = toolCatalog(fakeService, { isCommunitySource: () => false }).map((t) => t.name)
    for (const name of expected) {
      expect(withoutKnowledge).not.toContain(name)
    }
  })

  it('stream_source_import imports OPML and OSINT presets over MCP', async () => {
    const opml = await client.callTool({
      name: 'stream_source_import',
      arguments: { format: 'opml', content: OPML },
    })
    expect(opml.isError).not.toBe(true)
    const opmlResult = parseText(opml) as { format: string; sources: Array<{ url: string; tags?: string[] }> }
    expect(opmlResult.format).toBe('opml')
    expect(opmlResult.sources).toHaveLength(1)
    expect(opmlResult.sources[0]).toMatchObject({ url: 'https://alpha.example/feed.xml', tags: ['Tech'] })

    const osint = await client.callTool({
      name: 'stream_source_import',
      arguments: { format: 'osint', categories: ['macro'] },
    })
    const osintResult = parseText(osint) as { format: string; sources: Array<{ sourceId: string }> }
    expect(osintResult.format).toBe('osint')
    expect(osintResult.sources.map((s) => s.sourceId).sort()).toEqual(['osint:fred-cpi', 'osint:fred-gdp'])
  })

  it('stream_schema_register registers, lists, and rejects invalid specs', async () => {
    const registered = await client.callTool({
      name: 'stream_schema_register',
      arguments: {
        schema_id: 'vulbox_project',
        name: 'Vulbox Project',
        primary_key: 'project_id',
        dedup_key: 'project_id',
        update_policy: 'upsert',
        json_schema: VULBOX_SCHEMA,
      },
    })
    expect(registered.isError).not.toBe(true)
    const schema = parseText(registered) as { schemaId: string; version: number; updatePolicy: string }
    expect(schema).toMatchObject({ schemaId: 'vulbox_project', version: 1, updatePolicy: 'upsert' })

    const listed = await client.callTool({ name: 'stream_schema_register', arguments: { action: 'list' } })
    const schemas = parseText(listed) as Array<{ schemaId: string }>
    expect(schemas.map((s) => s.schemaId)).toEqual(['vulbox_project'])

    const invalid = await client.callTool({
      name: 'stream_schema_register',
      arguments: { action: 'register', schema_id: 'bad', name: 'Bad' },
    })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toMatch(/primaryKey|updatePolicy|jsonSchema/)
  })

  it('stream_query_records writes, queries with where/sort, and returns since diffs', async () => {
    await client.callTool({
      name: 'stream_schema_register',
      arguments: {
        schema_id: 'vulbox_project',
        name: 'Vulbox Project',
        primary_key: 'project_id',
        update_policy: 'upsert',
        json_schema: VULBOX_SCHEMA,
      },
    })

    const write = await client.callTool({
      name: 'stream_query_records',
      arguments: {
        action: 'write',
        schema_id: 'vulbox_project',
        records: [
          { project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open' },
          { project_id: 'p2', name: 'Beta', min_bounty: 250, status: 'open' },
          { project_id: 'p3', name: 'Gamma', min_bounty: 900, status: 'paused' },
        ],
        source_id: 'src:vulbox',
      },
    })
    expect(write.isError).not.toBe(true)
    const writeResult = parseText(write) as { inserted: number; updated: number; unchanged: number; rows: Array<{ updatedAt: string }> }
    expect(writeResult).toMatchObject({ inserted: 3, updated: 0, unchanged: 0 })
    const since = writeResult.rows[0].updatedAt

    const query = await client.callTool({
      name: 'stream_query_records',
      arguments: {
        action: 'query',
        schema_id: 'vulbox_project',
        where: { status: 'open' },
        sortBy: 'min_bounty',
        sortDir: 'desc',
        limit: 1,
      },
    })
    const rows = parseText(query) as Array<{ recordKey: string; data: { min_bounty: number } }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ recordKey: 'p1', data: { min_bounty: 500 } })

    await client.callTool({
      name: 'stream_query_records',
      arguments: {
        action: 'write',
        schema_id: 'vulbox_project',
        records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 1200, status: 'open' }],
      },
    })
    const diff = await client.callTool({
      name: 'stream_query_records',
      arguments: { action: 'query', schema_id: 'vulbox_project', since },
    })
    const diffRows = parseText(diff) as Array<{ recordKey: string; data: { min_bounty: number } }>
    expect(diffRows).toHaveLength(1)
    expect(diffRows[0]).toMatchObject({ recordKey: 'p1', data: { min_bounty: 1200 } })

    const invalid = await client.callTool({
      name: 'stream_query_records',
      arguments: {
        action: 'write',
        schema_id: 'vulbox_project',
        records: [{ project_id: 'p9', name: 'Bad', min_bounty: -1, status: 'open' }],
      },
    })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toMatch(/min_bounty/)
  })

  it('stream_query_graph inserts, time-travels, supersedes, reinforces, and returns ID-free context', async () => {
    const inserted = await client.callTool({
      name: 'stream_query_graph',
      arguments: {
        action: 'insert',
        namespace: 'geo',
        entityId: 'org:openai',
        entityName: 'OpenAI',
        relation: 'partnership',
        claimText: 'OpenAI partnered with Lab A',
        confidence: 0.8,
        validFrom: '2026-01-01T00:00:00.000Z',
        recordedAt: '2026-01-01T00:00:00.000Z',
      },
    })
    expect(inserted.isError).not.toBe(true)
    const first = parseText(inserted) as { belief: { id: string; lifecycle: string }; markdown: string }
    expect(first.belief.lifecycle).toBe('active')
    expect(first.markdown).toContain('OpenAI partnered with Lab A')
    expect(first.markdown).not.toContain(first.belief.id)
    expect(first.markdown).not.toContain('org:openai')

    const superseded = await client.callTool({
      name: 'stream_query_graph',
      arguments: {
        action: 'supersede',
        old_id: first.belief.id,
        next: { claimText: 'OpenAI partnered with Lab B', confidence: 0.9 },
        validAt: '2026-06-01T00:00:00.000Z',
      },
    })
    expect(superseded.isError).not.toBe(true)
    const sup = parseText(superseded) as {
      old: { id: string; lifecycle: string; supersededBy: string }
      next: { id: string; claimText: string; entityId: string }
      markdown: string
    }
    expect(sup.old).toMatchObject({ id: first.belief.id, lifecycle: 'superseded', supersededBy: sup.next.id })
    expect(sup.next).toMatchObject({ claimText: 'OpenAI partnered with Lab B', entityId: 'org:openai' })

    const current = await client.callTool({
      name: 'stream_query_graph',
      arguments: { action: 'query', namespace: 'geo' },
    })
    const currentResult = parseText(current) as {
      count: number
      beliefs: Array<{ id: string; claimText: string }>
      markdown: string
      context: string
    }
    expect(currentResult.count).toBe(1)
    expect(currentResult.beliefs[0]).toMatchObject({ id: sup.next.id, claimText: 'OpenAI partnered with Lab B' })
    expect(currentResult.context).toBe(currentResult.markdown)
    expect(currentResult.markdown).not.toContain(first.belief.id)
    expect(currentResult.markdown).not.toContain(sup.next.id)
    expect(currentResult.markdown).not.toContain('org:openai')

    const past = await client.callTool({
      name: 'stream_query_graph',
      arguments: {
        action: 'query',
        namespace: 'geo',
        asOfValidAt: '2026-03-01T00:00:00.000Z',
      },
    })
    const pastResult = parseText(past) as { beliefs: Array<{ id: string; claimText: string; lifecycle: string }> }
    expect(pastResult.beliefs).toHaveLength(1)
    expect(pastResult.beliefs[0]).toMatchObject({
      id: first.belief.id,
      claimText: 'OpenAI partnered with Lab A',
      lifecycle: 'superseded',
    })

    const reinforced = await client.callTool({
      name: 'stream_query_graph',
      arguments: {
        action: 'reinforce',
        id: sup.next.id,
        signalId: 'sig:1',
        boostConfidence: 0.05,
        verifiedAt: '2026-06-02T00:00:00.000Z',
      },
    })
    const reinforcedResult = parseText(reinforced) as {
      belief: { reuseCount: number; confidence: number; sourceSignalIds: string[] }
    }
    expect(reinforcedResult.belief).toMatchObject({ reuseCount: 1, sourceSignalIds: ['sig:1'] })
    expect(reinforcedResult.belief.confidence).toBeCloseTo(0.95)

    const missing = await client.callTool({
      name: 'stream_query_graph',
      arguments: { action: 'supersede', oldId: 'nope', next: { claimText: 'x' } },
    })
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toMatch(/Belief not found/)
  })

  it('stream_webhook_subscribe creates masked subscriptions, updates, inspects deliveries, and deletes', async () => {
    const createdRes = await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: {
        action: 'create',
        name: 'records hook',
        webhook_url: 'http://127.0.0.1:9999/hook',
        filter: { event_types: ['records.changed'] },
      },
    })
    expect(createdRes.isError).not.toBe(true)
    const created = parseText(createdRes) as {
      action: string
      id: string
      signingSecret: string
      subscription: { signingSecret: string; filter: { eventTypes: string[] } }
    }
    expect(created.action).toBe('create')
    expect(created.signingSecret).toMatch(/^whsec_/)
    expect(created.subscription.signingSecret).toMatch(/^whsec_\*\*\*\*/)
    expect(created.subscription.filter.eventTypes).toEqual(['records.changed'])

    const listed = parseText(await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'list' },
    })) as Array<{ id: string; signingSecret: string }>
    expect(listed).toHaveLength(1)
    expect(listed[0].signingSecret).toMatch(/^whsec_\*\*\*\*/)

    const updated = parseText(await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'update', id: created.id, name: 'renamed', enabled: false },
    })) as { name: string; enabled: boolean; signingSecret: string }
    expect(updated).toMatchObject({ name: 'renamed', enabled: false })
    expect(updated.signingSecret).toMatch(/^whsec_\*\*\*\*/)

    const disabledDispatch = await knowledge.webhooks.dispatcher.dispatchEvent({
      eventType: 'records.changed',
      items: [{ id: 'r1' }],
      schemaId: 'vulbox_project',
    })
    expect(disabledDispatch.matched).toBe(0)
    expect(webhookCalls).toHaveLength(0)

    await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'update', id: created.id, enabled: true },
    })
    const dispatched = await knowledge.webhooks.dispatcher.dispatchEvent({
      eventType: 'records.changed',
      items: [{ id: 'r1' }],
      schemaId: 'vulbox_project',
    })
    expect(dispatched.matched).toBe(1)
    expect(dispatched.deliveries[0].status).toBe('delivered')
    expect(webhookCalls).toHaveLength(1)
    const headers = webhookCalls[0].init.headers as Record<string, string>
    const rawBody = String(webhookCalls[0].init.body)
    expect(verifyWebhookSignature({
      rawBody,
      secret: created.signingSecret,
      timestampSec: headers['X-Stream-Timestamp'],
      signature: headers['X-Stream-Signature'],
    })).toBe(true)

    const deliveries = parseText(await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'deliveries', subscription_id: created.id, status: 'delivered', limit: 5 },
    })) as Array<{ deliveryId: string; status: string; subscriptionId: string }>
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ status: 'delivered', subscriptionId: created.id })

    const deleted = parseText(await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'delete', id: created.id },
    })) as { id: string; deleted: boolean }
    expect(deleted).toEqual({ id: created.id, deleted: true })
    const afterDelete = parseText(await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'list' },
    })) as unknown[]
    expect(afterDelete).toEqual([])

    const invalid = await client.callTool({
      name: 'stream_webhook_subscribe',
      arguments: { action: 'create', name: 'bad' },
    })
    expect(invalid.isError).toBe(true)
  })

  it('stream_feedback records anonymized reputation and stream_source_health exposes health + sandbox', async () => {
    const fb = await client.callTool({
      name: 'stream_feedback',
      arguments: {
        source_id: 'src:mcp',
        signal_id: 'sig:9',
        action: 'cite',
        recorded_at: '2026-12-01T00:00:00.000Z',
      },
    })
    expect(fb.isError).not.toBe(true)
    const feedback = parseText(fb) as {
      alpha: number
      beta: number
      mean: number
      status: string
      currentPollMinutes: number
      action: string
    }
    expect(feedback).toMatchObject({ alpha: 4, beta: 2, status: 'active', currentPollMinutes: 60, action: 'cite' })
    expect(feedback.mean).toBeCloseTo(4 / 6)

    const health = parseText(await client.callTool({
      name: 'stream_source_health',
      arguments: {},
    })) as {
      sources: Array<{ sourceId: string; mean: number; currentPollMinutes: number }>
      metabolism: { totalSources: number; active: number }
      sandbox: unknown[]
    }
    expect(health.sources).toHaveLength(1)
    expect(health.sources[0]).toMatchObject({ sourceId: 'src:mcp', currentPollMinutes: 60 })
    expect(health.metabolism).toMatchObject({ totalSources: 1, active: 1 })
    expect(health.sandbox).toEqual([])

    const proposed = parseText(await client.callTool({
      name: 'stream_source_health',
      arguments: {
        sandboxAction: 'propose',
        url: 'https://news.example.com/feed',
        discoveredFrom: 'mcp',
        observationDays: 8,
        nowIso: '2026-01-01T00:00:00.000Z',
      },
    })) as { candidate: { candidateId: string; stage: string; observationDays: number }; sandbox: unknown[] }
    expect(proposed.candidate).toMatchObject({ stage: 'candidate', observationDays: 8 })
    expect(proposed.sandbox).toHaveLength(1)

    const evaluated = parseText(await client.callTool({
      name: 'stream_source_health',
      arguments: { sandboxAction: 'evaluate', nowIso: '2026-01-10T00:00:00.000Z' },
    })) as {
      evaluation: { evaluated: number; rejected: Array<{ candidateId: string }> }
      sandbox: Array<{ stage: string }>
    }
    expect(evaluated.evaluation.evaluated).toBe(1)
    expect(evaluated.evaluation.rejected.map((c) => c.candidateId)).toEqual([proposed.candidate.candidateId])
    expect(evaluated.sandbox[0].stage).toBe('rejected')

    const invalid = await client.callTool({
      name: 'stream_feedback',
      arguments: { source_id: 'src:mcp', action: 'bogus' },
    })
    expect(invalid.isError).toBe(true)
  })
})
