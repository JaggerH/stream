import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KnowledgeMiddlewareStore, type JsonSchema } from '../knowledge/index.ts'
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

function makeApp() {
  const db = new Database(':memory:')
  const knowledge = new KnowledgeMiddlewareStore(db)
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
})
