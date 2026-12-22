import { describe, expect, it } from 'vitest'
import {
  CHANGEDETECTION_WATCH_METHOD,
  CHANGEDETECTION_WATCH_PATH,
  buildChangeDetectionWatchRequest,
  changeDetectionWebhookSchema,
  parseChangeDetectionWebhook,
} from './changedetection-adapter.ts'

const WEBHOOK = {
  watch_url: 'https://shop.example/product/42?utm_source=webhook&ref=manual',
  watch_title: 'GPU Price Watch',
  watch_uuid: '0f7d2c4a-1111-2222-3333-444455556666',
  current_snapshot: 'Price: $499',
  diff: '--- old\n+++ new\n-Price: $599\n+Price: $499',
  diff_added: '+Price: $499',
  diff_removed: '-Price: $599',
  triggered_text: 'Price: $499\nIn stock',
  ts: 1700000000,
  extra_webhook_field: 'preserved',
}

describe('parseChangeDetectionWebhook', () => {
  it('transforms a webhook notification into a standard L1 RawSignal', () => {
    const signal = parseChangeDetectionWebhook(WEBHOOK, {
      ingestedAt: '2026-12-22T00:00:00.000Z',
      credibilityTier: 3,
      campTag: 'market_data',
      targetSchema: 'product_snapshot',
    })

    expect(signal.adapter).toBe('changedetection')
    expect(signal.sourceId).toBe('changedetection:0f7d2c4a-1111-2222-3333-444455556666')
    expect(signal.signalId).toMatch(/^[0-9a-f]{16}$/)
    expect(signal.title).toBe('GPU Price Watch')
    expect(signal.bodyText).toBe('Price: $499\nIn stock')
    expect(signal.canonicalUrl).toBe('https://shop.example/product/42')
    expect(signal.publishedAt).toBe('2023-11-14T22:13:20.000Z')
    expect(signal.ingestedAt).toBe('2026-12-22T00:00:00.000Z')
    expect(signal.credibilityTier).toBe(3)
    expect(signal.campTag).toBe('market_data')
    expect(signal.targetSchema).toBe('product_snapshot')
    expect(signal.rawPayload).toMatchObject({
      watch_url: WEBHOOK.watch_url,
      watch_uuid: WEBHOOK.watch_uuid,
      watch_title: WEBHOOK.watch_title,
      current_snapshot: WEBHOOK.current_snapshot,
      diff: WEBHOOK.diff,
      diff_added: WEBHOOK.diff_added,
      diff_removed: WEBHOOK.diff_removed,
      triggered_text: WEBHOOK.triggered_text,
      ts: WEBHOOK.ts,
      extra_webhook_field: 'preserved',
    })
  })

  it('accepts JSON strings, derives defaults, and is deterministic across calls', () => {
    const a = parseChangeDetectionWebhook(JSON.stringify(WEBHOOK), {
      ingestedAt: '2026-12-22T00:00:00.000Z',
    })
    const b = parseChangeDetectionWebhook(WEBHOOK, {
      ingestedAt: '2026-12-23T00:00:00.000Z',
    })
    expect(a.targetSchema).toBe('graphiti')
    expect(a).toEqual({ ...b, ingestedAt: '2026-12-22T00:00:00.000Z' })
    expect(a.signalId).toBe(b.signalId)

    const changedContent = parseChangeDetectionWebhook(
      { ...WEBHOOK, current_snapshot: 'Price: $399' },
      { ingestedAt: '2026-12-22T00:00:00.000Z' },
    )
    expect(changedContent.signalId).not.toBe(a.signalId)

    const changedTs = parseChangeDetectionWebhook(
      { ...WEBHOOK, ts: 1700000001 },
      { ingestedAt: '2026-12-22T00:00:00.000Z' },
    )
    expect(changedTs.signalId).not.toBe(a.signalId)
  })

  it('handles ms / ISO / missing timestamps and body fallbacks', () => {
    const ms = parseChangeDetectionWebhook(
      { watch_url: 'https://example.com/a', ts: 1700000000000 },
      { ingestedAt: '2026-12-22T00:00:00.000Z' },
    )
    expect(ms.publishedAt).toBe('2023-11-14T22:13:20.000Z')

    const iso = parseChangeDetectionWebhook(
      { watch_url: 'https://example.com/a', ts: '2026-01-02T03:04:05Z' },
      { ingestedAt: '2026-12-22T00:00:00.000Z' },
    )
    expect(iso.publishedAt).toBe('2026-01-02T03:04:05.000Z')

    const numericString = parseChangeDetectionWebhook(
      { watch_url: 'https://example.com/a', ts: '1700000000' },
      { ingestedAt: '2026-12-22T00:00:00.000Z' },
    )
    expect(numericString.publishedAt).toBe('2023-11-14T22:13:20.000Z')

    const missingTs = parseChangeDetectionWebhook(
      { watch_url: 'https://example.com/a', current_snapshot: 'snapshot only' },
      { ingestedAt: '2026-12-22T00:00:00.000Z', sourceId: 'changedetection:custom' },
    )
    expect(missingTs.publishedAt).toBe('2026-12-22T00:00:00.000Z')
    expect(missingTs.sourceId).toBe('changedetection:custom')
    expect(missingTs.title).toBe('snapshot only')
    expect(missingTs.bodyText).toBe('snapshot only')

    const diffOnly = parseChangeDetectionWebhook({ watch_url: 'https://example.com/a', diff: '+added' })
    expect(diffOnly.bodyText).toBe('+added')
    expect(diffOnly.title).toMatch(/^Change detected: example\.com$/)

    const empty = parseChangeDetectionWebhook({ watch_url: 'https://example.com/a' })
    expect(empty.bodyText).toBe('Change detected on https://example.com/a')
    expect(empty.sourceId).toMatch(/^changedetection:[0-9a-f]{12}$/)
  })

  it('exposes the webhook schema and rejects malformed upstream input', () => {
    expect(changeDetectionWebhookSchema.parse({ watch_url: 'https://example.com' }).watch_url).toBe(
      'https://example.com',
    )

    const badInputs: unknown[] = [
      '{not json',
      null,
      [],
      'just a string',
      {},
      { watch_url: '' },
      { watch_url: 'javascript:alert(1)' },
      { watch_url: 'ftp://example.com/file' },
      { watch_url: 'https://user:pass@example.com/' },
      { watch_url: 'https://example.com', watch_title: 123 },
      { watch_url: 'https://example.com', diff: { lines: [] } },
      { watch_url: 'https://example.com', ts: 'not-a-date' },
      { watch_url: 'https://example.com', ts: '' },
      { watch_url: 'https://example.com', ts: Number.NaN },
    ]
    for (const bad of badInputs) {
      expect(() => parseChangeDetectionWebhook(bad), JSON.stringify(bad)).toThrow()
    }
  })
})

