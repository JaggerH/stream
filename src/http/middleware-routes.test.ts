import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KnowledgeMiddlewareStore, type JsonSchema } from '../knowledge/index.ts'
import { verifyWebhookSignature, type WebhookFetch } from '../webhooks/index.ts'
import { mountMiddlewareRoutes } from './middleware-routes.ts'

const VULBOX_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['project_id', 'name', 'min_bounty', 'status'],
  properties: {
    project_id: { type: 'string', minLength: 1 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    min_bounty: { type: 'number', minimum: 0 },
    status: { type: 'string', enum: ['open', 'paused', 'closed'] },
    scope: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
}

const WATCH_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['signalId', 'watch_url'],
  properties: {
    signalId: { type: 'string' },
    watch_url: { type: 'string' },
    title: { type: 'string' },
  },
  additionalProperties: true,
}

const HORIZON_CONFIG = {
  sources: {
    rss: [{ name: 'Example Feed', url: 'https://example.com/feed.xml', category: 'ai' }],
    reddit: { subreddits: ['LocalLLaMA'] },
  },
}

const OPML = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0"><body>
  <outline text="News">
    <outline text="Alpha" type="rss" xmlUrl="https://alpha.example/feed.xml"/>
  </outline>
</body></opml>`

const WEBHOOK = {
  watch_url: 'https://shop.example/product/42?utm_source=webhook&ref=manual',
  watch_title: 'GPU Price Watch',
  watch_uuid: '0f7d2c4a-1111-2222-3333-444455556666',
  current_snapshot: 'Price: $499',
  triggered_text: 'Price: $499\nIn stock',
  ts: 1700000000,
}

function makeApp(opts: { allowPrivateHosts?: boolean; fetch?: WebhookFetch } = {}) {
  const db = new Database(':memory:')
  const knowledge = new KnowledgeMiddlewareStore(db, opts)
  const app = new Hono()
  mountMiddlewareRoutes(app, { knowledge })
  return { app, db, knowledge }
}

function jsonRequest(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }
}

describe('/api/v1 middleware CaaS routes', () => {
  let app: Hono
  let db: Database.Database
  let knowledge: KnowledgeMiddlewareStore

  beforeEach(() => {
    ;({ app, db, knowledge } = makeApp())
  })

  afterEach(() => {
    db.close()
  })

  describe('POST /api/v1/sources/import', () => {
    it('imports a Horizon config (object and string content)', async () => {
      const objectRes = await app.request('/api/v1/sources/import', jsonRequest({ format: 'horizon', content: HORIZON_CONFIG }))
      expect(objectRes.status).toBe(200)
      const objectBody = await objectRes.json() as { ok: boolean; data: { format: string; sources: Array<{ url: string; name: string }> } }
      expect(objectBody.ok).toBe(true)
      expect(objectBody.data.format).toBe('horizon')
      expect(objectBody.data.sources.map((s) => s.url)).toEqual(expect.arrayContaining([
        'https://example.com/feed.xml',
        'https://www.reddit.com/r/LocalLLaMA/.rss',
      ]))

      const stringRes = await app.request('/api/v1/sources/import', jsonRequest({
        format: 'horizon',
        content: JSON.stringify(HORIZON_CONFIG),
      }))
      expect(stringRes.status).toBe(200)
      const stringBody = await stringRes.json() as { data: { sources: Array<{ url: string }> } }
      expect(stringBody.data.sources.map((s) => s.url).sort()).toEqual(
        objectBody.data.sources.map((s) => s.url).sort(),
      )
    })

    it('imports an OPML document', async () => {
      const res = await app.request('/api/v1/sources/import', jsonRequest({ format: 'opml', content: OPML }))
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; data: { format: string; sources: Array<{ url: string; tags?: string[] }> } }
      expect(body.ok).toBe(true)
      expect(body.data.format).toBe('opml')
      expect(body.data.sources).toHaveLength(1)
      expect(body.data.sources[0]).toMatchObject({ url: 'https://alpha.example/feed.xml', tags: ['News'] })
    })

    it('imports a Substack publication slug and URL', async () => {
      const res = await app.request('/api/v1/sources/import', jsonRequest({ format: 'substack', content: 'interconnects' }))
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; data: { format: string; sources: Array<{ url: string; sourceId: string }> } }
      expect(body.ok).toBe(true)
      expect(body.data.format).toBe('substack')
      expect(body.data.sources[0].url).toBe('https://www.interconnects.ai/feed')
    })

    it('imports OSINT presets filtered by categories', async () => {
      const res = await app.request('/api/v1/sources/import', jsonRequest({ format: 'osint', categories: ['macro'] }))
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; data: { format: string; sources: Array<{ sourceId: string }> } }
      expect(body.ok).toBe(true)
      expect(body.data.format).toBe('osint')
      expect(body.data.sources.map((s) => s.sourceId).sort()).toEqual(['osint:fred-cpi', 'osint:fred-gdp'])
    })

    it('rejects malformed JSON, unknown formats, and missing content with 400 JSON errors', async () => {
      const malformed = await app.request('/api/v1/sources/import', jsonRequest('{not-json'))
      expect(malformed.status).toBe(400)
      expect(await malformed.json()).toMatchObject({ ok: false, error: expect.stringMatching(/invalid JSON body/) })

      const unknownFormat = await app.request('/api/v1/sources/import', jsonRequest({ format: 'rss', content: 'x' }))
      expect(unknownFormat.status).toBe(400)
      expect(await unknownFormat.json()).toMatchObject({ ok: false, error: expect.stringMatching(/format/) })

      const missingContent = await app.request('/api/v1/sources/import', jsonRequest({ format: 'horizon' }))
      expect(missingContent.status).toBe(400)
      expect(await missingContent.json()).toMatchObject({ ok: false, error: expect.stringMatching(/content/) })
    })
  })

  describe('custom JSON Schemas & records', () => {
    async function registerVulboxSchema() {
      return app.request('/api/v1/schemas', jsonRequest({
        schemaId: 'vulbox_project',
        name: 'Vulbox Project',
        description: 'Bug bounty program snapshots',
        primaryKey: 'project_id',
        dedupKey: 'project_id',
        updatePolicy: 'upsert',
        jsonSchema: VULBOX_SCHEMA,
      }))
    }

    it('registers, lists, and idempotently re-registers schemas', async () => {
      const res = await registerVulboxSchema()
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; data: { schemaId: string; version: number; updatePolicy: string } }
      expect(body.ok).toBe(true)
      expect(body.data).toMatchObject({ schemaId: 'vulbox_project', version: 1, updatePolicy: 'upsert' })

      const again = await registerVulboxSchema()
      expect(again.status).toBe(200)
      expect((await again.json() as { data: { version: number } }).data.version).toBe(1)

      const list = await app.request('/api/v1/schemas')
      expect(list.status).toBe(200)
      const listBody = await list.json() as { ok: boolean; data: Array<{ schemaId: string }> }
      expect(listBody.data.map((s) => s.schemaId)).toEqual(['vulbox_project'])
    })

    it('rejects invalid schema definitions with structured 400 errors', async () => {
      const res = await app.request('/api/v1/schemas', jsonRequest({
        schemaId: 'bad_schema',
        name: 'Bad',
        primaryKey: 'id',
        updatePolicy: 'not-a-policy',
        jsonSchema: VULBOX_SCHEMA,
      }))
      expect(res.status).toBe(400)
      const body = await res.json() as { ok: boolean; error: string; errors?: unknown[] }
      expect(body.ok).toBe(false)
      expect(body.errors?.length).toBeGreaterThan(0)
    })

    it('writes records, treats reordered keys as unchanged, and validates batches atomically', async () => {
      await registerVulboxSchema()
      const first = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [
          { project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open', scope: ['web'] },
          { project_id: 'p2', name: 'Beta', min_bounty: 250, status: 'open' },
        ],
        sourceId: 'src:vulbox',
        signalId: 'sig:1',
      }))
      expect(first.status).toBe(200)
      const firstBody = await first.json() as {
        ok: boolean
        data: { inserted: number; updated: number; unchanged: number; skipped: number; versioned: number; errors: unknown[]; rows: unknown[] }
      }
      expect(firstBody.ok).toBe(true)
      expect(firstBody.data).toMatchObject({ inserted: 2, updated: 0, unchanged: 0, skipped: 0, versioned: 0, errors: [] })
      expect(firstBody.data.rows).toHaveLength(2)

      const reordered = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [{ scope: ['web'], status: 'open', min_bounty: 500, name: 'Alpha', project_id: 'p1' }],
      }))
      expect(reordered.status).toBe(200)
      expect((await reordered.json() as { data: Record<string, number> }).data).toMatchObject({
        inserted: 0, updated: 0, unchanged: 1,
      })

      const changed = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 750, status: 'open', scope: ['web'] }],
      }))
      expect(changed.status).toBe(200)
      expect((await changed.json() as { data: Record<string, number> }).data).toMatchObject({
        inserted: 0, updated: 1, unchanged: 0,
      })

      const invalid = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [
          { project_id: 'p3', name: 'Gamma', min_bounty: 100, status: 'open' },
          { project_id: 'p4', name: 'Delta', min_bounty: -1, status: 'open' },
        ],
      }))
      expect(invalid.status).toBe(400)
      const invalidBody = await invalid.json() as { ok: boolean; error: string; errors: Array<{ path: string; keyword: string }> }
      expect(invalidBody.ok).toBe(false)
      expect(invalidBody.errors.some((e) => e.path === 'min_bounty' && e.keyword === 'minimum')).toBe(true)
      expect(invalidBody.error).toContain('records[1].min_bounty')

      // Atomic batch rejection: p3 from the rejected batch never landed.
      const afterInvalid = await app.request('/api/v1/schemas/vulbox_project/records')
      const rows = (await afterInvalid.json() as { data: Array<{ recordKey: string }> }).data
      expect(rows.map((r) => r.recordKey).sort()).toEqual(['p1', 'p2'])
    })

    it('queries records with where/sort/limit and incremental since diff', async () => {
      await registerVulboxSchema()
      const first = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [
          { project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open' },
          { project_id: 'p2', name: 'Beta', min_bounty: 250, status: 'open' },
          { project_id: 'p3', name: 'Paused', min_bounty: 900, status: 'paused' },
        ],
      }))
      const firstBody = await first.json() as { data: { rows: Array<{ updatedAt: string; recordKey: string }> } }
      const since = firstBody.data.rows[0].updatedAt

      const where = encodeURIComponent(JSON.stringify({ status: 'open' }))
      const query = await app.request(
        `/api/v1/schemas/vulbox_project/records?where=${where}&sortBy=min_bounty&sortDir=desc&limit=1`,
      )
      expect(query.status).toBe(200)
      const queryBody = await query.json() as { data: Array<{ recordKey: string; data: { min_bounty: number } }> }
      expect(queryBody.data).toHaveLength(1)
      expect(queryBody.data[0]).toMatchObject({ recordKey: 'p1', data: { min_bounty: 500 } })

      const update = await app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
        records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 1000, status: 'open' }],
      }))
      expect(update.status).toBe(200)

      const sinceQuery = await app.request(
        `/api/v1/schemas/vulbox_project/records?since=${encodeURIComponent(since)}`,
      )
      expect(sinceQuery.status).toBe(200)
      const diff = (await sinceQuery.json() as { data: Array<{ recordKey: string; data: { min_bounty: number } }> }).data
      expect(diff).toHaveLength(1)
      expect(diff[0]).toMatchObject({ recordKey: 'p1', data: { min_bounty: 1000 } })
    })

    it('returns 404 for unknown schemas and 400 for invalid query parameters', async () => {
      const unknownPost = await app.request('/api/v1/schemas/nope/records', jsonRequest({ records: [{}] }))
      expect(unknownPost.status).toBe(404)
      expect(await unknownPost.json()).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown schema/) })

      const unknownGet = await app.request('/api/v1/schemas/nope/records')
      expect(unknownGet.status).toBe(404)

      await registerVulboxSchema()
      const badWhere = await app.request('/api/v1/schemas/vulbox_project/records?where=%7Bbad')
      expect(badWhere.status).toBe(400)
      const badSortDir = await app.request('/api/v1/schemas/vulbox_project/records?sortDir=sideways')
      expect(badSortDir.status).toBe(400)
      const badLimit = await app.request('/api/v1/schemas/vulbox_project/records?limit=-2')
      expect(badLimit.status).toBe(400)
    })
  })

  describe('Mode A bi-temporal graph beliefs', () => {
    async function insertBelief() {
      const res = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'insert',
        namespace: 'geo',
        entityId: 'org:openai',
        entityName: 'OpenAI',
        relation: 'partnership',
        claimText: 'OpenAI partnered with Lab A',
        tier: 'tactical',
        confidence: 0.8,
        campTag: 'labs',
        validFrom: '2026-01-01T00:00:00.000Z',
        recordedAt: '2026-01-01T00:00:00.000Z',
        lastVerifiedAt: '2026-01-01T00:00:00.000Z',
      }))
      expect(res.status).toBe(200)
      return (await res.json() as { ok: boolean; data: { id: string; lifecycle: string; claimText: string } }).data
    }

    it('inserts, supersedes atomically, time-travels by valid time, and renders ID-free markdown', async () => {
      const first = await insertBelief()
      expect(first).toMatchObject({ lifecycle: 'active', claimText: 'OpenAI partnered with Lab A' })

      const supersedeRes = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'supersede',
        oldId: first.id,
        next: { claimText: 'OpenAI partnered with Lab B', confidence: 0.9 },
        validAt: '2026-06-01T00:00:00.000Z',
      }))
      expect(supersedeRes.status).toBe(200)
      const superseded = await supersedeRes.json() as {
        ok: boolean
        action: string
        data: {
          old: { id: string; lifecycle: string; validTo: string | null; supersededBy: string | null; entityId: string }
          previous: { id: string }
          next: { id: string; claimText: string; entityId: string; namespace: string; validFrom: string }
        }
      }
      expect(superseded.action).toBe('supersede')
      expect(superseded.data.old).toMatchObject({
        id: first.id,
        lifecycle: 'superseded',
        validTo: '2026-06-01T00:00:00.000Z',
        supersededBy: superseded.data.next.id,
        entityId: 'org:openai',
      })
      expect(superseded.data.previous.id).toBe(first.id)
      expect(superseded.data.next).toMatchObject({
        claimText: 'OpenAI partnered with Lab B',
        entityId: 'org:openai',
        namespace: 'geo',
        validFrom: '2026-06-01T00:00:00.000Z',
      })

      const currentRes = await app.request('/api/v1/graph/beliefs?namespace=geo')
      expect(currentRes.status).toBe(200)
      const current = (await currentRes.json() as { data: Array<{ id: string; claimText: string }> }).data
      expect(current).toHaveLength(1)
      expect(current[0]).toMatchObject({ id: superseded.data.next.id, claimText: 'OpenAI partnered with Lab B' })

      // Event-time travel: at March 2026 only the pre-supersede belief was valid.
      const pastRes = await app.request('/api/v1/graph/beliefs?namespace=geo&asOfValidAt=2026-03-01T00:00:00.000Z')
      expect(pastRes.status).toBe(200)
      const past = (await pastRes.json() as { data: Array<{ id: string; claimText: string; lifecycle: string }> }).data
      expect(past).toHaveLength(1)
      expect(past[0]).toMatchObject({ id: first.id, claimText: 'OpenAI partnered with Lab A', lifecycle: 'superseded' })

      // Markdown rendering must leak zero internal IDs (belief ids, entityId, supersededBy).
      const mdRes = await app.request('/api/v1/graph/beliefs?namespace=geo&format=markdown')
      expect(mdRes.status).toBe(200)
      const mdBody = await mdRes.json() as { ok: boolean; format: string; data: string }
      expect(mdBody).toMatchObject({ ok: true, format: 'markdown' })
      expect(mdBody.data).toContain('OpenAI')
      expect(mdBody.data).toContain('OpenAI partnered with Lab B')
      const rawMd = JSON.stringify(mdBody)
      expect(rawMd).not.toContain(first.id)
      expect(rawMd).not.toContain(superseded.data.next.id)
      expect(rawMd).not.toContain('org:openai')
      expect(rawMd).not.toContain('supersededBy')

      // Historical-intent query automatically includes superseded rows and renders timeline markdown.
      const histRes = await app.request(
        '/api/v1/knowledge/graph?namespace=geo&query=' +
          encodeURIComponent('Who did OpenAI partner with previously?') +
          '&format=markdown',
      )
      expect(histRes.status).toBe(200)
      const histBody = await histRes.json() as {
        ok: boolean
        format: string
        data: string
        meta: { historyRoutingApplied: boolean; matchedTriggers: string[] }
      }
      expect(histBody.ok).toBe(true)
      expect(histBody.meta.historyRoutingApplied).toBe(true)
      expect(histBody.meta.matchedTriggers).toContain('previous')
      expect(histBody.data).toContain('OpenAI partnered with Lab A')
      expect(histBody.data).toContain('OpenAI partnered with Lab B')
      expect(histBody.data).toContain('superseded')
      expect(histBody.data).not.toContain(first.id)
      expect(histBody.data).not.toContain(superseded.data.next.id)

      // Explicit includeHistory=false suppresses historical routing.
      const suppressRes = await app.request(
        '/api/v1/graph/beliefs?namespace=geo&query=' +
          encodeURIComponent('Who did OpenAI partner with previously?') +
          '&includeHistory=false',
      )
      expect(suppressRes.status).toBe(200)
      const suppressBody = await suppressRes.json() as {
        data: Array<{ id: string }>
        meta: { historyRoutingApplied: boolean }
      }
      expect(suppressBody.meta.historyRoutingApplied).toBe(false)
      expect(suppressBody.data.map((b) => b.id)).toEqual([superseded.data.next.id])

      // Explicit includeHistory=true without query includes superseded beliefs.
      const explicitHistRes = await app.request('/api/v1/graph/beliefs?namespace=geo&includeHistory=true')
      expect(explicitHistRes.status).toBe(200)
      const explicitHistBody = await explicitHistRes.json() as {
        data: Array<{ id: string }>
        meta: { historyRoutingApplied: boolean }
      }
      expect(explicitHistBody.meta.historyRoutingApplied).toBe(true)
      expect(explicitHistBody.data.map((b) => b.id).sort()).toEqual([first.id, superseded.data.next.id].sort())
    })

    it('reinforces a belief and runs decay', async () => {
      const belief = await insertBelief()
      const reinforceRes = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'reinforce',
        id: belief.id,
        signalId: 'sig:reinforce',
        boostConfidence: 0.1,
        verifiedAt: '2026-02-01T00:00:00.000Z',
      }))
      expect(reinforceRes.status).toBe(200)
      const reinforced = await reinforceRes.json() as {
        ok: boolean
        data: { reuseCount: number; confidence: number; sourceSignalIds: string[]; lastVerifiedAt: string }
      }
      expect(reinforced.data.reuseCount).toBe(1)
      expect(reinforced.data.confidence).toBeCloseTo(0.9)
      expect(reinforced.data.sourceSignalIds).toEqual(['sig:reinforce'])
      expect(reinforced.data.lastVerifiedAt).toBe('2026-02-01T00:00:00.000Z')

      const decayRes = await app.request('/api/v1/graph/decay', jsonRequest({ nowIso: '2027-01-01T00:00:00.000Z' }))
      expect(decayRes.status).toBe(200)
      const decay = await decayRes.json() as {
        ok: boolean
        data: { evaluated: number; transitioned: number; transitions: Array<{ from: string; to: string }> }
      }
      expect(decay.ok).toBe(true)
      expect(decay.data.evaluated).toBe(1)
      expect(decay.data.transitioned).toBeGreaterThanOrEqual(1)

      const decayBad = await app.request('/api/v1/graph/decay', jsonRequest({ nowIso: 'not-a-date' }))
      expect(decayBad.status).toBe(400)
    })

    it('returns structured 400 / 404 errors for invalid graph requests', async () => {
      const missingClaim = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'insert',
        entityId: 'e',
        entityName: 'E',
      }))
      expect(missingClaim.status).toBe(400)
      expect(await missingClaim.json()).toMatchObject({ ok: false, error: expect.stringMatching(/claimText/) })

      const unknownAction = await app.request('/api/v1/graph/beliefs', jsonRequest({ action: 'explode' }))
      expect(unknownAction.status).toBe(400)

      const missingOld = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'supersede',
        oldId: 'does-not-exist',
        next: { claimText: 'x' },
      }))
      expect(missingOld.status).toBe(404)
      expect(await missingOld.json()).toMatchObject({ ok: false, error: expect.stringMatching(/Belief not found/) })

      const missingReinforce = await app.request('/api/v1/graph/beliefs', jsonRequest({
        action: 'reinforce',
        id: 'does-not-exist',
      }))
      expect(missingReinforce.status).toBe(404)

      const badFormat = await app.request('/api/v1/graph/beliefs?format=xml')
      expect(badFormat.status).toBe(400)
    })
  })

  describe('POST /api/v1/ingest/changedetection', () => {
    it('normalizes a changedetection.io webhook payload into a RawSignal', async () => {
      const res = await app.request('/api/v1/ingest/changedetection', jsonRequest(WEBHOOK))
      expect(res.status).toBe(200)
      const body = await res.json() as {
        ok: boolean
        data: {
          adapter: string
          sourceId: string
          title: string
          bodyText: string
          canonicalUrl: string
          publishedAt: string
          rawPayload: Record<string, unknown>
        }
        persisted?: unknown
      }
      expect(body.ok).toBe(true)
      expect(body.data).toMatchObject({
        adapter: 'changedetection',
        sourceId: 'changedetection:0f7d2c4a-1111-2222-3333-444455556666',
        title: 'GPU Price Watch',
        bodyText: 'Price: $499\nIn stock',
        canonicalUrl: 'https://shop.example/product/42',
        publishedAt: '2023-11-14T22:13:20.000Z',
      })
      expect(body.data.rawPayload).toMatchObject({ watch_url: WEBHOOK.watch_url, watch_uuid: WEBHOOK.watch_uuid })
      expect(body.persisted).toBeUndefined()
    })

    it('optionally persists to a custom schema via targetSchema', async () => {
      await app.request('/api/v1/schemas', jsonRequest({
        schemaId: 'product_watch',
        name: 'Product Watch',
        primaryKey: 'signalId',
        updatePolicy: 'upsert',
        jsonSchema: WATCH_SCHEMA,
      }))

      const res = await app.request('/api/v1/ingest/changedetection?targetSchema=product_watch', jsonRequest(WEBHOOK))
      expect(res.status).toBe(200)
      const body = await res.json() as {
        ok: boolean
        persisted: Array<{ mode: string; schemaId: string; result: { inserted: number } }>
      }
      expect(body.ok).toBe(true)
      expect(body.persisted).toHaveLength(1)
      expect(body.persisted[0]).toMatchObject({
        mode: 'schema',
        schemaId: 'product_watch',
        result: { inserted: 1 },
      })

      const records = await app.request('/api/v1/schemas/product_watch/records')
      const rows = (await records.json() as { data: Array<{ data: Record<string, unknown> }> }).data
      expect(rows).toHaveLength(1)
      expect(rows[0].data).toMatchObject({
        watch_url: WEBHOOK.watch_url,
        title: 'GPU Price Watch',
        canonicalUrl: 'https://shop.example/product/42',
      })

      const unknown = await app.request('/api/v1/ingest/changedetection?targetSchema=nope', jsonRequest(WEBHOOK))
      expect(unknown.status).toBe(404)
    })

    it('optionally persists a belief in a namespace', async () => {
      const res = await app.request(
        '/api/v1/ingest/changedetection?namespace=watch&sourceId=changedetection:shop',
        jsonRequest(WEBHOOK),
      )
      expect(res.status).toBe(200)
      const body = await res.json() as {
        ok: boolean
        persisted: Array<{ mode: string; namespace: string; belief: { id: string; claimText: string; entityName: string } }>
      }
      expect(body.ok).toBe(true)
      expect(body.persisted[0]).toMatchObject({
        mode: 'graph',
        namespace: 'watch',
        belief: { claimText: 'Price: $499\nIn stock', entityName: 'GPU Price Watch' },
      })

      const graph = await app.request('/api/v1/graph/beliefs?namespace=watch')
      const beliefs = (await graph.json() as { data: Array<{ claimText: string; sourceSignalIds: string[] }> }).data
      expect(beliefs).toHaveLength(1)
      expect(beliefs[0]).toMatchObject({ claimText: 'Price: $499\nIn stock' })
      expect(beliefs[0].sourceSignalIds).toHaveLength(1)
    })

    it('rejects malformed payloads and unsafe URLs with 400 JSON errors', async () => {
      const malformed = await app.request('/api/v1/ingest/changedetection', jsonRequest('{nope'))
      expect(malformed.status).toBe(400)
      expect(await malformed.json()).toMatchObject({ ok: false, error: expect.stringMatching(/invalid JSON/) })

      const missingUrl = await app.request('/api/v1/ingest/changedetection', jsonRequest({ watch_title: 'x' }))
      expect(missingUrl.status).toBe(400)

      const unsafe = await app.request('/api/v1/ingest/changedetection', jsonRequest({
        watch_url: 'javascript:alert(1)',
      }))
      expect(unsafe.status).toBe(400)
      expect(await unsafe.json()).toMatchObject({ ok: false, error: expect.stringMatching(/watch_url/) })
    })
  })

  describe('M3-B subscriptions & signed webhook dispatch', () => {
    it('creates masked subscriptions, dispatches signed records.changed on writes, and audits deliveries', async () => {
      const calls: Array<{ url: string; init: RequestInit }> = []
      const mockFetch: WebhookFetch = async (url, init) => {
        calls.push({ url, init })
        return { status: 200, ok: true, text: async () => 'ok' }
      }
      const local = makeApp({ fetch: mockFetch })
      try {
        await local.app.request('/api/v1/schemas', jsonRequest({
          schemaId: 'vulbox_project',
          name: 'Vulbox Project',
          primaryKey: 'project_id',
          dedupKey: 'project_id',
          updatePolicy: 'upsert',
          jsonSchema: VULBOX_SCHEMA,
        }))

        const createdRes = await local.app.request('/api/v1/subscriptions', jsonRequest({
          name: 'records hook',
          webhookUrl: 'https://hooks.example.com/stream',
          filter: { eventTypes: ['records.changed'], schemaId: 'vulbox_project' },
        }))
        expect(createdRes.status).toBe(200)
        const created = await createdRes.json() as {
          ok: boolean
          data: { id: string; signingSecret: string; subscription: { signingSecret: string } }
        }
        expect(created.ok).toBe(true)
        expect(created.data.signingSecret).toMatch(/^whsec_/)
        expect(created.data.subscription.signingSecret).toMatch(/^whsec_\*\*\*\*/)
        expect(created.data.signingSecret).not.toBe(created.data.subscription.signingSecret)
        const subId = created.data.id

        const listRes = await local.app.request('/api/v1/subscriptions')
        expect(listRes.status).toBe(200)
        const list = (await listRes.json() as { data: Array<{ signingSecret: string }> }).data
        expect(list).toHaveLength(1)
        expect(list[0].signingSecret).toMatch(/^whsec_\*\*\*\*/)

        const patchRes = await local.app.request(`/api/v1/subscriptions/${subId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'renamed', enabled: true }),
        })
        expect(patchRes.status).toBe(200)
        expect((await patchRes.json() as { data: { name: string; enabled: boolean } }).data).toMatchObject({
          name: 'renamed',
          enabled: true,
        })

        const badPatch = await local.app.request(`/api/v1/subscriptions/${subId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ webhookUrl: 'ftp://example.com/x' }),
        })
        expect(badPatch.status).toBe(400)
        const missingPatch = await local.app.request('/api/v1/subscriptions/sub_missing', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'x' }),
        })
        expect(missingPatch.status).toBe(404)

        const writeRes = await local.app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
          records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open' }],
          sourceId: 'src:vulbox',
          dispatchWebhooks: true,
        }))
        expect(writeRes.status).toBe(200)
        const writeBody = await writeRes.json() as {
          ok: boolean
          data: {
            inserted: number
            webhookDeliveries: Array<{ status: string; subscriptionId: string; deliveryId: string }>
            webhookSummary: { eventType: string; matched: number; delivered: number; failed: number }
          }
          webhookDeliveries: Array<{ status: string }>
        }
        expect(writeBody.ok).toBe(true)
        expect(writeBody.data).toMatchObject({
          inserted: 1,
          webhookSummary: { eventType: 'records.changed', matched: 1, delivered: 1, failed: 0 },
        })
        expect(writeBody.data.webhookDeliveries).toHaveLength(1)
        expect(writeBody.data.webhookDeliveries[0]).toMatchObject({ status: 'delivered', subscriptionId: subId })
        expect(writeBody.webhookDeliveries).toHaveLength(1)
        expect(calls).toHaveLength(1)
        const headers = calls[0].init.headers as Record<string, string>
        const rawBody = String(calls[0].init.body)
        expect(headers['X-Stream-Event']).toBe('records.changed')
        expect(verifyWebhookSignature({
          rawBody,
          secret: created.data.signingSecret,
          timestampSec: headers['X-Stream-Timestamp'],
          signature: headers['X-Stream-Signature'],
        })).toBe(true)
        const envelope = JSON.parse(rawBody) as {
          schema: string
          eventType: string
          subscriptionId: string
          items: Array<{ data: { project_id: string } }>
          meta: { schemaId: string; sourceId: string; totalItems: number }
        }
        expect(envelope).toMatchObject({
          schema: 'stream.webhook.delivery.v1',
          eventType: 'records.changed',
          subscriptionId: subId,
          meta: { schemaId: 'vulbox_project', sourceId: 'src:vulbox', totalItems: 1 },
        })
        expect(envelope.items[0].data.project_id).toBe('p1')

        // Unchanged writes must not dispatch anything.
        const unchangedRes = await local.app.request('/api/v1/schemas/vulbox_project/records', jsonRequest({
          records: [{ project_id: 'p1', name: 'Alpha', min_bounty: 500, status: 'open' }],
          dispatchWebhooks: true,
        }))
        const unchangedBody = await unchangedRes.json() as {
          data: { inserted: number; updated: number; webhookDeliveries?: unknown }
        }
        expect(unchangedBody.data).toMatchObject({ inserted: 0, updated: 0 })
        expect(unchangedBody.data.webhookDeliveries).toBeUndefined()
        expect(calls).toHaveLength(1)

        const deliveriesRes = await local.app.request(`/api/v1/subscriptions/${subId}/deliveries?status=delivered&limit=10`)
        expect(deliveriesRes.status).toBe(200)
        const deliveries = (await deliveriesRes.json() as { data: Array<{ status: string }> }).data
        expect(deliveries).toHaveLength(1)
        expect(deliveries[0].status).toBe('delivered')
        expect((await local.app.request(`/api/v1/subscriptions/${subId}/deliveries?status=bogus`)).status).toBe(400)
        expect((await local.app.request(`/api/v1/subscriptions/${subId}/deliveries?limit=0`)).status).toBe(400)
        expect((await local.app.request('/api/v1/subscriptions/sub_missing/deliveries')).status).toBe(404)

        const delRes = await local.app.request(`/api/v1/subscriptions/${subId}`, { method: 'DELETE' })
        expect(delRes.status).toBe(200)
        expect((await local.app.request(`/api/v1/subscriptions/${subId}`, { method: 'DELETE' })).status).toBe(404)
      } finally {
        local.db.close()
      }
    })

    it('dispatches beliefs.updated on insert/supersede and supports manual webhook dispatch', async () => {
      const calls: Array<{ url: string; init: RequestInit }> = []
      const mockFetch: WebhookFetch = async (url, init) => {
        calls.push({ url, init })
        return { status: 200, ok: true, text: async () => 'ok' }
      }
      const local = makeApp({ fetch: mockFetch })
      try {
        const createdRes = await local.app.request('/api/v1/subscriptions', jsonRequest({
          name: 'beliefs hook',
          webhookUrl: 'https://hooks.example.com/beliefs',
          filter: { eventTypes: ['beliefs.updated'], namespace: 'geo' },
        }))
        const created = await createdRes.json() as { data: { id: string; signingSecret: string } }

        const insertRes = await local.app.request('/api/v1/graph/beliefs', jsonRequest({
          action: 'insert',
          namespace: 'geo',
          entityId: 'org:openai',
          entityName: 'OpenAI',
          claimText: 'OpenAI partnered with Lab A',
          campTag: 'labs',
          dispatchWebhooks: true,
        }))
        expect(insertRes.status).toBe(200)
        const inserted = await insertRes.json() as {
          data: { id: string }
          webhookDeliveries: Array<{ status: string }>
          webhookSummary: { eventType: string; matched: number; delivered: number }
        }
        expect(inserted.webhookDeliveries).toHaveLength(1)
        expect(inserted.webhookSummary).toMatchObject({ eventType: 'beliefs.updated', matched: 1, delivered: 1 })

        const supersedeRes = await local.app.request('/api/v1/graph/beliefs', jsonRequest({
          action: 'supersede',
          oldId: inserted.data.id,
          next: { claimText: 'OpenAI partnered with Lab B' },
          validAt: '2026-06-01T00:00:00.000Z',
          dispatchWebhooks: true,
        }))
        expect(supersedeRes.status).toBe(200)
        const superseded = await supersedeRes.json() as {
          webhookDeliveries: Array<{ status: string }>
          webhookSummary: { matched: number; delivered: number }
        }
        expect(superseded.webhookDeliveries).toHaveLength(1)
        expect(superseded.webhookSummary).toMatchObject({ matched: 1, delivered: 1 })
        expect(calls).toHaveLength(2)
        const headers = calls[1].init.headers as Record<string, string>
        const rawBody = String(calls[1].init.body)
        expect(verifyWebhookSignature({
          rawBody,
          secret: created.data.signingSecret,
          timestampSec: headers['X-Stream-Timestamp'],
          signature: headers['X-Stream-Signature'],
        })).toBe(true)
        const envelope = JSON.parse(rawBody) as {
          eventType: string
          items: Array<{ claimText: string }>
          meta: { namespace: string; totalItems: number }
        }
        expect(envelope).toMatchObject({ eventType: 'beliefs.updated', meta: { namespace: 'geo', totalItems: 2 } })
        expect(envelope.items).toHaveLength(2)

        const manualRes = await local.app.request('/api/v1/webhooks/dispatch', jsonRequest({
          eventType: 'beliefs.updated',
          items: [{ claimText: 'manual' }],
          namespace: 'geo',
        }))
        expect(manualRes.status).toBe(200)
        const manual = await manualRes.json() as {
          data: { matched: number; deliveries: Array<{ status: string }> }
        }
        expect(manual.data.matched).toBe(1)
        expect(manual.data.deliveries[0].status).toBe('delivered')

        expect((await local.app.request('/api/v1/webhooks/dispatch', jsonRequest({
          eventType: 'nope',
          items: [],
        }))).status).toBe(400)
        expect((await local.app.request('/api/v1/webhooks/dispatch', jsonRequest({
          eventType: 'signals.batch',
        }))).status).toBe(400)
      } finally {
        local.db.close()
      }
    })

    it('enforces the SSRF guard by default and honors allowPrivateHosts', async () => {
      const blocked = await app.request('/api/v1/subscriptions', jsonRequest({
        name: 'local',
        webhookUrl: 'http://127.0.0.1:9999/hook',
      }))
      expect(blocked.status).toBe(400)
      expect(await blocked.json()).toMatchObject({
        ok: false,
        error: expect.stringMatching(/public address|allowPrivateHosts/),
      })
      const local = makeApp({ allowPrivateHosts: true })
      try {
        const allowed = await local.app.request('/api/v1/subscriptions', jsonRequest({
          name: 'local',
          webhookUrl: 'http://127.0.0.1:9999/hook',
        }))
        expect(allowed.status).toBe(200)
      } finally {
        local.db.close()
      }
    })
  })

  describe('M3-A L5 feedback, source health & sandbox', () => {
    it('records anonymized feedback, updates Beta(α,β) polling/metabolism, and runs the sandbox lifecycle', async () => {
      const first = await app.request('/api/v1/feedback', jsonRequest({
        sourceId: 'src:alpha',
        signalId: 'sig:1',
        action: 'cite',
        recordedAt: '2026-12-01T00:00:00.000Z',
        userId: 'user-secret',
        email: 'x@example.com',
      }))
      expect(first.status).toBe(200)
      const firstBody = await first.json() as {
        data: { alpha: number; beta: number; mean: number; status: string; currentPollMinutes: number; action: string; weight: number }
      }
      expect(firstBody.data).toMatchObject({ alpha: 4, beta: 2, status: 'active', currentPollMinutes: 60, action: 'cite', weight: 2 })
      expect(firstBody.data.mean).toBeCloseTo(4 / 6)

      const second = await app.request('/api/v1/feedback', jsonRequest({
        sourceId: 'src:alpha',
        action: 'cite',
        recordedAt: '2026-12-01T00:01:00.000Z',
      }))
      const secondBody = await second.json() as {
        data: { alpha: number; beta: number; mean: number; currentPollMinutes: number }
      }
      expect(secondBody.data.alpha).toBe(6)
      expect(secondBody.data.mean).toBeCloseTo(0.75)
      expect(secondBody.data.currentPollMinutes).toBe(30)

      // Zero user PII persisted: only the anonymized feedback columns exist.
      const rows = knowledge.intelligence.reputation.listFeedback('src:alpha')
      expect(rows).toHaveLength(2)
      expect(Object.keys(rows[0]).sort()).toEqual(['action', 'id', 'recordedAt', 'signalId', 'sourceId', 'weight'])
      expect(JSON.stringify(rows)).not.toContain('user-secret')
      expect(JSON.stringify(rows)).not.toContain('x@example.com')

      expect((await app.request('/api/v1/feedback', jsonRequest({ sourceId: 'src:alpha', action: 'share' }))).status).toBe(400)
      expect((await app.request('/api/v1/feedback', jsonRequest({
        sourceId: 'src:alpha',
        action: 'engage',
        recordedAt: 'not-a-date',
      }))).status).toBe(400)

      for (let i = 0; i < 10; i++) {
        const res = await app.request('/api/v1/feedback', jsonRequest({
          sourceId: 'src:noisy',
          action: 'false_positive',
          recordedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        }))
        expect(res.status).toBe(200)
      }

      const healthRes = await app.request('/api/v1/sources/health')
      expect(healthRes.status).toBe(200)
      const health = await healthRes.json() as {
        data: {
          sources: Array<{ sourceId: string; status: string; mean: number; currentPollMinutes: number }>
          metabolism: { totalSources: number; active: number; quarantined: Array<{ sourceId: string }>; pruneCandidates: string[] }
          sandbox: Array<{ candidateId: string }>
        }
      }
      expect(health.data.sources.map((s) => s.sourceId)).toEqual(expect.arrayContaining(['src:alpha', 'src:noisy']))
      const noisy = health.data.sources.find((s) => s.sourceId === 'src:noisy')!
      expect(noisy).toMatchObject({ status: 'quarantined', currentPollMinutes: 240 })
      expect(noisy.mean).toBeLessThan(0.2)
      expect(health.data.metabolism).toMatchObject({ totalSources: 2, active: 1, pruneCandidates: ['src:noisy'] })
      expect(health.data.metabolism.quarantined.map((s) => s.sourceId)).toEqual(['src:noisy'])

      const single = await app.request('/api/v1/sources/health?sourceId=src:alpha')
      const singleBody = await single.json() as {
        data: { sources: Array<{ sourceId: string }>; source: { sourceId: string } }
      }
      expect(singleBody.data.sources).toHaveLength(1)
      expect(singleBody.data.source.sourceId).toBe('src:alpha')
      expect((await app.request('/api/v1/sources/health?status=bogus')).status).toBe(400)

      const proposed = await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'propose',
        url: 'https://news.example.com/feed',
        discoveredFrom: 'manual',
        observationDays: 10,
        nowIso: '2026-01-01T00:00:00.000Z',
      }))
      expect(proposed.status).toBe(200)
      const candidate = (await proposed.json() as {
        data: { candidateId: string; stage: string; observationDays: number }
      }).data
      expect(candidate).toMatchObject({ stage: 'candidate', observationDays: 10 })

      const observed = await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'observe',
        candidateId: candidate.candidateId,
        signalsDelta: 3,
        positiveDelta: 4,
        nowIso: '2026-01-02T00:00:00.000Z',
      }))
      expect(observed.status).toBe(200)
      expect((await observed.json() as { data: { stage: string; signalsSeen: number } }).data).toMatchObject({
        stage: 'observing',
        signalsSeen: 3,
      })

      const evaluated = await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'evaluate',
        nowIso: '2026-01-12T00:00:00.000Z',
      }))
      expect(evaluated.status).toBe(200)
      const evalBody = await evaluated.json() as {
        data: {
          evaluated: number
          graduated: Array<{ candidateId: string; stage: string }>
          rejected: Array<{ candidateId: string }>
        }
      }
      expect(evalBody.data.evaluated).toBe(1)
      expect(evalBody.data.graduated.map((c) => c.candidateId)).toEqual([candidate.candidateId])

      const proposed2 = await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'propose',
        url: 'https://idle.example.com/feed',
        observationDays: 7,
        nowIso: '2026-02-01T00:00:00.000Z',
      }))
      const candidate2 = (await proposed2.json() as { data: { candidateId: string } }).data
      const evaluated2 = await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'evaluate',
        nowIso: '2026-02-10T00:00:00.000Z',
      }))
      const evalBody2 = await evaluated2.json() as {
        data: { rejected: Array<{ candidateId: string; decisionReason: string }> }
      }
      expect(evalBody2.data.rejected.map((c) => c.candidateId)).toEqual([candidate2.candidateId])

      const finalHealth = await app.request('/api/v1/sources/health')
      const finalBody = await finalHealth.json() as { data: { sandbox: Array<{ candidateId: string; stage: string }> } }
      expect(finalBody.data.sandbox).toHaveLength(2)

      expect((await app.request('/api/v1/sources/sandbox', jsonRequest({ action: 'bogus' }))).status).toBe(400)
      expect((await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'observe',
        candidateId: 'sbx_missing',
      }))).status).toBe(404)
      expect((await app.request('/api/v1/sources/sandbox', jsonRequest({
        action: 'propose',
        url: 'not a url',
      }))).status).toBe(400)
    })
  })

  describe('M3-A L2/L4 intelligence evaluate', () => {
    it('runs official attribution, guarded bridging, blindspots, and signed webhook dispatch', async () => {
      const calls: Array<{ url: string; init: RequestInit }> = []
      const mockFetch: WebhookFetch = async (url, init) => {
        calls.push({ url, init })
        return { status: 200, ok: true, text: async () => 'ok' }
      }
      const local = makeApp({ fetch: mockFetch })
      try {
        const subRes = await local.app.request('/api/v1/subscriptions', jsonRequest({
          name: 'blindspot hook',
          webhookUrl: 'https://hooks.example.com/blindspot',
          filter: { eventTypes: ['blindspot.detected'], blindspotOnly: true },
        }))
        expect(subRes.status).toBe(200)
        const sub = (await subRes.json() as { data: { id: string; signingSecret: string } }).data

        const neutralRes = await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          signals: [
            { signalId: 's-echo', url: 'https://news.example.com/story', camp: 'left', publishedAt: '2025-12-31T00:00:00.000Z' },
            { signalId: 's-official', canonicalUrl: 'https://openai.com/index/announcement', camp: 'left', publishedAt: '2026-01-01T00:00:00.000Z' },
          ],
        }))
        expect(neutralRes.status).toBe(200)
        const neutral = await neutralRes.json() as {
          data: {
            attribution: {
              primarySignalId: string
              reason: string
              primaryInferred: boolean
              echoCount: number
              matchedDomain: string
            }
            bridging: { multiplier: number; status: string; isEchoChamber: boolean }
            blindspots: unknown[]
          }
        }
        expect(neutral.data.attribution).toMatchObject({
          primarySignalId: 's-official',
          reason: 'official_domain',
          primaryInferred: false,
          echoCount: 1,
          matchedDomain: 'openai.com',
        })
        expect(neutral.data.bridging).toMatchObject({
          multiplier: 1,
          status: 'neutral_undeclared',
          isEchoChamber: false,
        })
        expect(neutral.data.blindspots).toEqual([])

        const brigadeRes = await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          signals: [
            { signalId: 'b1', camp: 'left', approved: true },
            { signalId: 'b2', camp: 'left', approved: true },
            { signalId: 'b3', camp: 'left', approved: true },
            { signalId: 'b4', camp: 'left', approved: true },
          ],
          bridgingPolicy: { declaredCamps: ['left', 'right'], bridgingPairs: [['left', 'right']] },
        }))
        const brigade = await brigadeRes.json() as {
          data: { bridging: { multiplier: number; status: string; isEchoChamber: boolean; totalSamples: number } }
        }
        expect(brigade.data.bridging).toMatchObject({
          multiplier: 1,
          status: 'insufficient_samples',
          isEchoChamber: false,
          totalSamples: 4,
        })

        const pairSignals = [
          ...Array.from({ length: 3 }, (_, i) => ({ signalId: `p${i}`, camp: 'primary_vc', approved: true })),
          ...Array.from({ length: 3 }, (_, i) => ({ signalId: `w${i}`, camp: 'wallstreet_credit', approved: true })),
        ]
        const pairRes = await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          signals: pairSignals,
          bridgingPolicy: {
            declaredCamps: ['primary_vc', 'wallstreet_credit'],
            bridgingPairs: [['primary_vc', 'wallstreet_credit']],
          },
        }))
        const pair = await pairRes.json() as {
          data: { bridging: { multiplier: number; status: string; bridgingPair: [string, string] } }
        }
        expect(pair.data.bridging).toMatchObject({
          multiplier: 1.35,
          status: 'bridging_pair_consensus',
          bridgingPair: ['primary_vc', 'wallstreet_credit'],
        })

        const blindRes = await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          events: [
            { eventId: 'evt-1', title: 'GPU price shock', signals: [{ camp: 'left' }, { camp: 'left' }, { camp: 'left' }] },
          ],
          declaredCamps: ['left', 'right'],
          bridgingPairs: [['left', 'right']],
          dispatchWebhooks: true,
          sourceId: 'src:radar',
        }))
        expect(blindRes.status).toBe(200)
        const blind = await blindRes.json() as {
          data: {
            blindspots: Array<{
              eventId: string
              leadingCamp: string
              silentCamps: string[]
              bridgingPair: [string, string]
              suggestedCounterQuery: string
            }>
            webhookDeliveries: Array<{ status: string; subscriptionId: string }>
            webhookDispatches: Array<{ eventType: string; matched: number; delivered: number; failed: number }>
          }
        }
        expect(blind.data.blindspots).toHaveLength(1)
        expect(blind.data.blindspots[0]).toMatchObject({
          eventId: 'evt-1',
          leadingCamp: 'left',
          silentCamps: ['right'],
          bridgingPair: ['left', 'right'],
        })
        expect(blind.data.blindspots[0].suggestedCounterQuery).toContain('right')
        expect(blind.data.webhookDeliveries).toHaveLength(1)
        expect(blind.data.webhookDispatches).toEqual([
          { eventType: 'blindspot.detected', matched: 1, delivered: 1, failed: 0 },
        ])
        expect(calls).toHaveLength(1)
        const headers = calls[0].init.headers as Record<string, string>
        const rawBody = String(calls[0].init.body)
        expect(verifyWebhookSignature({
          rawBody,
          secret: sub.signingSecret,
          timestampSec: headers['X-Stream-Timestamp'],
          signature: headers['X-Stream-Signature'],
        })).toBe(true)
        const envelope = JSON.parse(rawBody) as {
          eventType: string
          items: Array<{ eventId: string }>
          meta: { sourceId: string; totalItems: number }
        }
        expect(envelope).toMatchObject({
          eventType: 'blindspot.detected',
          meta: { sourceId: 'src:radar', totalItems: 1 },
        })
        expect(envelope.items[0].eventId).toBe('evt-1')

        const sigSubRes = await local.app.request('/api/v1/subscriptions', jsonRequest({
          name: 'signals hook',
          webhookUrl: 'https://hooks.example.com/signals',
          filter: { eventTypes: ['signals.batch'] },
        }))
        const sigSub = (await sigSubRes.json() as { data: { signingSecret: string } }).data
        const batchRes = await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          signals: [{ signalId: 'x1', url: 'https://example.com/a', camp: 'left' }],
          dispatchWebhooks: true,
        }))
        const batch = await batchRes.json() as {
          data: {
            webhookDeliveries: Array<{ status: string }>
            webhookDispatches: Array<{ eventType: string; matched: number; delivered: number; failed: number }>
          }
        }
        expect(batch.data.webhookDispatches).toEqual([
          { eventType: 'signals.batch', matched: 1, delivered: 1, failed: 0 },
        ])
        expect(batch.data.webhookDeliveries).toHaveLength(1)
        expect(calls).toHaveLength(2)
        const batchEnvelope = JSON.parse(String(calls[1].init.body)) as {
          eventType: string
          items: Array<{ signalId: string }>
        }
        expect(batchEnvelope.eventType).toBe('signals.batch')
        expect(batchEnvelope.items[0].signalId).toBe('x1')
        const batchHeaders = calls[1].init.headers as Record<string, string>
        expect(verifyWebhookSignature({
          rawBody: String(calls[1].init.body),
          secret: sigSub.signingSecret,
          timestampSec: batchHeaders['X-Stream-Timestamp'],
          signature: batchHeaders['X-Stream-Signature'],
        })).toBe(true)

        expect((await local.app.request('/api/v1/intelligence/evaluate', jsonRequest('{bad-json'))).status).toBe(400)
        expect((await local.app.request('/api/v1/intelligence/evaluate', jsonRequest({
          signals: 'not-an-array',
        }))).status).toBe(400)
      } finally {
        local.db.close()
      }
    })
  })

  describe('M4-B POST /api/v1/sources/import apply persistence & imported sources CRUD', () => {
    it('stays dry-run by default and persists idempotently when apply: true', async () => {
      // Dry-run (default): nothing persisted in imported_sources
      const dryRes = await app.request('/api/v1/sources/import', jsonRequest({
        format: 'horizon',
        content: HORIZON_CONFIG,
      }))
      expect(dryRes.status).toBe(200)
      const dryBody = await dryRes.json() as { ok: boolean; data: { applied?: boolean; sources: unknown[] } }
      expect(dryBody.ok).toBe(true)
      expect(dryBody.data.applied).toBeUndefined()
      expect(knowledge.importedSources.list()).toHaveLength(0)

      // Apply first time → inserts all parsed sources
      const apply1 = await app.request('/api/v1/sources/import', jsonRequest({
        format: 'horizon',
        content: HORIZON_CONFIG,
        apply: true,
      }))
      expect(apply1.status).toBe(200)
      const apply1Body = await apply1.json() as {
        ok: boolean
        data: { applied: boolean; persistedCount: number; updatedCount: number; sources: Array<{ sourceId: string }> }
      }
      expect(apply1Body.ok).toBe(true)
      expect(apply1Body.data.applied).toBe(true)
      expect(apply1Body.data.persistedCount).toBe(apply1Body.data.sources.length)
      expect(apply1Body.data.updatedCount).toBe(0)

      // Apply second time → idempotent update, zero new inserts
      const apply2 = await app.request('/api/v1/sources/import', jsonRequest({
        format: 'horizon',
        content: HORIZON_CONFIG,
        apply: true,
      }))
      expect(apply2.status).toBe(200)
      const apply2Body = await apply2.json() as {
        ok: boolean
        data: { applied: boolean; persistedCount: number; updatedCount: number; sources: Array<{ sourceId: string }> }
      }
      expect(apply2Body.data.applied).toBe(true)
      expect(apply2Body.data.persistedCount).toBe(0)
      expect(apply2Body.data.updatedCount).toBe(apply1Body.data.sources.length)

      // Also apply an OPML source to test filtering across formats
      const opmlApply = await app.request('/api/v1/sources/import', jsonRequest({
        format: 'opml',
        content: OPML,
        apply: true,
      }))
      expect(opmlApply.status).toBe(200)

      // GET /api/v1/sources/imported with filters
      const allRes = await app.request('/api/v1/sources/imported')
      expect(allRes.status).toBe(200)
      const allBody = await allRes.json() as { ok: boolean; data: Array<{ sourceId: string; format: string; kind: string; enabled: boolean }> }
      expect(allBody.data).toHaveLength(apply1Body.data.sources.length + 1)

      const opmlOnly = await app.request('/api/v1/sources/imported?format=opml&kind=rss&enabled=true')
      expect(opmlOnly.status).toBe(200)
      const opmlOnlyBody = await opmlOnly.json() as { data: Array<{ sourceId: string; format: string }> }
      expect(opmlOnlyBody.data).toHaveLength(1)
      expect(opmlOnlyBody.data[0].format).toBe('opml')

      const targetId = opmlOnlyBody.data[0].sourceId
      const delRes = await app.request(`/api/v1/sources/imported/${encodeURIComponent(targetId)}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      expect(await delRes.json()).toEqual({ ok: true, data: { sourceId: targetId, deleted: true } })

      // Second delete returns 404
      const delAgain = await app.request(`/api/v1/sources/imported/${encodeURIComponent(targetId)}`, { method: 'DELETE' })
      expect(delAgain.status).toBe(404)

      // Invalid filter values return 400
      expect((await app.request('/api/v1/sources/imported?format=invalid')).status).toBe(400)
      expect((await app.request('/api/v1/sources/imported?kind=invalid')).status).toBe(400)
      expect((await app.request('/api/v1/sources/imported?enabled=maybe')).status).toBe(400)
    })
  })

  describe('M4-B outbound feeds mounted in mountMiddlewareRoutes', () => {
    it('serves JSON Feed 1.1 and RSS 2.0 XML for registered schemas', async () => {
      await app.request('/api/v1/schemas', jsonRequest({
        schemaId: 'vulbox',
        name: 'Vulbox Programs',
        primaryKey: 'project_id',
        updatePolicy: 'upsert',
        jsonSchema: VULBOX_SCHEMA,
      }))
      await app.request('/api/v1/schemas/vulbox/records', jsonRequest({
        records: [{ project_id: 'v1', name: 'ACME <Core>', min_bounty: 1000, status: 'open' }],
      }))

      const jsonFeedRes = await app.request('/api/v1/feeds/vulbox.json')
      expect(jsonFeedRes.status).toBe(200)
      expect(jsonFeedRes.headers.get('content-type')).toBe('application/feed+json; charset=utf-8')
      const jsonFeed = await jsonFeedRes.json() as { version: string; items: Array<{ title: string }> }
      expect(jsonFeed.version).toBe('https://jsonfeed.org/version/1.1')
      expect(jsonFeed.items[0].title).toBe('ACME <Core>')

      const rssFeedRes = await app.request('/api/v1/feeds/vulbox.rss')
      expect(rssFeedRes.status).toBe(200)
      expect(rssFeedRes.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8')
      const rssXml = await rssFeedRes.text()
      expect(rssXml).toContain('<title>ACME &lt;Core&gt;</title>')

      expect((await app.request('/api/v1/feeds/missing.json')).status).toBe(404)
      expect((await app.request('/api/v1/feeds/missing.rss')).status).toBe(404)
    })
  })

  describe('GET /api/v1/sources/health urlPlugins telemetry', () => {
    it('surfaces healthy, open, and parked URL-reader plugins alongside source health without breaking existing fields', async () => {
      knowledge.urlPluginHealth.ensureRegistered({
        pluginId: 'alpha-tier0',
        tier: 0,
        canaryUrl: 'https://alpha.example/status/1',
      })
      knowledge.urlPluginHealth.recordSuccess('alpha-tier0', { tier: 0 })

      knowledge.urlPluginHealth.ensureRegistered({
        pluginId: 'beta-tier0',
        tier: 0,
        canaryUrl: 'https://beta.example/status/2',
      })
      knowledge.urlPluginHealth.recordFailure('beta-tier0', 'HTTP 503')
      knowledge.urlPluginHealth.recordFailure('beta-tier0', 'HTTP 503')
      knowledge.urlPluginHealth.recordFailure('beta-tier0', 'HTTP 503')

      const res = await app.request('/api/v1/sources/health')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        ok: boolean
        data: {
          sources: unknown[]
          metabolism: unknown
          sandbox: unknown[]
          urlPlugins: Array<{
            pluginId: string
            tier: number
            state: string
            consecutiveFailures: number
            totalSuccesses: number
            totalFailures: number
            cooldownUntil: string | null
            canaryUrl: string | null
          }>
        }
      }

      expect(body.ok).toBe(true)
      expect(Array.isArray(body.data.sources)).toBe(true)
      expect(Array.isArray(body.data.sandbox)).toBe(true)
      expect(body.data.urlPlugins).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pluginId: 'alpha-tier0',
            tier: 0,
            state: 'healthy',
            totalSuccesses: 1,
            canaryUrl: 'https://alpha.example/status/1',
          }),
          expect.objectContaining({
            pluginId: 'beta-tier0',
            tier: 0,
            state: 'open',
            consecutiveFailures: 3,
            totalFailures: 3,
          }),
        ]),
      )
      const beta = body.data.urlPlugins.find((p) => p.pluginId === 'beta-tier0')!
      expect(beta.cooldownUntil).toBeTruthy()
    })
  })
})
