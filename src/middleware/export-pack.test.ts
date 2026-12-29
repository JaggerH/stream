import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMiddlewareRoutes } from '../http/middleware-routes.ts'
import { parseCliArgs } from '../install/cli.ts'
import { runExportPackCommand } from '../install/middleware-cli.ts'
import { KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { UserStore } from '../store/user-store.ts'
import {
  PRIMARY_EVENT_CARDS_JSON_SCHEMA,
  PRIMARY_EVENT_CARDS_SCHEMA_ID,
} from './enrich.ts'
import {
  buildPinnedExportPack,
  sanitizePublicText,
  sanitizeUrl,
} from './export-pack.ts'

describe('sanitized pinned-post export pack (30d table, 24h digest, OPML 2.0)', () => {
  let dir: string
  let db: Database.Database
  let store: KnowledgeMiddlewareStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-export-pack-'))
    db = new Database(join(dir, 'knowledge.db'))
    store = new KnowledgeMiddlewareStore(db)
    store.schemas.registerSchema({
      schemaId: PRIMARY_EVENT_CARDS_SCHEMA_ID,
      name: 'Primary Event Cards',
      primaryKey: 'cardId',
      updatePolicy: 'upsert',
      jsonSchema: PRIMARY_EVENT_CARDS_JSON_SCHEMA,
    })
    store.schemas.registerSchema({
      schemaId: 'primary_sec_filings',
      name: 'Primary SEC Filings',
      primaryKey: 'filingId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })
    store.schemas.registerSchema({
      schemaId: 'intel_events',
      name: 'Intel Events',
      primaryKey: 'clusterId',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sanitizeUrl strips query tokens/credentials and rejects private/loopback/Tailscale/IPv6 ULA URLs', () => {
    expect(
      sanitizeUrl('https://user:pass@feeds.example.com/rss.xml?category=ai&token=secret123&api_key=abc&auth=xyz&secret=999&key=k1'),
    ).toBe('https://feeds.example.com/rss.xml?category=ai')

    expect(sanitizeUrl('http://127.0.0.1:8900/feed')).toBeNull()
    expect(sanitizeUrl('http://10.0.0.5/internal.xml')).toBeNull()
    expect(sanitizeUrl('http://192.168.1.20/rss')).toBeNull()
    expect(sanitizeUrl('http://100.64.12.34:8080/feed')).toBeNull()
    expect(sanitizeUrl('http://100.127.0.1/feed')).toBeNull()
    expect(sanitizeUrl('http://[fd7a:115c:a1e0::1]/feed')).toBeNull()
    expect(sanitizeUrl('https://node.tailnet.ts.net/rss')).toBeNull()
    expect(sanitizeUrl('file:///etc/passwd')).toBeNull()
  })

  it('sanitizePublicText redacts tokens, API keys, private/Tailscale IPs, and local filesystem paths', () => {
    const dirty = [
      'Fetched from https://news.example.com/feed?api_key=SUPERSECRET&topic=chips',
      'internal mirror http://100.88.10.2:8900/rss and 192.168.1.10 and 127.0.0.1:3000',
      'using Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and sk-proj-abcdef1234567890',
      'stored at /home/alice/project/secret.json and C:\\Users\\Alice\\keys.txt and fd7a:115c::1',
    ].join(' | ')

    const clean = sanitizePublicText(dirty)
    expect(clean).toContain('https://news.example.com/feed?topic=chips')
    expect(clean).not.toContain('SUPERSECRET')
    expect(clean).not.toContain('100.88.10.2')
    expect(clean).not.toContain('192.168.1.10')
    expect(clean).not.toContain('127.0.0.1')
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(clean).not.toContain('sk-proj-abcdef1234567890')
    expect(clean).not.toContain('/home/alice')
    expect(clean).not.toContain('C:\\Users\\Alice')
    expect(clean).not.toContain('fd7a:115c::1')
  })

  it('builds 30-day table, 24h digest, and sanitized OPML 2.0 XML while excluding error/dead/private streams, and serves HTTP + CLI', async () => {
    const nowIso = '2026-05-10T12:00:00.000Z'

    // Seed primary capital records (one inside 30d with dirty URL/text, one older than 30d excluded)
    store.schemas.writeRecords(
      PRIMARY_EVENT_CARDS_SCHEMA_ID,
      [
        {
          cardId: 'pec:recent-1',
          investor: 'Beacon Capital',
          company: 'Lattice Optical',
          roundAndAmount: 'Series A $60M',
          instrumentType: 'equity',
          plainSummaryZh: '做硅光交换芯片，证据来自 /home/alice/notes.md 与 100.64.2.5。',
          supplyChainLayer: 'chip_infra',
          firstSeenAt: '2026-05-08T10:00:00.000Z',
          sourceMonitorId: 'mon-beacon',
          companyUrl: 'https://lattice.example.com/?token=leakme&ref=portfolio',
          evidence: 'Series A $60M',
        },
        {
          cardId: 'pec:old-1',
          investor: 'Beacon Capital',
          company: 'Ancient Co',
          roundAndAmount: 'Seed $2M',
          instrumentType: 'equity',
          plainSummaryZh: '超过30天的旧记录。',
          supplyChainLayer: 'other',
          firstSeenAt: '2026-03-01T10:00:00.000Z',
          sourceMonitorId: 'mon-beacon',
          evidence: 'Old record',
        },
      ],
      { observedAt: '2026-05-08T10:00:00.000Z' },
    )
    // Manually backdate old record's observed_at/updated_at so it falls outside 30-day window
    db.prepare(`UPDATE knowledge_records SET observed_at = ?, updated_at = ? WHERE record_key = ?`).run(
      '2026-03-01T10:00:00.000Z',
      '2026-03-01T10:00:00.000Z',
      'pec:old-1',
    )

    store.schemas.writeRecords(
      'primary_sec_filings',
      [
        {
          filingId: 'sec-formd-1',
          company: 'Helios Power Systems',
          form: 'Form D',
          amount: '$85M',
          summary: 'Form D notice for datacenter power expansion.',
          url: 'https://www.sec.gov/Archives/edgar/data/123456/formd.xml',
          filedAt: '2026-05-09T14:00:00.000Z',
        },
      ],
      { observedAt: '2026-05-09T14:00:00.000Z' },
    )

    // Seed stream.db with healthy public feed, dead feed, private IP feed, and disabled feed
    const userStore = new UserStore(join(dir, 'stream.db'), undefined, undefined, false)
    userStore.putStream({
      id: 'stream-healthy-public',
      label: 'Semiconductor Engineering Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [
        {
          source_id: '@streamapp/feed/feed-url',
          params: {
            url: 'https://semi.example.com/rss.xml?token=secret_tok&section=chips',
            headers: { Authorization: 'Bearer super-secret-header', Cookie: 'sid=12345' },
          },
        },
      ] as never,
      options: { campTag: 'hardware' } as never,
    })
    userStore.putStream({
      id: 'stream-dead-feed',
      label: 'Broken Dead Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [{ source_id: 'dead-source-id', params: { url: 'https://dead.example.com/feed.xml' } }] as never,
      options: {} as never,
    })
    userStore.putStream({
      id: 'stream-private-tailscale',
      label: 'Internal Tailscale Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'http://100.77.5.12:8900/internal.rss' } }] as never,
      options: {} as never,
    })
    userStore.putStream({
      id: 'stream-disabled',
      label: 'Disabled Feed',
      strategy: 'fanout',
      cadence_seconds: 3600,
      members: [{ source_id: '@streamapp/feed/feed-url', params: { url: 'https://disabled.example.com/rss.xml' } }] as never,
      options: { enabled: false } as never,
    })
    userStore.putChannel({
      id: 'default-timeline',
      label: 'Timeline',
      present: 'timeline',
      stream_ids: ['stream-healthy-public', 'stream-dead-feed', 'stream-private-tailscale', 'stream-disabled'],
      options: {},
    })
    userStore.close()

    // Mark dead-source-id as dead in source-health.json
    writeFileSync(
      join(dir, 'source-health.json'),
      JSON.stringify({
        'dead-source-id': { state: 'dead', lastOutcome: 'error', consecutiveError: 5 },
      }),
      'utf8',
    )

    const pack = buildPinnedExportPack({
      knowledge: store,
      dataDir: dir,
      days: 30,
      hours: 24,
      channel: 'default-timeline',
      nowIso,
    })

    // 30-day table excludes >30d record and sanitizes dirty fields
    expect(pack.primaryCapitalTable).toHaveLength(2)
    const lattice = pack.primaryCapitalTable.find((r) => r.company === 'Lattice Optical')!
    expect(lattice).toBeDefined()
    expect(lattice.url).toBe('https://lattice.example.com/?ref=portfolio')
    expect(lattice.plainSummaryZh).not.toContain('/home/alice')
    expect(lattice.plainSummaryZh).not.toContain('100.64.2.5')

    // Curated sources include ONLY the healthy public stream with stripped token & zero auth headers
    expect(pack.curatedSources).toHaveLength(1)
    expect(pack.curatedSources[0]!.xmlUrl).toBe('https://semi.example.com/rss.xml?section=chips')

    // Valid OPML 2.0 XML with zero leaked secrets/private IPs
    expect(pack.opml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(pack.opml).toContain('<opml version="2.0">')
    expect(pack.opml).toContain('xmlUrl="https://semi.example.com/rss.xml?section=chips"')
    expect(pack.opml).not.toContain('secret_tok')
    expect(pack.opml).not.toContain('super-secret-header')
    expect(pack.opml).not.toContain('100.77.5.12')
    expect(pack.opml).not.toContain('dead.example.com')
    expect(pack.opml).not.toContain('disabled.example.com')

    // Markdown table present and sanitized
    expect(pack.markdown).toContain('## 30-Day Primary Capital New-Bets Table')
    expect(pack.markdown).toContain('| Date | Investor | Company |')
    expect(pack.markdown).not.toContain('leakme')

    // Verify HTTP route GET /api/v1/export/pinned-pack (json, markdown, opml)
    const app = new Hono()
    mountMiddlewareRoutes(app, { knowledge: store, dataDir: dir })

    const jsonRes = await app.request('/api/v1/export/pinned-pack?days=30&hours=24&channel=default-timeline&format=json')
    expect(jsonRes.status).toBe(200)
    const jsonBody = (await jsonRes.json()) as { ok: boolean; data: { curatedSources: unknown[] } }
    expect(jsonBody.ok).toBe(true)
    expect(jsonBody.data.curatedSources).toHaveLength(1)

    const mdRes = await app.request('/api/v1/export/pinned-pack?format=markdown')
    expect(mdRes.status).toBe(200)
    expect(mdRes.headers.get('content-type')).toContain('text/markdown')
    expect(await mdRes.text()).toContain('# Stream Pinned-Post Intelligence Pack')

    const opmlRes = await app.request('/api/v1/export/pinned-pack?format=opml')
    expect(opmlRes.status).toBe(200)
    expect(opmlRes.headers.get('content-type')).toContain('application/xml')
    expect(await opmlRes.text()).toContain('<opml version="2.0">')

    // Verify CLI `stream export-pack --out-dir` writes all 3 files
    const outDir = join(dir, 'exported')
    const parsed = parseCliArgs([
      'export-pack',
      '--data-dir',
      dir,
      '--days',
      '30',
      '--channel',
      'default-timeline',
      '--out-dir',
      outDir,
    ])
    expect(parsed.error).toBeUndefined()
    expect(parsed.command?.kind).toBe('export-pack')
    const outLines: string[] = []
    const exitCode = await runExportPackCommand(
      parsed.command as Extract<NonNullable<typeof parsed.command>, { kind: 'export-pack' }>,
      {
        dataDir: dir,
        nowIso,
        io: { stdout: (l) => outLines.push(l), stderr: () => {} },
      },
    )
    expect(exitCode).toBe(0)
    expect(existsSync(join(outDir, 'pinned-pack.json'))).toBe(true)
    expect(existsSync(join(outDir, 'pinned-pack.md'))).toBe(true)
    expect(existsSync(join(outDir, 'curated-sources.opml'))).toBe(true)
    expect(readFileSync(join(outDir, 'curated-sources.opml'), 'utf8')).toContain('<opml version="2.0">')
  })

  it('consolidates multi-quarter N-PORT rows into 1 row per normalized company with QoQ price delta, uses real dates, and filters irrelevant/tiny records', () => {
    const nowIso = '2026-12-10T12:00:00.000Z'

    store.schemas.writeRecords(
      'primary_sec_filings',
      [
        // 3 quarters of N-PORT marks for the same normalized company -> MUST collapse into ONE row
        {
          filingId: 'nport-q1',
          filingType: 'n_port',
          issuer_norm: 'Orbital AI',
          company: 'Orbital AI Inc.',
          reportDate: '2026-03-31',
          filingDate: '2026-05-20',
          totalValueUsd: 65_000_000,
          pricePerShare: 289.0,
          nFunds: 3,
          supplyChainLayer: 'foundation_model',
        },
        {
          filingId: 'nport-q2',
          filingType: 'n_port',
          issuer_norm: 'Orbital AI',
          company: 'ORBITAL AI CORP',
          reportDate: '2026-06-30',
          filingDate: '2026-08-20',
          totalValueUsd: 78_500_000,
          pricePerShare: 334.0,
          nFunds: 4,
          supplyChainLayer: 'foundation_model',
        },
        {
          filingId: 'nport-q3',
          filingType: 'n_port',
          issuer_norm: 'Orbital AI',
          company: 'Orbital AI',
          reportDate: '2026-09-30',
          filingDate: '2026-11-28',
          totalValueUsd: 87_800_000,
          pricePerShare: 355.5,
          nFunds: 6,
          supplyChainLayer: 'foundation_model',
        },
        // Off-track record marked relevant: false -> MUST be excluded
        {
          filingId: 'formd-irrelevant',
          filingType: 'form_d',
          form: 'Form D',
          company: 'Local Coffee Roasters LLC',
          amount: '$5000000',
          filingDate: '2026-12-01',
          relevant: false,
        },
        // Tiny Form D below minAmountUsd -> MUST be excluded when minAmountUsd is set
        {
          filingId: 'formd-tiny',
          filingType: 'form_d',
          form: 'Form D',
          company: 'Tiny Seed Co',
          amount: '$250000',
          filingDate: '2026-12-02',
        },
        // Legitimate large Form D -> MUST be kept and sorted by real filingDate (2026-12-05 > 2026-09-30)
        {
          filingId: 'formd-large',
          filingType: 'form_d',
          form: 'Form D',
          company: 'Hyperion Photonic Fab',
          amount: '$95M',
          filingDate: '2026-12-05',
          summary: 'Form D financing for photonic wafer fab.',
        },
      ],
      { observedAt: '2026-12-10T10:00:00.000Z' },
    )

    const pack = buildPinnedExportPack({
      knowledge: store,
      dataDir: dir,
      days: 30,
      hours: 24,
      minAmountUsd: 1_000_000,
      nowIso,
    })

    expect(pack.primaryCapitalTable).toHaveLength(2)
    // Sorted by real date descending: Form D (2026-12-05) before N-PORT latest reportDate (2026-09-30, NOT observedAt 2026-12-10!)
    expect(pack.primaryCapitalTable[0]!.company).toBe('Hyperion Photonic Fab')
    expect(pack.primaryCapitalTable[0]!.date).toBe('2026-12-05')

    const nportRow = pack.primaryCapitalTable[1]!
    expect(nportRow.company).toBe('Orbital AI')
    expect(nportRow.date).toBe('2026-09-30')
    expect(nportRow.investor).toContain('6 funds')
    expect(nportRow.roundAndAmount).toContain('N-PORT $87.8M')
    expect(nportRow.roundAndAmount).toContain('$289.0 → $334.0 → $355.5/sh (+6.4% QoQ)')
    expect(nportRow.plainSummaryZh).toContain('6 只基金持有')
    expect(nportRow.plainSummaryZh).toContain('+6.4% QoQ')
  })

  it('M5.2 Fix 4: includes primary_event_cards, snake_case/numeric Form D filings, and ONLY new primary_portfolios additions (excluding baseline dumps and duplicate raw rows)', () => {
    const nowIso = '2026-12-29T12:00:00.000Z'
    store.schemas.registerSchema({
      schemaId: 'primary_portfolios',
      name: 'Primary Portfolios',
      primaryKey: 'recordKey',
      updatePolicy: 'upsert',
      jsonSchema: { type: 'object', additionalProperties: true },
    })

    // Enriched primary_event_card for CryoCool (should supersede raw primary_portfolios row for CryoCool)
    store.schemas.writeRecords(
      PRIMARY_EVENT_CARDS_SCHEMA_ID,
      [
        {
          cardId: 'pec:cryo',
          investor: 'Apex Ventures',
          company: 'CryoCool Photonics',
          roundAndAmount: 'Series B $150M',
          instrumentType: 'equity',
          plainSummaryZh: '研发高密度算力液冷与硅光互连方案。',
          supplyChainLayer: 'power_cooling',
          firstSeenAt: '2026-12-20T10:00:00.000Z',
          sourceMonitorId: 'mon-apex',
          companyUrl: 'https://cryocool.example.com',
          evidence: 'Series B $150M led by Apex Ventures',
        },
      ],
      { observedAt: '2026-12-20T10:00:00.000Z' },
    )

    // Snake_case Form D with numeric offeringAmountUsd
    store.schemas.writeRecords(
      'primary_sec_filings',
      [
        {
          filingId: 'formd-snake-1',
          filing_type: 'Form D',
          issuer_name: 'TensorFab Silicon Inc.',
          offeringAmountUsd: 62_500_000,
          filing_date: '2026-12-26',
          summary: 'SEC Form D equity financing for optical interconnect silicon.',
          url: 'https://www.sec.gov/Archives/edgar/data/888/formd.xml',
        },
      ],
      { observedAt: '2026-12-27T08:00:00.000Z' },
    )

    // primary_portfolios: 1 genuine new addition (kept), 1 already-enriched duplicate (superseded), 2 baseline dumps (excluded)
    store.schemas.writeRecords(
      'primary_portfolios',
      [
        {
          recordKey: 'port-new-1',
          monitorId: 'mon-apex',
          investor: 'Apex Ventures',
          company: 'Helios Robotics',
          action: 'added',
          publishedAt: '2026-12-25T10:00:00.000Z',
          bodyText: 'New portfolio addition for humanoid robotics actuators.',
          url: 'https://helios-robotics.example.com',
        },
        {
          recordKey: 'port-dup-cryo',
          monitorId: 'mon-apex',
          company: 'CryoCool Photonics',
          action: 'added',
          publishedAt: '2026-12-20T10:00:00.000Z',
          bodyText: 'Raw duplicate before enrichment.',
        },
        {
          recordKey: 'port-baseline-1',
          monitorId: 'mon-apex',
          company: 'Old Baseline Dump Co',
          isBaseline: true,
          action: 'added',
          publishedAt: '2026-12-28T10:00:00.000Z',
        },
        {
          recordKey: 'port-baseline-2',
          monitorId: 'mon-apex',
          company: 'Unmarked Snapshot Co',
          publishedAt: '2026-12-28T10:00:00.000Z',
        },
      ],
      { observedAt: '2026-12-28T10:00:00.000Z' },
    )

    const pack = buildPinnedExportPack({
      knowledge: store,
      dataDir: dir,
      days: 30,
      hours: 24,
      nowIso,
    })

    const companies = pack.primaryCapitalTable.map((r) => r.company)
    expect(companies).toEqual(['TensorFab Silicon Inc.', 'Helios Robotics', 'CryoCool Photonics'])
    expect(pack.primaryCapitalTable[0]!.roundAndAmount).toBe('$62.5M')
    expect(pack.primaryCapitalTable[0]!.date).toBe('2026-12-26')
    expect(pack.primaryCapitalTable[1]!.sourceSchema).toBe('primary_portfolios')
    expect(pack.primaryCapitalTable[2]!.sourceSchema).toBe('primary_event_cards')
  })
})