describe('buildChangeDetectionWatchRequest', () => {
  it('builds a clean POST /api/v1/watch payload supporting all watch knobs', () => {
    expect(CHANGEDETECTION_WATCH_PATH).toBe('/api/v1/watch')
    expect(CHANGEDETECTION_WATCH_METHOD).toBe('POST')

    const payload = buildChangeDetectionWatchRequest({
      url: '  https://shop.example/product/42?sku=abc  ',
      title: '  GPU Price  ',
      include_filters: [' #price ', '.stock', '#price', ''],
      subtractive_selectors: ' .ads, .banner ',
      ignore_text: [' in stock ', 'ships today', 'in stock'],
      time_between_check: { weeks: 0, days: 1, hours: 2, minutes: 3, seconds: 4 },
      notification_urls: ['json://localhost/webhook', 'discord://token@id'],
    })

    expect(payload).toEqual({
      url: 'https://shop.example/product/42?sku=abc',
      title: 'GPU Price',
      include_filters: ['#price', '.stock'],
      subtractive_selectors: ['.ads, .banner'],
      ignore_text: ['in stock', 'ships today'],
      time_between_check: { weeks: 0, days: 1, hours: 2, minutes: 3, seconds: 4 },
      notification_urls: ['json://localhost/webhook', 'discord://token@id'],
    })
  })

  it('omits absent or empty optional fields and accepts string filters', () => {
    expect(buildChangeDetectionWatchRequest({ url: 'https://example.com' })).toEqual({
      url: 'https://example.com',
    })
    expect(
      buildChangeDetectionWatchRequest({
        url: 'https://example.com',
        title: '   ',
        include_filters: [],
        subtractive_selectors: ['  '],
        ignore_text: '',
        time_between_check: {},
        notification_urls: [],
      }),
    ).toEqual({ url: 'https://example.com' })
    expect(
      buildChangeDetectionWatchRequest({
        url: 'https://example.com',
        include_filters: '#price',
        notification_urls: 'json://localhost/hook',
      }),
    ).toEqual({
      url: 'https://example.com',
      include_filters: ['#price'],
      notification_urls: ['json://localhost/hook'],
    })
  })

  it('rejects unsafe URLs and malformed options', () => {
    const bad: unknown[] = [
      undefined,,
      {},
      { url: '' },
      { url: 'javascript:alert(1)' },
      { url: 'file:///etc/passwd' },
      { url: 'https://user:pass@example.com/' },
      { url: 'https://example.com', title: 5 },
      { url: 'https://example.com', include_filters: [1] },
      { url: 'https://example.com', ignore_text: { a: 1 } },
      { url: 'https://example.com', time_between_check: { hours: -1 } },
      { url: 'https://example.com', time_between_check: { minutes: 1.5 } },
      { url: 'https://example.com', time_between_check: 'hourly' },
      { url: 'https://example.com', notification_urls: [null] },
    ]
    for (const opts of bad) {
      expect(() => buildChangeDetectionWatchRequest(opts as never), JSON.stringify(opts)).toThrow()
    }
  })
})
