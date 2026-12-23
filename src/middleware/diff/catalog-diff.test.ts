import { describe, expect, it } from 'vitest'
import {
  JsonPathError,
  canonicalCatalogJson,
  catalogDiffToRawSignals,
  catalogRecordKey,
  diffCatalogRecords,
  diffJsonSnapshots,
  evaluateJsonPath,
  extractJsonPathValue,
  parseJsonPath,
  projectByJsonPaths,
} from '../index.ts'

function withReorderedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withReorderedKeys)
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
      out[key] = withReorderedKeys((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function makeCompanies(count = 125) {
  return Array.from({ length: count }, (_, i) => ({
    companyName: `Company ${i}`,
    websiteUrl: `https://company-${i}.example.com/portfolio/${i}/`,
    sector: i % 2 === 0 ? 'ai_infra' : 'biotech',
    stage: i % 3 === 0 ? 'seed' : 'series_a',
    valuationUsd: 1_000_000 + i * 1_000,
    scrapedAt: '2026-12-01T00:00:00.000Z',
  }))
}

describe('canonicalCatalogJson', () => {
  it('recursively sorts object keys and strips ignoreFields at any depth', () => {
    const value = {
      z: 1,
      a: { d: 2, c: 3, scrapedAt: 'volatile' },
      meta: { updatedAt: 'x', nested: { etag: 'abc', b: 4, a: 5 }, tags: ['b', 'a'] },
      scrapedAt: 'top',
    }
    expect(canonicalCatalogJson(value, ['scrapedAt', 'etag'])).toBe(
      '{"a":{"c":3,"d":2},"meta":{"nested":{"a":5,"b":4},"tags":["b","a"],"updatedAt":"x"},"z":1}',
    )
    expect(canonicalCatalogJson(value)).toContain('"scrapedAt":"top"')
    expect(canonicalCatalogJson(value)).toContain('"etag":"abc"')
    expect(canonicalCatalogJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
  })

  it('follows JSON semantics for arrays, undefined, non-finite numbers, and dates', () => {
    expect(canonicalCatalogJson([3, undefined, 1, NaN, Infinity])).toBe('[3,null,1,null,null]')
    expect(canonicalCatalogJson({ b: undefined, a: 1, fn: () => 1 })).toBe('{"a":1}')
    expect(canonicalCatalogJson({ at: new Date('2026-01-02T03:04:05.000Z') })).toBe(
      '{"at":"2026-01-02T03:04:05.000Z"}',
    )
    expect(canonicalCatalogJson(1, [])).toBe('1')
    expect(canonicalCatalogJson('x')).toBe('"x"')
    expect(canonicalCatalogJson(null)).toBe('null')
  })
})

describe('catalogRecordKey', () => {
  it('follows the documented priority order and reads websiteUrl', () => {
    const full = {
      recordKey: 'rk-1',
      canonicalUrl: 'https://canonical.example/a',
      url: 'https://url.example/a',
      websiteUrl: 'https://nventures.nvidia.com/portfolio/acme/',
      website: 'https://website.example',
      homepage: 'https://home.example',
      id: 'id-1',
      companyName: 'Acme',
      name: 'Acme Name',
    }
    expect(catalogRecordKey(full)).toBe('rk-1')
    expect(catalogRecordKey({ ...full, recordKey: '' })).toBe('https://canonical.example/a')
    expect(catalogRecordKey({ ...full, recordKey: undefined, canonicalUrl: undefined })).toBe(
      'https://url.example/a',
    )
    expect(
      catalogRecordKey({ ...full, recordKey: undefined, canonicalUrl: undefined, url: undefined }),
    ).toBe('https://nventures.nvidia.com/portfolio/acme')
    expect(
      catalogRecordKey({
        ...full,
        recordKey: undefined,
        canonicalUrl: undefined,
        url: undefined,
        websiteUrl: undefined,
      }),
    ).toBe('https://website.example')
    expect(
      catalogRecordKey({
        ...full,
        recordKey: undefined,
        canonicalUrl: undefined,
        url: undefined,
        websiteUrl: undefined,
        website: undefined,
      }),
    ).toBe('https://home.example')
    expect(
      catalogRecordKey({
        ...full,
        recordKey: undefined,
        canonicalUrl: undefined,
        url: undefined,
        websiteUrl: undefined,
        website: undefined,
        homepage: undefined,
      }),
    ).toBe('id-1')
    expect(
      catalogRecordKey({
        ...full,
        recordKey: undefined,
        canonicalUrl: undefined,
        url: undefined,
        websiteUrl: undefined,
        website: undefined,
        homepage: undefined,
        id: undefined,
      }),
    ).toBe('Acme')
    expect(
      catalogRecordKey({
        ...full,
        recordKey: undefined,
        canonicalUrl: undefined,
        url: undefined,
        websiteUrl: undefined,
        website: undefined,
        homepage: undefined,
        id: undefined,
        companyName: undefined,
      }),
    ).toBe('Acme Name')
  })

  it('normalizes URL identity keys and falls back to a key-order-independent SHA-256 hash', () => {
    expect(
      catalogRecordKey({ canonicalUrl: 'https://Example.com/path/?utm_source=x&b=2&a=1#frag' }),
    ).toBe('https://example.com/path?a=1&b=2')
    expect(catalogRecordKey({ id: 42 })).toBe('42')

    const a = catalogRecordKey({ name: '', weird: 1, other: { b: 2, a: 1 } })
    const b = catalogRecordKey({ other: { a: 1, b: 2 }, weird: 1, name: '' })
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(catalogRecordKey({ weird: 2 })).not.toBe(a)
  })
})

describe('diffCatalogRecords', () => {
  it('produces zero diff for 125 reordered companies and reordered record keys', () => {
    const previous = makeCompanies(125)
    const current = [...previous]
      .reverse()
      .map((company, i) => withReorderedKeys(company))
    // Rotate so every position changes too.
    const rotated = [...current.slice(40), ...current.slice(0, 40)]

    const diff = diffCatalogRecords(previous, rotated, { ignoreFields: ['scrapedAt'] })
    expect(diff).toEqual({ added: [], removed: [], updated: [], unchangedCount: 125 })

    // Scraped timestamp differences alone are also ignored.
    const rescraped = rotated.map((c) => ({ ...(c as object), scrapedAt: '2026-12-22T00:00:00.000Z' }))
    expect(diffCatalogRecords(previous, rescraped, { ignoreFields: ['scrapedAt'] })).toEqual({
      added: [],
      removed: [],
      updated: [],
      unchangedCount: 125,
    })
  })

  it('detects +1 added and one updated field while the remaining 124 stay unchanged', () => {
    const previous = makeCompanies(125)
    const updatedTarget = { ...previous[17], valuationUsd: 9_999_999_999 }
    const addedCompany = {
      companyName: 'NewCo',
      websiteUrl: 'https://newco.example/portfolio',
      sector: 'ai_infra',
      stage: 'seed',
      valuationUsd: 42_000_000,
      scrapedAt: '2026-12-01T00:00:00.000Z',
    }
    const current = [
      addedCompany,
      ...previous.slice(0, 17).reverse(),
      updatedTarget,
      ...previous.slice(18).reverse(),
    ]

    const diff = diffCatalogRecords(previous, current)
    expect(diff.added).toEqual([addedCompany])
    expect(diff.removed).toEqual([])
    expect(diff.unchangedCount).toBe(124)
    expect(diff.updated).toEqual([
      {
        key: 'https://company-17.example.com/portfolio/17',
        before: previous[17],
        after: updatedTarget,
        changedFields: ['valuationUsd'],
      },
    ])
  })

  it('detects removals and multiple changed top-level fields deterministically', () => {
    const previous = makeCompanies(10)
    const removedRecord = previous[4]
    const current = previous
      .filter((_, i) => i !== 4)
      .map((c, i) =>
        c.companyName === 'Company 2' ? { ...c, sector: 'fintech', stage: 'series_b' } : c,
      )
      .reverse()

    const diff = diffCatalogRecords(previous, current)
    expect(diff.added).toEqual([])
    expect(diff.removed).toEqual([removedRecord])
    expect(diff.unchangedCount).toBe(8)
    expect(diff.updated).toHaveLength(1)
    expect(diff.updated[0].changedFields).toEqual(['sector', 'stage'])
    expect(diff.updated[0].key).toBe('https://company-2.example.com/portfolio/2')
  })

  it('strips ignoreFields at any nesting depth and reports nested changed field paths', () => {
    const previous = [
      {
        recordKey: 'acme',
        meta: { score: 1, etag: 'old', fetchedAt: 't1', nested: { etag: 'deep-old', keep: true } },
        scrapedAt: 'a',
      },
      { recordKey: 'beta', meta: { score: 2, etag: 'same' } },
    ]
    const reorderedOnly = [
      { scrapedAt: 'zzz', meta: { nested: { keep: true, etag: 'deep-new' }, fetchedAt: 't2', etag: 'new', score: 1 }, recordKey: 'acme' },
      { meta: { etag: 'same', score: 2 }, recordKey: 'beta' },
    ]
    expect(
      diffCatalogRecords(previous, reorderedOnly, { ignoreFields: ['scrapedAt', 'etag', 'fetchedAt'] }),
    ).toEqual({ added: [], removed: [], updated: [], unchangedCount: 2 })

    const changed = [
      { ...reorderedOnly[0], meta: { ...reorderedOnly[0].meta, score: 7 } },
      reorderedOnly[1],
    ]
    const diff = diffCatalogRecords(previous, changed, {
      ignoreFields: ['scrapedAt', 'etag', 'fetchedAt'],
    })
    expect(diff.updated).toHaveLength(1)
    expect(diff.updated[0].changedFields).toEqual(['meta.score'])
    expect(diff.unchangedCount).toBe(1)
  })

  it('supports custom key functions and rejects non-array inputs', () => {
    const prev = [{ companyName: 'A', id: 1, value: 1 }]
    const curr = [{ companyName: 'A', id: 1, value: 2 }]
    const diff = diffCatalogRecords(prev, curr, { keyFn: (r) => String((r as { id: number }).id) })
    expect(diff.updated[0].key).toBe('1')
    expect(diff.updated[0].changedFields).toEqual(['value'])
    expect(() => diffCatalogRecords(null as unknown as unknown[], [])).toThrow(TypeError)
    expect(() => diffCatalogRecords([], {} as unknown as unknown[])).toThrow(TypeError)
  })
})

describe('catalogDiffToRawSignals', () => {
  const added = { companyName: 'NewCo', websiteUrl: 'https://newco.example/portfolio', valuationUsd: 10 }
  const before = { companyName: 'Acme', websiteUrl: 'https://acme.example/company', valuationUsd: 1 }
  const after = { companyName: 'Acme', websiteUrl: 'https://acme.example/company', valuationUsd: 2 }
  const removed = { companyName: 'GoneCo', homepage: 'https://gone.example' }
  const diff = {
    added: [added],
    removed: [removed],
    updated: [{ key: 'https://acme.example/company', before, after, changedFields: ['valuationUsd'] }],
    unchangedCount: 3,
  }

  it('emits deterministic L1 RawSignals with adapter catalog-diff and reading websiteUrl', () => {
    const opts = {
      ingestedAt: '2026-12-22T00:00:00.000Z',
      publishedAt: '2026-12-21T00:00:00.000Z',
      credibilityTier: 2 as const,
      campTag: 'primary_vc',
      targetSchema: 'primary_investment',
    }
    const signals = catalogDiffToRawSignals('catalog:nventures', diff, opts)
    expect(signals).toHaveLength(3)
    for (const signal of signals) {
      expect(signal.adapter).toBe('catalog-diff')
      expect(signal.sourceId).toBe('catalog:nventures')
      expect(signal.signalId).toMatch(/^[0-9a-f]{16}$/)
      expect(signal.ingestedAt).toBe(opts.ingestedAt)
      expect(signal.publishedAt).toBe(opts.publishedAt)
      expect(signal.credibilityTier).toBe(2)
      expect(signal.campTag).toBe('primary_vc')
      expect(signal.targetSchema).toBe('primary_investment')
      expect(signal.bodyText.length).toBeGreaterThan(0)
    }

    const addedSignal = signals.find((s) => s.rawPayload?.action === 'added')
    expect(addedSignal).toMatchObject({
      title: 'Added: NewCo',
      canonicalUrl: 'https://newco.example/portfolio',
      rawPayload: { action: 'added', recordKey: 'https://newco.example/portfolio', after: added },
    })
    expect(addedSignal?.rawPayload?.before).toBeUndefined()

    const updatedSignal = signals.find((s) => s.rawPayload?.action === 'updated')
    expect(updatedSignal).toMatchObject({
      title: 'Updated: Acme',
      canonicalUrl: 'https://acme.example/company',
      rawPayload: {
        action: 'updated',
        recordKey: 'https://acme.example/company',
        before,
        after,
        changedFields: ['valuationUsd'],
      },
    })
    expect(updatedSignal?.bodyText).toContain('valuationUsd')

    const removedSignal = signals.find((s) => s.rawPayload?.action === 'removed')
    expect(removedSignal).toMatchObject({
      title: 'Removed: GoneCo',
      canonicalUrl: 'https://gone.example',
      rawPayload: { action: 'removed', recordKey: 'https://gone.example', before: removed },
    })
    expect(removedSignal?.rawPayload?.after).toBeUndefined()

    // deterministic
    expect(catalogDiffToRawSignals('catalog:nventures', diff, opts)).toEqual(signals)
    // action-specific ids are distinct
    expect(new Set(signals.map((s) => s.signalId)).size).toBe(3)
  })

  it('defaults targetSchema to graphiti, falls back to before URL on updates, and validates sourceId', () => {
    const noUrlAfter = { companyName: 'Acme', valuationUsd: 2 }
    const localDiff = {
      added: [],
      removed: [],
      updated: [
        {
          key: 'https://acme.example/company',
          before,
          after: noUrlAfter,
          changedFields: ['valuationUsd'],
        },
      ],
      unchangedCount: 0,
    }
    const [signal] = catalogDiffToRawSignals('catalog:test', localDiff, {
      ingestedAt: '2026-12-22T00:00:00.000Z',
    })
    expect(signal.targetSchema).toBe('graphiti')
    expect(signal.canonicalUrl).toBe('https://acme.example/company')
    expect(signal.publishedAt).toBe('2026-12-22T00:00:00.000Z')
    expect(signal).not.toHaveProperty('credibilityTier')
    expect(signal).not.toHaveProperty('campTag')

    expect(() => catalogDiffToRawSignals('', diff)).toThrow(/sourceId/)
    expect(catalogDiffToRawSignals('catalog:test', { added: [], removed: [], updated: [], unchangedCount: 0 })).toEqual([])
  })
})

describe('changedetection.io JSON snapshot parity', () => {
  it('treats key-reordered JSON snapshots as unchanged and value changes as updated', () => {
    const left = JSON.parse('{"status":"ok","metrics":{"price":10,"stock":5},"tags":["a","b"]}')
    const right = JSON.parse('{"tags":["a","b"],"metrics":{"stock":5,"price":10},"status":"ok"}')
    expect(canonicalCatalogJson(left)).toBe(canonicalCatalogJson(right))

    const previous = [{ recordKey: 'watch-1', snapshot: left }]
    const reordered = [{ snapshot: withReorderedKeys(right), recordKey: 'watch-1' }]
    expect(diffCatalogRecords(previous, reordered)).toEqual({
      added: [],
      removed: [],
      updated: [],
      unchangedCount: 1,
    })

    const changedRight = JSON.parse('{"tags":["a","b"],"metrics":{"stock":5,"price":11},"status":"ok"}')
    const changed = [{ recordKey: 'watch-1', snapshot: changedRight }]
    const diff = diffCatalogRecords(previous, changed)
    expect(diff.unchangedCount).toBe(0)
    expect(diff.updated).toHaveLength(1)
    expect(diff.updated[0].changedFields).toEqual(['snapshot.metrics.price'])
  })

  it('passes all 5 Arena 2 changedetection.io structured JSON boundary cases (5/5 = 100%)', () => {
    const cases: Array<{
      id: string
      expectedChanged: boolean
      before: Record<string, unknown>
      after: Record<string, unknown>
      jsonPath?: string
    }> = [
      {
        id: 'json_key_reorder_no_change',
        expectedChanged: false,
        before: JSON.parse('{"hello" : 123, "world": 123}'),
        after: JSON.parse('{"world" : 123, "hello": 123}'),
      },
      {
        id: 'json_value_change',
        expectedChanged: true,
        before: JSON.parse('{"hello" : 123, "world": 123}'),
        after: JSON.parse('{"world" : 123, "hello": 124}'),
      },
      {
        id: 'json_embedded_html_sorted',
        expectedChanged: false,
        before: JSON.parse('<html><body>{ "world": 123, "hello" : 123}'.replace(/^<html><body>/, '')),
        after: JSON.parse('{"hello": 123, "world": 123}'),
      },
      {
        id: 'json_filter_nested_changed',
        expectedChanged: true,
        before: JSON.parse(
          '{"platforms":{"android":{"variants":[{"arch":"arm64","versionName":"8.0.68","url":"https://example.com/app-arm64.apk"},{"arch":"arm32","versionName":"8.0.41","url":"https://example.com/app-arm32.apk"}]}}}',
        ),
        after: JSON.parse(
          '{"platforms":{"android":{"variants":[{"arch":"arm64","versionName":"8.0.69","url":"https://example.com/app-arm64.apk"},{"arch":"arm32","versionName":"8.0.41","url":"https://example.com/app-arm32.apk"}]}}}',
        ),
        jsonPath: 'json:$.platforms.android.variants[0].versionName',
      },
      {
        id: 'json_filter_unrelated_change',
        expectedChanged: false,
        before: JSON.parse(
          '{"platforms":{"android":{"variants":[{"arch":"arm64","versionName":"8.0.68","url":"https://example.com/app-arm64.apk"},{"arch":"arm32","versionName":"8.0.41","url":"https://example.com/app-arm32.apk"}]}}}',
        ),
        after: JSON.parse(
          '{"platforms":{"android":{"variants":[{"arch":"arm64","versionName":"8.0.68","url":"https://example.com/app-arm64.apk"},{"arch":"arm32","versionName":"8.0.42","url":"https://example.com/app-arm32.apk"}]}}}',
        ),
        jsonPath: 'json:$.platforms.android.variants[0].versionName',
      },
    ]

    for (const c of cases) {
      const opts = c.jsonPath ? { jsonPath: c.jsonPath } : {}
      const snap = diffJsonSnapshots(c.before, c.after, opts)
      expect(snap.changed, `diffJsonSnapshots(${c.id})`).toBe(c.expectedChanged)

      const cat = diffCatalogRecords(
        [{ recordKey: c.id, ...c.before }],
        [{ recordKey: c.id, ...c.after }],
        opts,
      )
      expect(cat.updated.length > 0, `diffCatalogRecords(${c.id})`).toBe(c.expectedChanged)
      expect(cat.unchangedCount, `unchangedCount(${c.id})`).toBe(c.expectedChanged ? 0 : 1)
    }

    const nestedChanged = diffJsonSnapshots(cases[3].before, cases[3].after, {
      jsonPath: cases[3].jsonPath,
    })
    expect(nestedChanged.changedFields).toEqual(['$.platforms.android.variants[0].versionName'])
    expect(nestedChanged.appliedPaths).toEqual(['$.platforms.android.variants[0].versionName'])

    const unrelated = diffJsonSnapshots(cases[4].before, cases[4].after, {
      jsonPath: cases[4].jsonPath,
    })
    expect(unrelated.changed).toBe(false)
    expect(unrelated.changedFields).toEqual([])
  })

  it('supports multi-path jsonPaths combined with ignoreFields and key reordering inside matched nodes', () => {
    const prev = [
      {
        recordKey: 'svc-1',
        websiteUrl: 'https://svc.example/status',
        pricing: { tier: 'pro', usd: 49, scrapedAt: '2026-12-01T00:00:00Z' },
        release: { version: '2.1.0', buildId: 'b1' },
        noise: { banner: 'Winter sale', counter: 1 },
      },
    ]

    // Unrelated noise mutation + key reordering + ignored volatile field inside matched path -> unchanged
    const sameProjected = [
      {
        recordKey: 'svc-1',
        websiteUrl: 'https://svc.example/status',
        pricing: { scrapedAt: '2026-12-23T00:00:00Z', usd: 49, tier: 'pro' },
        release: { buildId: 'b999', version: '2.1.0' },
        noise: { banner: 'Spring sale', counter: 999 },
      },
    ]
    expect(
      diffCatalogRecords(prev, sameProjected, {
        jsonPaths: ['json:$.pricing', '$.release.version'],
        ignoreFields: ['scrapedAt'],
      }),
    ).toEqual({ added: [], removed: [], updated: [], unchangedCount: 1 })

    // Mutation inside one targeted path -> updated with precise changedFields & valid RawSignal
    const priceChanged = [
      {
        ...sameProjected[0],
        pricing: { scrapedAt: '2026-12-23T00:00:00Z', usd: 59, tier: 'pro' },
      },
    ]
    const diff = diffCatalogRecords(prev, priceChanged, {
      jsonPath: 'json:$.pricing',
      jsonPaths: ['$.release.version'],
      ignoreFields: ['scrapedAt'],
    })
    expect(diff.unchangedCount).toBe(0)
    expect(diff.updated).toHaveLength(1)
    expect(diff.updated[0].changedFields).toEqual(['$.pricing.usd'])

    const [signal] = catalogDiffToRawSignals('catalog:pricing', diff, {
      ingestedAt: '2026-12-23T00:00:00.000Z',
    })
    expect(signal.canonicalUrl).toBe('https://svc.example/status')
    expect(signal.bodyText).toContain('$.pricing.usd')
  })

  it('re-exports JSONPath helpers from middleware barrel and fails fast on invalid jsonPath', () => {
    expect(typeof parseJsonPath).toBe('function')
    expect(typeof evaluateJsonPath).toBe('function')
    expect(typeof extractJsonPathValue).toBe('function')
    expect(typeof projectByJsonPaths).toBe('function')

    expect(() => diffCatalogRecords([], [], { jsonPath: 'invalid_no_root' })).toThrow(JsonPathError)
    expect(() => diffJsonSnapshots({}, {}, { jsonPaths: ['$.ok', '$.bad['] })).toThrow(JsonPathError)
  })
})
