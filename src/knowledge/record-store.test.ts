import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CustomSchemaStore,
  KnowledgeMiddlewareStore,
  SchemaValidationError,
  canonicalJson,
  hashData,
  validateJsonSchema,
  type JsonSchema,
} from './index.ts'

const VULBOX_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['project_id', 'name', 'min_bounty', 'status'],
  properties: {
    project_id: { type: 'string', minLength: 1 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    min_bounty: { type: 'number', minimum: 0 },
    status: { type: 'string', enum: ['open', 'paused', 'closed'] },
    scope: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
    details: {
      type: 'object',
      additionalProperties: false,
      properties: { note: { type: 'string' } },
    },
  },
  additionalProperties: false,
}

const PRODUCT_SNAPSHOT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['sku', 'price', 'captured_at'],
  properties: {
    sku: { type: 'string', minLength: 1 },
    price: { type: 'number', minimum: 0 },
    captured_at: { type: 'string' },
    in_stock: { type: 'boolean' },
  },
  additionalProperties: false,
}

const PRICE_TICK_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['tick_id', 'sku', 'price'],
  properties: {
    tick_id: { type: 'string' },
    sku: { type: 'string' },
    price: { type: 'number' },
  },
  additionalProperties: false,
}

function registerDefaults(store: CustomSchemaStore): void {
  store.registerSchema({
    schemaId: 'vulbox_project',
    name: 'Vulbox Project',
    description: 'Bug bounty program snapshots',
    primaryKey: 'project_id',
    dedupKey: 'project_id',
    updatePolicy: 'upsert',
    jsonSchema: VULBOX_SCHEMA,
  })
  store.registerSchema({
    schemaId: 'product_snapshot',
    name: 'Product Snapshot',
    description: 'Competitor SKU price snapshots',
    primaryKey: 'sku',
    updatePolicy: 'versioned',
    jsonSchema: PRODUCT_SNAPSHOT_SCHEMA,
  })
  store.registerSchema({
    schemaId: 'price_tick',
    name: 'Price Tick',
    description: 'Append-only price ticks',
    primaryKey: 'tick_id',
    dedupKey: 'sku',
    updatePolicy: 'append',
    jsonSchema: PRICE_TICK_SCHEMA,
  })
}

/** Repeat an object's keys in reverse order to prove canonical hashing ignores key order. */
function reorderKeys<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(obj).reverse()) out[key] = obj[key]
  return out as T
}

