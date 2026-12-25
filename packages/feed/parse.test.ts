import { describe, it, expect } from 'vitest'
import { parseFeed } from './parse.ts'

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Example Changelog</title>
  <link>https://example.com/changelog</link>
  <description>Recent changes</description>
  <item>
    <title>Release 2.0 &amp; friends</title>
    <link>https://example.com/changelog/2-0</link>
    <guid isPermaLink="false">release-2-0</guid>
    <pubDate>Wed, 01 Nov 2026 10:00:00 GMT</pubDate>
    <description><![CDATA[<p>Teaser only</p>]]></description>
    <content:encoded><![CDATA[<p>Full body with <b>markup</b></p>]]></content:encoded>
    <author>jane@example.com (Jane Doe)</author>
  </item>
  <item>
    <title>Release 1.9</title>
    <link>https://example.com/changelog/1-9</link>
    <guid>https://example.com/changelog/1-9</guid>
    <pubDate>Tue, 01 Oct 2026 10:00:00 GMT</pubDate>
    <description>Plain teaser</description>
  </item>
</channel>
</rss>`

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Example Releases</title>
  <link rel="self" href="https://example.com/releases.atom"/>
  <link rel="alternate" href="https://example.com/releases"/>
  <entry>
    <id>tag:example.com,2026:release-2-0</id>
    <title>Release 2.0</title>
    <link rel="alternate" href="https://example.com/releases/2-0"/>
    <published>2026-11-01T10:00:00Z</published>
    <updated>2026-11-01T11:00:00Z</updated>
    <summary>Teaser</summary>
    <content type="html">&lt;p&gt;Full atom body&lt;/p&gt;</content>
    <author><name>Jane Doe</name></author>
  </entry>
</feed>`

describe('parseFeed — RSS 2.0', () => {
  const f = parseFeed(RSS)
  it('parses every item with the feed\'s own guid as identity', () => {
    expect(f.items).toHaveLength(2)
    expect(f.items[0]!.guid).toBe('release-2-0')
    expect(f.items[1]!.guid).toBe('https://example.com/changelog/1-9')
  })
  it('channel title comes from the feed, not any item', () => {
    expect(f.title).toBe('Example Changelog')
  })
  it('content:encoded wins over the teaser description; entities decode', () => {
    expect(f.items[0]!.description).toContain('Full body')
    expect(f.items[0]!.title).toBe('Release 2.0 & friends')
    expect(f.items[0]!.author).toContain('Jane')
  })
  it('pubDate is carried verbatim for makeStreamItem to parse', () => {
    expect(f.items[0]!.pubDate).toBe('Wed, 01 Nov 2026 10:00:00 GMT')
  })
})

describe('parseFeed — Atom', () => {
  const f = parseFeed(ATOM)
  it('parses entries with <id> as identity and rel=alternate as the link', () => {
    expect(f.items).toHaveLength(1)
    expect(f.items[0]!.guid).toBe('tag:example.com,2026:release-2-0')
    expect(f.items[0]!.link).toBe('https://example.com/releases/2-0')
  })
  it('content beats summary; published wins for the timestamp', () => {
    expect(f.items[0]!.description).toContain('Full atom body')
    expect(f.items[0]!.pubDate).toBe('2026-11-01T10:00:00Z')
    expect(f.title).toBe('Example Releases')
  })
})

