import { describe, expect, it } from 'vitest'
import { importOpml } from './opml.ts'
import { importSources } from './index.ts'

const OPML_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Stream &amp; Feeds</title></head>
  <body>
    <outline text="Technology &amp; AI">
      <outline text="AI Labs">
        <outline type="rss" text="OpenAI &amp; Research" xmlUrl="https://openai.com/news/rss.xml?x=1&amp;y=2" htmlUrl="https://openai.com/news"/>
      </outline>
      <outline text="Empty Folder">
        <outline title="Blog &lt;Alpha&gt;" xmlUrl="https://alpha.example/feed.xml" category="ai, research"/>
      </outline>
      <outline text="Folder Leaf"/>
    </outline>
    <outline text="Top-level Feed" xmlUrl="https://top.example/rss"/>
    <outline text="Orphan without URL"/>
    <outline text="Unsafe" xmlUrl="javascript:alert(1)"/>
    <outline text="Duplicate" xmlUrl="https://top.example/rss"/>
    <outline text="No XML URL but HTML URL" htmlUrl="https://example.com"/>
  </body>
</opml>`

describe('OPML importer', () => {
  it('extracts feeds, decodes XML entities, and carries nested folders as tags', () => {
    const result = importOpml(OPML_FIXTURE)
    expect(result.format).toBe('opml')
    expect(result.warnings).toEqual([])
    expect(result.sources).toHaveLength(3)

    const openai = result.sources.find((s) => s.url === 'https://openai.com/news/rss.xml?x=1&y=2')
    expect(openai).toMatchObject({
      name: 'OpenAI & Research',
      adapter: 'rss',
      kind: 'rss',
      tags: ['Technology & AI', 'AI Labs'],
      meta: {
        origin: 'opml',
        type: 'rss',
        htmlUrl: 'https://openai.com/news',
        opmlTitle: 'OpenAI & Research',
        folders: ['Technology & AI', 'AI Labs'],
      },
    })

    const alpha = result.sources.find((s) => s.url === 'https://alpha.example/feed.xml')
    expect(alpha).toMatchObject({
      name: 'Blog <Alpha>',
      kind: 'rss',
      adapter: 'rss',
      tags: ['Technology & AI', 'Empty Folder', 'ai', 'research'],
      meta: {
        folders: ['Technology & AI', 'Empty Folder'],
        opmlTitle: 'Blog <Alpha>',
      },
    })
    expect(alpha?.sourceId).toMatch(/^opml:blog-alpha:[0-9a-f]{8}$/)

    const top = result.sources.find((s) => s.url === 'https://top.example/rss')
    expect(top).toMatchObject({
      name: 'Top-level Feed',
      adapter: 'rss',
      kind: 'rss',
      meta: { origin: 'opml' },
    })
    expect(top?.tags).toBeUndefined()

    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { label: 'Folder Leaf', reason: 'missing xmlUrl' },
        { label: 'Orphan without URL', reason: 'missing xmlUrl' },
        { label: 'Unsafe', reason: 'unsupported or unsafe feed URL' },
        { label: 'Duplicate', reason: 'duplicate feed URL' },
        { label: 'No XML URL but HTML URL', reason: 'missing xmlUrl' },
      ]),
    )
  })

  it('imports OPML 1.0 and handles empty bodies / entity-heavy titles', () => {
    const opml10 = `<opml version="1.0"><head><title>&quot;Quotes&quot; &amp; &apos;more&apos;</title></head><body>
      <outline text="A &amp; B &#38; C" xmlUrl="https://example.com/a?x=1&amp;y=2"/>
    </body></opml>`
    const result = importOpml(opml10)
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0].name).toBe('A & B & C')
    expect(result.sources[0].url).toBe('https://example.com/a?x=1&y=2')

    const empty = importOpml('<opml version="2.0"><body></body></opml>')
    expect(empty.sources).toEqual([])
    expect(empty.warnings[0]).toMatch(/no <outline>/)
  })

  it('supports deeply nested folders and tag de-duplication', () => {
    const xml = `<opml version="2.0"><body>
      <outline text="Root">
        <outline text="Middle">
          <outline text="Leaf">
            <outline text="Feed" xmlUrl="https://deep.example/feed" categories="news, news, ai"/>
          </outline>
        </outline>
      </outline>
    </body></opml>`
    const result = importOpml(xml)
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0].tags).toEqual(['Root', 'Middle', 'Leaf', 'news', 'ai'])
  })

  it('rejects malformed input cleanly', () => {
    expect(() => importOpml('')).toThrow(/empty input/)
    expect(() => importOpml('not xml')).toThrow(/missing <opml> root/)
    expect(() => importOpml('<rss><channel/></rss>')).toThrow(/missing <opml> root/)
    expect(() => importOpml(null as unknown as string)).toThrow(/expected XML string/)
  })

  it('is exposed through unified importSources', () => {
    const result = importSources({ format: 'opml', content: OPML_FIXTURE })
    expect(result.format).toBe('opml')
    expect(result.sources).toHaveLength(3)
    expect(() => importSources({ format: 'opml', content: '' })).toThrow(/content/)
    expect(() => importSources({ format: 'opml' })).toThrow(/content/)
  })
})
