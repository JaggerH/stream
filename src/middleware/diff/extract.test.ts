import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CatalogDiffAdapter } from '../../../packages/feed/catalog-diff-adapter.ts'
import type { SourceManifest } from '../../manifest/types.ts'
import {
  extractCatalogRecordsFromText,
  normalizeCatalogKey,
} from './extract.ts'
import { runCatalogDiffMonitor, type SafeFetchResponseFn } from './poller.ts'

const catalogManifest = {
  id: '@streamapp/feed/catalog-diff',
  adapter: 'catalog-diff',
  type: 'post',
  auth: { type: 'none' },
} as unknown as SourceManifest

describe('generic catalog extractors (all 6 modes + key normalization + excludeValues)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-extract-modes-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('normalizeCatalogKey handles exact, lower, and alnum modes (toggled * and punctuation produce identical keys)', () => {
    expect(normalizeCatalogKey('  Acme Corp* ', 'exact')).toBe('Acme Corp*')
    expect(normalizeCatalogKey('  Acme Corp* ', 'lower')).toBe('acme corp*')
    expect(normalizeCatalogKey('Acme Corp*', 'alnum')).toBe('acmecorp')
    expect(normalizeCatalogKey('acme-corp', 'alnum')).toBe('acmecorp')
    expect(normalizeCatalogKey('Acme Corp.', 'alnum')).toBe('acmecorp')
    expect(normalizeCatalogKey('量子计算*', 'alnum')).toBe('量子计算')
  })

  it('mode 1: json with itemsPath dot traversal and excludeValues', async () => {
    const body = JSON.stringify({
      payload: {
        portfolio: [
          { slug: 'north-star', name: 'North Star Labs' },
          { slug: 'london-office', name: 'London' },
          { slug: 'aurora-chips', name: 'Aurora Silicon' },
        ],
      },
    })
    const out = await extractCatalogRecordsFromText(
      body,
      {
        extractMode: 'json',
        itemsPath: 'payload.portfolio',
        idField: 'slug',
        excludeValues: ['london', 'san francisco'],
      },
      { baseUrl: 'https://fund.example.com/api/companies.json' },
    )
    expect(out.records).toHaveLength(2)
    expect(out.records.map((r) => (r as { slug: string }).slug)).toEqual(['north-star', 'aurora-chips'])
  })

  it('mode 2: html-next-data traverses __NEXT_DATA__ with itemsPath + urlTemplate + publishedField + summaryField', async () => {
    const nextData = {
      props: {
        pageProps: {
          show: {
            episodes: [
              {
                eid: 'ep-101',
                title: 'Inference Silicon Deep Dive',
                pubDate: '2026-05-01T08:00:00Z',
                shownotes: 'Comparing SRAM vs HBM bandwidth economics.',
              },
              {
                eid: 'ep-102',
                title: 'Grid Power Bottlenecks',
                pubDate: '2026-05-02T08:00:00Z',
                shownotes: 'Substation lead times and transformer supply.',
              },
            ],
          },
        },
      },
    }
    const html = `<!doctype html><html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`

    const adapter = new CatalogDiffAdapter({}, async () => html)
    const res = await adapter.fetch(
      {
        url: 'https://media.example.com/show/tech',
        extract_mode: 'html-next-data',
        items_path: 'props.pageProps.show.episodes',
        id_field: 'eid',
        url_template: 'https://media.example.com/episode/{eid}',
        published_field: 'pubDate',
        summary_field: 'shownotes',
      },
      catalogManifest,
    )

    expect(res.items).toHaveLength(2)
    const newest = res.items[0] as Record<string, unknown>
    expect(newest.title).toBe('Grid Power Bottlenecks')
    expect(newest.url).toBe('https://media.example.com/episode/ep-102')
    expect(newest.publishedAt).toBe('2026-05-02T08:00:00.000Z')
    expect(newest.summary).toBe('Substation lead times and transformer supply.')
    expect(newest.text).toBe('Substation lead times and transformer supply.')
  })

  it('mode 3: html-attr-json decodes HTML entities (&quot;, &#39;, &amp;, numeric) and parses JSON array', async () => {
    const html = `<div id="app" data-companies="[{&quot;id&quot;:&quot;c1&quot;,&quot;name&quot;:&quot;Bolt &amp; Beam&quot;},{&quot;id&quot;:&quot;c2&quot;,&quot;name&quot;:&quot;O&#39;Neill Robotics&quot;},{&quot;id&quot;:&quot;hdr&quot;,&quot;name&quot;:&quot;All Companies&quot;}]"></div>`
    const out = await extractCatalogRecordsFromText(
      html,
      {
        extractMode: 'html-attr-json',
        attrName: 'data-companies',
        idField: 'id',
        excludeValues: ['All Companies'],
      },
      { baseUrl: 'https://vc.example.com/portfolio' },
    )
    expect(out.records).toEqual([
      { id: 'c1', name: 'Bolt & Beam' },
      { id: 'c2', name: "O'Neill Robotics" },
    ])
  })

  it('mode 4: html-regex-json extracts, JSON-unescapes, deduplicates, and filters excluded strings', async () => {
    const html = `<script>window.__DATA__ = [{"companyName":"Helios \\u0026 Co"},{"companyName":"New York"},{"companyName":"Helios \\u0026 Co"},{"companyName":"Quartz \\"AI\\""}];</script>`
    const out = await extractCatalogRecordsFromText(
      html,
      {
        extractMode: 'html-regex-json',
        itemRegex: '"companyName"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"',
        idField: 'company',
        excludeValues: ['New York'],
      },
      { baseUrl: 'https://fund.example.com/companies' },
    )
    expect(out.records).toEqual([
      { company: 'Helios & Co', name: 'Helios & Co' },
      { company: 'Quartz "AI"', name: 'Quartz "AI"' },
    ])
  })

  it('mode 5: html-href-slugs extracts unique slugs, converts to title, and resolves absolute URLs', async () => {
    const html = `
      <nav>
        <a href="/companies/">All</a>
        <a href="/companies/orbital-compute">Orbital</a>
        <a href="/companies/orbital-compute?ref=top">Orbital Dup</a>
        <a href="/companies/thermal-grid-systems/">Thermal</a>
        <a href="/about">About</a>
      </nav>
    `
    const out = await extractCatalogRecordsFromText(
      html,
      {
        extractMode: 'html-href-slugs',
        hrefPrefix: '/companies/',
        idField: 'slug',
      },
      { baseUrl: 'https://investor.example.com/companies/' },
    )
    expect(out.records).toEqual([
      {
        slug: 'orbital-compute',
        name: 'Orbital Compute',
        url: 'https://investor.example.com/companies/orbital-compute',
      },
      {
        slug: 'thermal-grid-systems',
        name: 'Thermal Grid Systems',
        url: 'https://investor.example.com/companies/thermal-grid-systems/',
      },
    ])
  })

  it('mode 6: framer-search-index fetches secondary searchIndex-*.json via safeFetch, filters pathPrefix, and strips titleSuffixRegex', async () => {
    const indexUrl = 'https://framerusercontent.com/sites/site123/searchIndex-abc999.json'
    const pageHtml = `<html><head><script>window.idx = "${indexUrl}";</script></head><body></body></html>`
    const searchIndexJson = JSON.stringify({
      '/portfolio': { path: '/portfolio', meta: { title: 'Portfolio | Example Ventures' } },
      '/portfolio/photon-fab': { path: '/portfolio/photon-fab', meta: { title: 'Photon Fab | Example Ventures' } },
      '/portfolio/cryo-cool': { path: '/portfolio/cryo-cool', meta: { title: 'Cryo Cool | Example Ventures' } },
      '/blog/update': { path: '/blog/update', meta: { title: 'Blog Post | Example Ventures' } },
    })

    const fetchedUrls: string[] = []
    const fetchResponse: SafeFetchResponseFn = async (url) => {
      fetchedUrls.push(url)
      if (url === indexUrl) {
        return new Response(searchIndexJson, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(pageHtml, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }

    const r1 = await runCatalogDiffMonitor(
      {
        id: 'framer-fund',
        url: 'https://exampleventures.example.com/portfolio',
        schemaId: 'primary_portfolios',
        extractMode: 'framer-search-index',
        pathPrefix: '/portfolio/',
        titleSuffixRegex: '\\s*\\|\\s*Example Ventures$',
        idField: 'slug',
      },
      {
        dataDir: dir,
        fetchResponse,
        now: () => '2026-05-01T00:00:00.000Z',
      },
    )

    expect(fetchedUrls).toEqual(['https://exampleventures.example.com/portfolio', indexUrl])
    expect(r1.status).toBe('baseline_initialized')
    expect(r1.isBaseline).toBe(true)
    expect(r1.totalRecords).toBe(2)
  })

  it('poller with normalizeKey="alnum" prevents false additions when exit marker * or punctuation toggles', async () => {
    let html = `<div data-list="[{&quot;name&quot;:&quot;Acme Corp*&quot;},{&quot;name&quot;:&quot;Beta Systems&quot;}]"></div>`
    const fetchResponse: SafeFetchResponseFn = async () =>
      new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })

    const cfg = {
      id: 'norm-fund',
      url: 'https://fund.example.com/list',
      schemaId: 'primary_portfolios',
      extractMode: 'html-attr-json' as const,
      attrName: 'data-list',
      idField: 'name',
      normalizeKey: 'alnum' as const,
      ignoreFields: ['name'],
    }

    const r1 = await runCatalogDiffMonitor(cfg, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-05-01T00:00:00.000Z',
    })
    expect(r1.status).toBe('baseline_initialized')

    // Toggle * and hyphens -> same alnum key ("acmecorp"), zero false additions!
    html = `<div data-list="[{&quot;name&quot;:&quot;acme-corp&quot;},{&quot;name&quot;:&quot;Beta Systems&quot;}]"></div>`
    const r2 = await runCatalogDiffMonitor(cfg, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-05-02T00:00:00.000Z',
    })
    expect(r2.added).toBe(0)
    expect(r2.removed).toBe(0)
    expect(r2.status).toBe('unchanged')

    // Now add a genuinely new company
    html = `<div data-list="[{&quot;name&quot;:&quot;acme-corp&quot;},{&quot;name&quot;:&quot;Beta Systems&quot;},{&quot;name&quot;:&quot;Gamma Photonics&quot;}]"></div>`
    const r3 = await runCatalogDiffMonitor(cfg, {
      dataDir: dir,
      fetchResponse,
      now: () => '2026-05-03T00:00:00.000Z',
    })
    expect(r3.status).toBe('changed')
    expect(r3.isBaseline).toBe(false)
    expect(r3.added).toBe(1)
    expect(r3.addedRecords).toEqual([{ name: 'Gamma Photonics' }])
  })
})