describe('parseFeed — tag matching is by exact local name', () => {
  // A suffix match would read <subtitle> for `title` and <guid> for `id` — both real shapes
  // (iTunes RSS subtitles; hybrid feeds carrying RSS guid alongside Atom id). First bug bit
  // hardest when <subtitle> came FIRST, so the fixtures put the decoys first.
  it('does not read <subtitle> as <title>, in either order', () => {
    const f = parseFeed('<rss><channel><item><subtitle>teaser</subtitle><title>Real</title><guid>g</guid></item></channel></rss>')
    expect(f.items[0]!.title).toBe('Real')
    const rev = parseFeed('<rss><channel><item><title>Real</title><subtitle>teaser</subtitle><guid>g</guid></item></channel></rss>')
    expect(rev.items[0]!.title).toBe('Real')
  })

  it('still matches namespaced tags (media:title, content:encoded)', () => {
    const f = parseFeed('<rss><channel><item><media:title>Media title</media:title><title>Plain</title><guid>g</guid></item></channel></rss>')
    expect(f.items[0]!.title).toBe('Media title') // first occurrence wins, prefix included
    const body = parseFeed(RSS).items[0]!.description ?? ''
    expect(body).toContain('Full body')
  })

  it('Atom identity is <id>, even when an RSS <guid> sits before it', () => {
    const f = parseFeed('<feed><entry><guid>rss-guid</guid><id>atom-id</id><title>t</title></entry></feed>')
    expect(f.items[0]!.guid).toBe('atom-id')
  })

  it('an element whose name merely contains the tag is not the tag', () => {
    const f = parseFeed('<rss><channel><item><guide>not an id</guide><guid>real</guid></item></channel></rss>')
    expect(f.items[0]!.guid).toBe('real')
  })
})