describe('schema-validator', () => {
  it('returns structured field-level errors for type, required, enum, range and additionalProps', () => {
    const result = validateJsonSchema(VULBOX_SCHEMA, {
      project_id: '',
      name: 123,
      min_bounty: -5,
      status: 'unknown',
      extra: true,
      details: { note: 'ok', rogue: 1 },
    })
    expect(result.valid).toBe(false)
    const byPath = new Map(result.errors.map((e) => [e.path, e]))
    expect(byPath.get('project_id')?.keyword).toBe('minLength')
    expect(byPath.get('name')?.keyword).toBe('type')
    expect(byPath.get('min_bounty')?.keyword).toBe('minimum')
    expect(byPath.get('status')?.keyword).toBe('enum')
    expect(byPath.get('extra')?.keyword).toBe('additionalProperties')
    expect(byPath.get('details.rogue')?.keyword).toBe('additionalProperties')
    expect(byPath.get('details.note')).toBeUndefined()
    for (const err of result.errors) expect(err.field).toBe(err.path)
  })

  it('reports missing required fields', () => {
    const result = validateJsonSchema(VULBOX_SCHEMA, { project_id: 'p1' })
    expect(result.valid).toBe(false)
    const paths = result.errors.map((e) => e.path).sort()
    expect(paths).toEqual(['min_bounty', 'name', 'status'])
    for (const err of result.errors) expect(err.keyword).toBe('required')
  })

  it('canonicalJson sorts nested object keys and hashData is stable', () => {
    const a = { b: 1, a: { z: [2, 1], y: 'x' } }
    const b = { a: { y: 'x', z: [2, 1] }, b: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(hashData(a)).toBe(hashData(b))
    expect(hashData(a)).not.toBe(hashData({ ...a, b: 2 }))
  })
})

describe('CustomSchemaStore', () => {
  let db: Database.Database
  let store: CustomSchemaStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new CustomSchemaStore(db)
    registerDefaults(store)
  })

  afterEach(() => {
    db.close()
  })

  it('registers, lists, fetches and idempotently updates schemas', () => {
    const vulbox = store.getSchema('vulbox_project')
    expect(vulbox).not.toBeNull()
    expect(vulbox?.version).toBe(1)
    expect(vulbox?.updatePolicy).toBe('upsert')
    expect(vulbox?.primaryKey).toBe('project_id')
    expect(vulbox?.dedupKey).toBe('project_id')
    expect(store.listSchemas().map((s) => s.schemaId)).toEqual([
      'price_tick',
      'product_snapshot',
      'vulbox_project',
    ])

    // Identical re-registration is a no-op and keeps the version.
    const same = store.registerSchema({
      schemaId: 'vulbox_project',
      name: 'Vulbox Project',
      description: 'Bug bounty program snapshots',
      primaryKey: 'project_id',
      dedupKey: 'project_id',
      updatePolicy: 'upsert',
      jsonSchema: VULBOX_SCHEMA,
    })
    expect(same.version).toBe(1)
    expect(same.updatedAt).toBe(vulbox?.updatedAt)

    // A real definition change bumps the version.
    const bumped = store.registerSchema({
      schemaId: 'vulbox_project',
      name: 'Vulbox Project',
      description: 'Bug bounty program snapshots v2',
      primaryKey: 'project_id',
      dedupKey: 'project_id',
      updatePolicy: 'upsert',
      jsonSchema: VULBOX_SCHEMA,
    })
    expect(bumped.version).toBe(2)
    expect(bumped.description).toBe('Bug bounty program snapshots v2')
    expect(bumped.createdAt).toBe(vulbox?.createdAt)
    expect(store.getSchema('missing')).toBeNull()
  })

  it('rejects invalid schema definitions', () => {
    expect(() =>
      store.registerSchema({
        schemaId: 'broken',
        name: 'Broken',
        primaryKey: 'id',
        updatePolicy: 'upsert',
        jsonSchema: { type: 'not-a-type' } as unknown as JsonSchema,
      }),
    ).toThrow(SchemaValidationError)
    expect(() =>
      store.registerSchema({
        schemaId: 'broken',
        name: 'Broken',
        primaryKey: 'id',
        updatePolicy: 'upsert',
        jsonSchema: { type: 'object', required: 'id' } as unknown as JsonSchema,
      }),
    ).toThrow(SchemaValidationError)
    expect(() =>
      store.registerSchema({
        schemaId: 'broken',
        name: 'Broken',
        primaryKey: '',
        updatePolicy: 'upsert',
        jsonSchema: VULBOX_SCHEMA,
      }),
    ).toThrow(SchemaValidationError)
    expect(store.getSchema('broken')).toBeNull()
  })

  it('rejects invalid records cleanly with field errors and writes nothing', () => {
    const good = {
      project_id: 'p-good',
      name: 'Good Program',
      min_bounty: 100,
      status: 'open',
    }
    const bad = {
      project_id: 'p-bad',
      name: 'Bad Program',
      min_bounty: -1,
      status: 'bogus',
    }
    let caught: SchemaValidationError | null = null
    try {
      store.writeRecords('vulbox_project', [good, bad])
    } catch (err) {
      caught = err as SchemaValidationError
    }
    expect(caught).toBeInstanceOf(SchemaValidationError)
    expect(caught?.errors.map((e) => e.path).sort()).toEqual(['min_bounty', 'status'])
    expect(caught?.message).toContain('min_bounty')
    expect(caught?.message).toContain('status')
    expect(store.queryRecords('vulbox_project')).toHaveLength(0)

    expect(() =>
      store.writeRecords('vulbox_project', [{ name: 'No primary key', min_bounty: 1, status: 'open' }]),
    ).toThrow(SchemaValidationError)

    expect(() => store.writeRecords('unknown_schema', [good])).toThrow(/Unknown schema/)
  })

  it('upsert updates in place only when canonical content changes', () => {
    const recordA = {
      project_id: 'p-1',
      name: 'Acme Bounty',
      min_bounty: 500,
      status: 'open',
      scope: ['web', 'api'],
      tags: ['acme'],
      details: { note: 'triage' },
    }
    const recordB = {
      project_id: 'p-2',
      name: 'Beta Bounty',
      min_bounty: 100,
      status: 'closed',
    }
    const first = store.writeRecords('vulbox_project', [recordA, recordB], {
      sourceId: 'vulbox',
      signalId: 'sig-1',
      observedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(first).toMatchObject({ inserted: 2, updated: 0, unchanged: 0, skipped: 0 })
    const before = store.queryRecords('vulbox_project')
    expect(before).toHaveLength(2)
    const rowA = before.find((r) => r.recordKey === 'p-1')
    expect(rowA?.sourceId).toBe('vulbox')
    expect(rowA?.signalId).toBe('sig-1')
    expect(rowA?.observedAt).toBe('2026-01-01T00:00:00.000Z')

    // Reordered keys + reordered nested keys => identical canonical hash => no-op.
    const reorderedA = reorderKeys({
      ...recordA,
      details: reorderKeys(recordA.details),
    })
    const noop = store.writeRecords('vulbox_project', [reorderedA, reorderKeys(recordB)])
    expect(noop).toMatchObject({ inserted: 0, updated: 0, unchanged: 2, skipped: 0 })
    const afterNoop = store.queryRecords('vulbox_project')
    expect(afterNoop.find((r) => r.recordKey === 'p-1')?.updatedAt).toBe(rowA?.updatedAt)

    // Actual change => in-place update, same row_id, bumped updated_at.
    const updatedA = { ...recordA, min_bounty: 800 }
    const update = store.writeRecords('vulbox_project', [updatedA])
    expect(update).toMatchObject({ inserted: 0, updated: 1, unchanged: 0 })
    const afterUpdate = store.queryRecords('vulbox_project')
    expect(afterUpdate).toHaveLength(2)
    const rowA2 = afterUpdate.find((r) => r.recordKey === 'p-1')
    expect(rowA2?.rowId).toBe(rowA?.rowId)
    expect(rowA2?.data.min_bounty).toBe(800)
    expect(rowA2?.updatedAt).not.toBe(rowA?.updatedAt)
    expect(rowA2?.version).toBe(1)
  })

  it('append always inserts unless dedup_key + data_hash is an exact duplicate', () => {
    const tick = { tick_id: 't-1', sku: 'SKU-A', price: 10 }
    expect(store.writeRecords('price_tick', [tick]).inserted).toBe(1)

    // Same dedup key + same canonical data => skipped (even with keys reversed).
    const dup = store.writeRecords('price_tick', [reorderKeys(tick), reorderKeys(tick)])
    expect(dup).toMatchObject({ inserted: 0, updated: 0, unchanged: 0, skipped: 2 })

    // Same dedup key, new data => appended new row.
    const changed = store.writeRecords('price_tick', [{ tick_id: 't-2', sku: 'SKU-A', price: 11 }])
    expect(changed.inserted).toBe(1)
    expect(store.queryRecords('price_tick')).toHaveLength(2)

    // Same data but different dedup key => appended (dedup key differs).
    const otherSku = store.writeRecords('price_tick', [{ tick_id: 't-3', sku: 'SKU-B', price: 11 }])
    expect(otherSku.inserted).toBe(1)
    expect(store.queryRecords('price_tick')).toHaveLength(3)
  })

  it('versioned preserves full history and only creates a new version on change', () => {
    const snapshot = { sku: 'SKU-1', price: 99.5, captured_at: '2026-01-01T00:00:00.000Z', in_stock: true }
    const v1 = store.writeRecords('product_snapshot', [snapshot])
    expect(v1).toMatchObject({ inserted: 1, updated: 0, versioned: 0 })

    const same = store.writeRecords('product_snapshot', [reorderKeys(snapshot)])
    expect(same).toMatchObject({ inserted: 0, updated: 0, unchanged: 1, versioned: 0 })

    const changed = store.writeRecords('product_snapshot', [
      { ...snapshot, price: 89.5, captured_at: '2026-01-02T00:00:00.000Z' },
    ])
    expect(changed).toMatchObject({ inserted: 0, updated: 1, unchanged: 0, versioned: 1 })

    const again = store.writeRecords('product_snapshot', [
      { ...snapshot, price: 79.5, captured_at: '2026-01-03T00:00:00.000Z' },
    ])
    expect(again).toMatchObject({ updated: 1, versioned: 1 })

    const latest = store.queryRecords('product_snapshot')
    expect(latest).toHaveLength(1)
    expect(latest[0]).toMatchObject({
      recordKey: 'SKU-1',
      version: 3,
      isLatest: true,
    })
    expect(latest[0].data.price).toBe(79.5)

    const history = store.queryRecords('product_snapshot', { includeHistory: true })
    expect(history).toHaveLength(3)
    const byVersion = [...history].sort((a, b) => a.version - b.version)
    expect(byVersion.map((r) => r.version)).toEqual([1, 2, 3])
    expect(byVersion.map((r) => r.isLatest)).toEqual([false, false, true])
    expect(byVersion.map((r) => r.data.price)).toEqual([99.5, 89.5, 79.5])

    // Unchanged re-write leaves history untouched.
    store.writeRecords('product_snapshot', [
      { ...snapshot, price: 79.5, captured_at: '2026-01-03T00:00:00.000Z' },
    ])
    expect(store.queryRecords('product_snapshot', { includeHistory: true })).toHaveLength(3)
  })

  it('queries with equality, range, contains, in, sorting and pagination', () => {
    store.writeRecords('vulbox_project', [
      {
        project_id: 'p-1',
        name: 'Acme Web Bounty',
        min_bounty: 100,
        status: 'open',
        tags: ['web', 'xss'],
      },
      {
        project_id: 'p-2',
        name: 'Beta Cloud Bounty',
        min_bounty: 500,
        status: 'open',
        tags: ['cloud'],
      },
      {
        project_id: 'p-3',
        name: 'Acme Mobile Bounty',
        min_bounty: 1000,
        status: 'closed',
        tags: ['mobile'],
      },
      {
        project_id: 'p-4',
        name: 'Gamma AI Bounty',
        min_bounty: 250,
        status: 'paused',
        tags: ['ai', 'ml'],
      },
    ])

    const open = store.queryRecords('vulbox_project', { where: { status: 'open' } })
    expect(open.map((r) => r.recordKey).sort()).toEqual(['p-1', 'p-2'])

    const range = store.queryRecords('vulbox_project', {
      where: { min_bounty: { gte: 250, lte: 1000 } },
      sortBy: 'min_bounty',
      sortDir: 'desc',
    })
    expect(range.map((r) => r.recordKey)).toEqual(['p-3', 'p-2', 'p-4'])

    const contains = store.queryRecords('vulbox_project', {
      where: { name: { contains: 'Bounty' }, status: { in: ['open', 'closed'] } },
      sortBy: 'min_bounty',
      sortDir: 'asc',
    })
    expect(contains.map((r) => r.recordKey)).toEqual(['p-1', 'p-2', 'p-3'])

    const tagContains = store.queryRecords('vulbox_project', {
      where: { tags: { contains: 'ai' } },
    })
    expect(tagContains.map((r) => r.recordKey)).toEqual(['p-4'])

    const paged = store.queryRecords('vulbox_project', {
      sortBy: 'min_bounty',
      sortDir: 'asc',
      limit: 2,
      offset: 1,
    })
    expect(paged.map((r) => r.recordKey)).toEqual(['p-4', 'p-2'])
  })

  it('supports since incremental diffs with strict updated_at > since', () => {
    store.writeRecords('vulbox_project', [
      { project_id: 'p-1', name: 'One', min_bounty: 100, status: 'open' },
      { project_id: 'p-2', name: 'Two', min_bounty: 200, status: 'open' },
    ])
    const firstRows = store.queryRecords('vulbox_project')
    const marker = firstRows.reduce(
      (latest, row) => (row.updatedAt > latest ? row.updatedAt : latest),
      '',
    )

    // Unchanged p-1 must not appear; changed p-2 and new p-3 must appear.
    store.writeRecords('vulbox_project', [
      { project_id: 'p-1', name: 'One', min_bounty: 100, status: 'open' },
      { project_id: 'p-2', name: 'Two', min_bounty: 250, status: 'open' },
      { project_id: 'p-3', name: 'Three', min_bounty: 300, status: 'open' },
    ])
    const diff = store.queryRecords('vulbox_project', { since: marker })
    expect(diff.map((r) => r.recordKey).sort()).toEqual(['p-2', 'p-3'])
    expect(diff.every((r) => r.updatedAt > marker)).toBe(true)

    // A later since returns nothing new.
    const latestMarker = diff.reduce((latest, row) => (row.updatedAt > latest ? row.updatedAt : latest), '')
    expect(store.queryRecords('vulbox_project', { since: latestMarker })).toHaveLength(0)
  })

  it('treats field names and schema ids as data (SQL-injection safe)', () => {
    store.writeRecords('vulbox_project', [
      { project_id: 'p-1', name: 'Safe', min_bounty: 100, status: 'open' },
    ])
    const evilField = 'status; DROP TABLE knowledge_records; --'
    expect(
      store.queryRecords('vulbox_project', {
        where: { [evilField]: 'open' },
      }),
    ).toEqual([])
    const sorted = store.queryRecords('vulbox_project', {
      sortBy: evilField,
      sortDir: 'desc',
    })
    expect(sorted).toHaveLength(1)
    expect(() =>
      store.queryRecords("vulbox_project'; DROP TABLE knowledge_records; --"),
    ).toThrow(/Unknown schema/)
    // Table still intact and queryable.
    expect(store.queryRecords('vulbox_project')).toHaveLength(1)
  })
})

describe('KnowledgeMiddlewareStore', () => {
  let db: Database.Database
  let store: KnowledgeMiddlewareStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new KnowledgeMiddlewareStore(db)
    registerDefaults(store.schemas)
  })

  afterEach(() => {
    db.close()
  })

  it('routes targetSchema writes to Mode B and defaults to Mode A graph', () => {
    const routed = store.ingestToSchemaOrGraph({
      targetSchema: 'vulbox_project',
      records: [{ project_id: 'p-1', name: 'Acme', min_bounty: 100, status: 'open' }],
      sourceId: 'vulbox',
      signalId: 'sig-1',
    })
    expect(routed.mode).toBe('schema')
    expect(routed.inserted).toBe(1)
    expect(routed.schemaId).toBe('vulbox_project')

    const graph = store.ingestToSchemaOrGraph({
      entityId: 'org:acme',
      entityName: 'Acme',
      claimText: 'Launched a new product',
      tier: 'tactical',
    })
    expect(graph.mode).toBe('graphiti')
    expect(graph.belief?.entityName).toBe('Acme')
    expect(store.beliefs.get(graph.belief!.id)?.claimText).toBe('Launched a new product')

    const positional = store.ingestToSchemaOrGraph('product_snapshot', {
      sku: 'SKU-9',
      price: 42,
      captured_at: '2026-01-01T00:00:00.000Z',
    })
    expect(positional.mode).toBe('schema')
    expect(positional.inserted).toBe(1)
  })

  it('preserves earliest firstSeenAt on upsert so re-upserts never move firstSeenAt forward', () => {
    store.schemas.registerSchema({
      schemaId: 'lead_time_events',
      name: 'Lead Time Events',
      primaryKey: 'id',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })

    const t1 = '2026-03-01T08:00:00.000Z'
    const t2 = '2026-05-10T12:00:00.000Z'
    const t0 = '2026-02-20T06:00:00.000Z'

    const first = store.schemas.writeRecords(
      'lead_time_events',
      [{ id: 'ev-1', title: 'Initial Filing', firstSeenAt: t1 }],
      { observedAt: t1 },
    )
    expect(first.inserted).toBe(1)

    // Re-upserting with a later firstSeenAt MUST keep t1 and count as unchanged
    const replaySame = store.schemas.writeRecords(
      'lead_time_events',
      [{ id: 'ev-1', title: 'Initial Filing', firstSeenAt: t2 }],
      { observedAt: t2 },
    )
    expect(replaySame.unchanged).toBe(1)
    expect(replaySame.updated).toBe(0)
    expect(store.schemas.queryRecords('lead_time_events')[0]!.data.firstSeenAt).toBe(t1)

    // Updating another field with a later firstSeenAt MUST still preserve t1
    const updatedField = store.schemas.writeRecords(
      'lead_time_events',
      [{ id: 'ev-1', title: 'Initial Filing (Enriched)', firstSeenAt: t2 }],
      { observedAt: t2 },
    )
    expect(updatedField.updated).toBe(1)
    expect(store.schemas.queryRecords('lead_time_events')[0]!.data.firstSeenAt).toBe(t1)

    // Supplying an even earlier firstSeenAt IS allowed to backdate to the true earliest sighting
    const earlier = store.schemas.writeRecords(
      'lead_time_events',
      [{ id: 'ev-1', title: 'Initial Filing (Enriched)', firstSeenAt: t0 }],
      { observedAt: t2 },
    )
    expect(earlier.updated).toBe(1)
    expect(store.schemas.queryRecords('lead_time_events')[0]!.data.firstSeenAt).toBe(t0)
  })
})
