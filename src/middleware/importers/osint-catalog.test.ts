import { describe, expect, it } from 'vitest'
import { importOsintPresets, listPublicOsintPresets } from './osint-catalog.ts'
import { importSources } from './index.ts'

describe('public OSINT preset catalog', () => {
  it('exposes verified read-only presets with tiers 1-4 and category tags', () => {
    const presets = listPublicOsintPresets()
    expect(presets.length).toBeGreaterThanOrEqual(8)
    expect(new Set(presets.map((p) => p.sourceId)).size).toBe(presets.length)

    for (const preset of presets) {
      expect(preset.adapter).toBe('osint')
      expect(preset.kind).toBe('osint')
      expect(preset.url).toMatch(/^https:\/\//)
      expect(preset.credibilityTier).toBeGreaterThanOrEqual(1)
      expect(preset.credibilityTier).toBeLessThanOrEqual(4)
      expect(preset.tags?.length).toBeGreaterThan(0)
      expect(preset.meta).toMatchObject({ readOnly: true, authRequired: false })
    }

    const ids = new Set(presets.map((p) => p.sourceId))
    for (const id of [
      'osint:gdelt-doc',
      'osint:usgs-earthquakes',
      'osint:fred-gdp',
      'osint:sec-edgar-submissions',
      'osint:coingecko-ping',
      'osint:coingecko-markets',
      'osint:celestrak-gp',
    ]) {
      expect(ids.has(id), id).toBe(true)
    }

    expect(new Set(presets.map((p) => p.credibilityTier))).toEqual(new Set([1, 2, 3, 4]))

    const usgs = presets.find((p) => p.sourceId === 'osint:usgs-earthquakes')
    expect(usgs).toMatchObject({
      credibilityTier: 1,
      url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson',
    })
    expect(usgs?.tags).toEqual(expect.arrayContaining(['disaster', 'hazards']))

    const sec = presets.find((p) => p.sourceId === 'osint:sec-edgar-submissions')
    expect(sec?.meta).toMatchObject({ cik: '0000320193', requiresUserAgent: true })
  })

  it('returns defensive copies so callers cannot mutate the catalog', () => {
    const first = listPublicOsintPresets()
    first[0].tags?.push('mutated')
    first[0].name = 'Mutated'
    const meta = first[0].meta as Record<string, unknown>
    meta.description = 'changed'

    const second = listPublicOsintPresets()
    expect(second[0].name).not.toBe('Mutated')
    expect(second[0].tags).not.toContain('mutated')
    expect((second[0].meta as Record<string, unknown>).description).not.toBe('changed')
  })

  it('filters by category (case-insensitive, any match)', () => {
    const macro = importOsintPresets(['macro'])
    expect(macro.format).toBe('osint')
    expect(macro.warnings).toEqual([])
    expect(macro.sources.map((s) => s.sourceId).sort()).toEqual(['osint:fred-cpi', 'osint:fred-gdp'])
    expect(macro.sources.every((s) => s.tags?.includes('macro'))).toBe(true)

    const geopolitics = importOsintPresets(['GEOPOLITICS'])
    expect(geopolitics.sources.map((s) => s.sourceId)).toEqual(['osint:gdelt-doc'])

    const crypto = importOsintPresets(['crypto'])
    expect(crypto.sources.map((s) => s.sourceId).sort()).toEqual([
      'osint:coingecko-markets',
      'osint:coingecko-ping',
    ])

    const combined = importOsintPresets(['macro', 'space'])
    expect(combined.sources.map((s) => s.sourceId).sort()).toEqual([
      'osint:celestrak-gp',
      'osint:fred-cpi',
      'osint:fred-gdp',
    ])
  })

  it('handles empty filters, unknown categories, and unified import', () => {
    const all = importOsintPresets()
    expect(all.sources).toEqual(listPublicOsintPresets())
    expect(importOsintPresets([]).sources).toHaveLength(all.sources.length)

    const unknown = importOsintPresets(['nonexistent-category'])
    expect(unknown.sources).toEqual([])
    expect(unknown.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('nonexistent-category')]),
    )

    const partial = importOsintPresets(['space', 'unknown'])
    expect(partial.sources.map((s) => s.sourceId)).toEqual(['osint:celestrak-gp'])
    expect(partial.warnings.some((w) => w.includes('unknown'))).toBe(true)

    const unified = importSources({ format: 'osint', categories: ['filings'] })
    expect(unified.format).toBe('osint')
    expect(unified.sources.map((s) => s.sourceId)).toEqual(['osint:sec-edgar-submissions'])
    expect(importSources({ format: 'osint' }).sources.length).toBe(all.sources.length)
  })
})