describe('parseFeed — podcast audio enclosures', () => {
  const PODCAST = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Acquired</title>
  <item>
    <title>Ep 1</title>
    <link>https://www.acquired.fm/episodes/1</link>
    <guid>ep-1</guid>
    <pubDate>Tue, 01 Oct 2026 10:00:00 GMT</pubDate>
    <description><![CDATA[<p>Show notes for ep 1</p>]]></description>
    <enclosure url="https://media.transistor.fm/abc/ep1.mp3" type="audio/mpeg" length="12345678"/>
    <itunes:duration>1:23:45</itunes:duration>
    <itunes:image href="https://www.acquired.fm/cover.jpg"/>
  </item>
  <item>
    <title>Ep 2</title>
    <link>https://www.acquired.fm/episodes/2</link>
    <guid>ep-2</guid>
    <description>Notes 2</description>
    <enclosure url="https://feeds.megaphone.fm/nopriors/ep2.mp3" type="audio/mpeg" length="999"/>
    <itunes:duration>45:10</itunes:duration>
  </item>
  <item>
    <title>Ep 3</title>
    <link>https://www.acquired.fm/episodes/3</link>
    <guid>ep-3</guid>
    <enclosure url="https://anchor.fm/s/123/podcast/play/456/ep3.m4a" type="audio/mp4"/>
    <itunes:duration>3600</itunes:duration>
  </item>
  <item>
    <title>A plain article, no audio</title>
    <link>https://www.acquired.fm/blog/post</link>
    <guid>post-1</guid>
    <description>Just words</description>
  </item>
</channel>
</rss>`

  const f = parseFeed(PODCAST)

  it('surfaces the audio enclosure url/type/length', () => {
    expect(f.items[0]!.enclosure).toEqual({
      url: 'https://media.transistor.fm/abc/ep1.mp3',
      type: 'audio/mpeg',
      length: 12345678,
    })
  })

  it('carries <itunes:duration> verbatim for HH:MM:SS, MM:SS and plain seconds', () => {
    expect(f.items[0]!.itunesDuration).toBe('1:23:45')
    expect(f.items[1]!.itunesDuration).toBe('45:10')
    expect(f.items[2]!.itunesDuration).toBe('3600')
  })

  it('reads the iTunes episode cover from the href attribute', () => {
    expect(f.items[0]!.itunesImage).toBe('https://www.acquired.fm/cover.jpg')
  })

  it('show notes survive as the entry description', () => {
    expect(f.items[0]!.description).toContain('Show notes for ep 1')
  })

  it('a plain article item gets no enclosure / duration / cover fields', () => {
    expect(f.items[3]!.enclosure).toBeUndefined()
    expect(f.items[3]!.itunesDuration).toBeUndefined()
    expect(f.items[3]!.itunesImage).toBeUndefined()
  })

  it('Media RSS <media:content type="audio/…"> is an audio enclosure too', () => {
    const m = parseFeed('<rss><channel><item><guid>g</guid><media:content url="https://x.example/a.mp3" type="audio/mpeg"/></item></channel></rss>')
    expect(m.items[0]!.enclosure).toEqual({ url: 'https://x.example/a.mp3', type: 'audio/mpeg' })
  })

  it('Atom <link rel="enclosure" href="…"> is an audio enclosure too', () => {
    const a = parseFeed('<feed><entry><id>e</id><link rel="alternate" href="https://x.example/ep"/><link rel="enclosure" href="https://x.example/ep.mp3" type="audio/mpeg" length="42"/></entry></feed>')
    expect(a.items[0]!.enclosure).toEqual({ url: 'https://x.example/ep.mp3', type: 'audio/mpeg', length: 42 })
    // the alternate link is still what `link` points at
    expect(a.items[0]!.link).toBe('https://x.example/ep')
  })

  it('a non-audio enclosure (image/video) is NOT surfaced — article feeds keep their shape', () => {
    const img = parseFeed('<rss><channel><item><guid>g</guid><enclosure url="https://x.example/cover.jpg" type="image/jpeg" length="9"/></item></channel></rss>')
    expect(img.items[0]!.enclosure).toBeUndefined()
    const vid = parseFeed('<rss><channel><item><guid>g</guid><enclosure url="https://x.example/clip.mp4" type="video/mp4"/></item></channel></rss>')
    expect(vid.items[0]!.enclosure).toBeUndefined()
  })

  it('a type-less enclosure is recognized by its audio extension', () => {
    const m = parseFeed('<rss><channel><item><guid>g</guid><enclosure url="https://x.example/a.ogg"/></item></channel></rss>')
    expect(m.items[0]!.enclosure).toEqual({ url: 'https://x.example/a.ogg' })
  })
})

describe('parseFeed — degenerate inputs', () => {
  it('an HTML page parses to zero items (adapter turns that into an error)', () => {
    expect(parseFeed('<html><body><h1>hello</h1></body></html>').items).toHaveLength(0)
  })
  it('an entry without any identity is skipped, not emitted dedup-less', () => {
    const f = parseFeed('<rss><channel><item><title>no id no link</title></item></channel></rss>')
    expect(f.items).toHaveLength(0)
  })
})

describe('parseFeed — CDATA masking, dc:creator, limit and large-feed speed', () => {
  it('reads <dc:creator> as author and ignores HTML tags inside CDATA payloads', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title><![CDATA[Security Blog]]></title>
  <item>
    <title><![CDATA[Real Post Title]]></title>
    <link>https://example.com/real-post</link>
    <guid>real-guid</guid>
    <dc:creator><![CDATA[Security Team]]></dc:creator>
    <content:encoded><![CDATA[<p>Mentions <title>Fake Inside CDATA</title> and <author>Wrong Author</author> and <image href="https://wrong.example/img.png"/></p>]]></content:encoded>
  </item>
</channel>
</rss>`
    const f = parseFeed(xml)
    expect(f.title).toBe('Security Blog')
    expect(f.items).toHaveLength(1)
    expect(f.items[0]!.title).toBe('Real Post Title')
    expect(f.items[0]!.author).toBe('Security Team')
    expect(f.items[0]!.itunesImage).toBeUndefined()
    expect(f.items[0]!.description).toContain('Fake Inside CDATA')
  })

  it('respects opts.limit and stops early on large feeds', () => {
    const bigBody = '<p>' + 'A'.repeat(20_000) + '</p>'
    const entries = Array.from({ length: 50 }, (_, i) =>
      `<item><guid>g-${i}</guid><title>Item ${i}</title><content:encoded><![CDATA[${bigBody}]]></content:encoded></item>`,
    ).join('\n')
    const xml = `<rss><channel><title>Big Feed</title>${entries}</channel></rss>`

    const t0 = performance.now()
    const limited = parseFeed(xml, { limit: 5 })
    const all = parseFeed(xml)
    const elapsedMs = performance.now() - t0

    expect(limited.items).toHaveLength(5)
    expect(limited.items[4]!.guid).toBe('g-4')
    expect(all.items).toHaveLength(50)
    // 1MB+ feed with 50 full-text CDATA items must parse in well under a second (typically <20ms)
    expect(elapsedMs).toBeLessThan(1000)
  })
})
