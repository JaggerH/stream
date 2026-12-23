import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ImportedSourceSpec } from '../middleware/raw-signal.ts'
import { ImportedSourcesStore } from './imported-sources-store.ts'

describe('ImportedSourcesStore', () => {
  let db: Database.Database
  let store: ImportedSourcesStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new ImportedSourcesStore(db)
  })

  afterEach(() => {
    db.close()
  })

  it('persists sources idempotently and distinguishes inserts vs updates', () => {
    const batch1: ImportedSourceSpec[] = [
      {
        sourceId: 'opml:alpha',
        name: 'Alpha News',
        adapter: 'rss',
        url: 'https://alpha.example/feed.xml',
        kind: 'rss',
        credibilityTier: 2,
        campTag: 'center',
        tags: ['news', 'tech'],
        pollIntervalMinutes: 30,
        meta: { folder: 'News' },
      },
      {
        sourceId: 'opml:beta',
        name: 'Beta Blog',
        adapter: 'rss',
        url: 'https://beta.example/rss',
        kind: 'rss',
      },
    ]

    const first = store.upsertBatch('opml', batch1, '2026-01-01T00:00:00.000Z')
    expect(first.persistedCount).toBe(2)
    expect(first.updatedCount).toBe(0)
    expect(store.list()).toHaveLength(2)

    // Disable one source before re-applying to verify enabled flag and importedAt are preserved.
    store.setEnabled('opml:beta', false, '2026-01-01T01:00:00.000Z')

    const batch2: ImportedSourceSpec[] = [
      { ...batch1[0], name: 'Alpha News Updated', tags: ['news', 'ai'] },
      batch1[1],
      {
        sourceId: 'opml:gamma',
        name: 'Gamma Feed',
        adapter: 'rss',
        url: 'https://gamma.example/feed.xml',
        kind: 'rss',
      },
    ]

    const second = store.upsertBatch('opml', batch2, '2026-01-02T00:00:00.000Z')
    expect(second.persistedCount).toBe(1)
    expect(second.updatedCount).toBe(2)
    expect(store.list()).toHaveLength(3)

    const alpha = store.get('opml:alpha')
    expect(alpha).toMatchObject({
      sourceId: 'opml:alpha',
      format: 'opml',
      name: 'Alpha News Updated',
      tags: ['news', 'ai'],
      credibilityTier: 2,
      campTag: 'center',
      pollIntervalMinutes: 30,
      meta: { folder: 'News' },
      enabled: true,
      importedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })

    const beta = store.get('opml:beta')
    expect(beta?.enabled).toBe(false)
    expect(beta?.importedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(beta?.updatedAt).toBe('2026-01-02T00:00:00.000Z')
  })

  it('filters by format, kind, enabled and deletes by sourceId', () => {
    store.upsertBatch('horizon', [
      {
        sourceId: 'horizon:rss:1',
        name: 'RSS One',
        adapter: 'horizon',
        url: 'https://one.example/feed.xml',
        kind: 'rss',
      },
      {
        sourceId: 'horizon:reddit:1',
        name: 'LocalLLaMA',
        adapter: 'horizon',
        url: 'https://www.reddit.com/r/LocalLLaMA/.rss',
        kind: 'reddit',
      },
    ])
    store.upsertBatch('substack', [
      {
        sourceId: 'substack:interconnects',
        name: 'Interconnects',
        adapter: 'rss',
        url: 'https://interconnects.substack.com/feed',
        kind: 'rss',
      },
    ])
    store.setEnabled('horizon:reddit:1', false)

    expect(store.list({ format: 'horizon' })).toHaveLength(2)
    expect(store.list({ kind: 'rss' })).toHaveLength(2)
    expect(store.list({ format: 'horizon', kind: 'rss' })).toHaveLength(1)
    expect(store.list({ enabled: false }).map((s) => s.sourceId)).toEqual(['horizon:reddit:1'])
    expect(store.list({ enabled: true })).toHaveLength(2)

    expect(store.delete('substack:interconnects')).toBe(true)
    expect(store.delete('substack:interconnects')).toBe(false)
    expect(store.get('substack:interconnects')).toBeNull()
  })
})
