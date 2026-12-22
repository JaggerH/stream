import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WebhookSubscriptionStore,
  isPrivateHostname,
  maskWebhookSecret,
  matchesFilter,
  matchesWebhookFilter,
  normalizeWebhookFilter,
  validateWebhookUrl,
  type WebhookCandidateEvent,
  type WebhookFilter,
} from './subscription-store.ts'

const PUBLIC_URL = 'https://hooks.example.com/stream'

function candidate(overrides: Partial<WebhookCandidateEvent> = {}): WebhookCandidateEvent {
  return {
    eventType: 'records.changed',
    schemaId: 'vulbox_project',
    sourceId: 'vulbox',
    namespace: 'default',
    campTag: 'camp-alpha',
    bridgingMultiplier: 0.6,
    isBlindspot: false,
    ...overrides,
  }
}

describe('WebhookSubscriptionStore', () => {
  let db: Database.Database
  let store: WebhookSubscriptionStore

  beforeEach(() => {
    db = new Database(':memory:')
    store = new WebhookSubscriptionStore(db, { now: () => '2026-12-22T00:00:00.000Z' })
  })

  afterEach(() => {
    db.close()
  })

  describe('CRUD & secret handling', () => {
    it('creates a subscription with a generated whsec_ secret and returns the raw secret once', () => {
      const created = store.createSubscription({
        name: 'StreamLine',
        webhookUrl: PUBLIC_URL,
        filter: { schemaId: 'vulbox_project', eventTypes: ['records.changed'] },
      })

      expect(created.id).toMatch(/^sub_/)
      expect(created.name).toBe('StreamLine')
      expect(created.webhookUrl).toBe(PUBLIC_URL)
      expect(created.signingSecret).toMatch(/^whsec_[A-Za-z0-9_-]{40,}$/)
      expect(created.enabled).toBe(true)
      expect(created.filter).toEqual({ schemaId: 'vulbox_project', eventTypes: ['records.changed'] })
      expect(created.createdAt).toBe('2026-12-22T00:00:00.000Z')
      expect(created.updatedAt).toBe('2026-12-22T00:00:00.000Z')

      const fetched = store.getSubscription(created.id)
      expect(fetched).not.toBeNull()
      expect(fetched!.signingSecret).toBe(maskWebhookSecret(created.signingSecret))
      expect(fetched!.signingSecret).not.toBe(created.signingSecret)
      expect(fetched!.signingSecret).toMatch(/^whsec_\*{4}.{4}$/)
      expect(fetched).not.toHaveProperty('rawSecret')

      const listed = store.listSubscriptions()
      expect(listed).toHaveLength(1)
      expect(listed[0]!.signingSecret).toBe(fetched!.signingSecret)
      expect(listed[0]!.signingSecret).not.toContain(created.signingSecret.slice(6))

      // Trusted engine accessors still expose the raw value for signing.
      expect(store.getRawSubscription(created.id)?.signingSecret).toBe(created.signingSecret)
      expect(store.listRawSubscriptions()[0]?.signingSecret).toBe(created.signingSecret)
    })

    it('accepts a caller-provided secret and honors enabled / custom id', () => {
      const created = store.createSubscription({
        id: 'sub_custom',
        name: '  Consumer  ',
        webhookUrl: `  ${PUBLIC_URL}  `,
        signingSecret: 'my-custom-secret',
        enabled: false,
      })
      expect(created.id).toBe('sub_custom')
      expect(created.name).toBe('Consumer')
      expect(created.webhookUrl).toBe(PUBLIC_URL)
      expect(created.signingSecret).toBe('my-custom-secret')
      expect(created.enabled).toBe(false)
      expect(created.filter).toEqual({})
      expect(store.getSubscription('sub_custom')!.signingSecret).toBe(maskWebhookSecret('my-custom-secret'))
    })

    it('masks generated and short secrets without leaking them', () => {
      const raw = 'whsec_abcdef1234567890'
      expect(maskWebhookSecret(raw)).toBe('whsec_****7890')
      expect(maskWebhookSecret('short')).toBe('****')
      expect(maskWebhookSecret('')).toBe('whsec_****')
    })

    it('rejects malformed create input', () => {
      expect(() => store.createSubscription({ name: '', webhookUrl: PUBLIC_URL })).toThrow(/name/)
      expect(() => store.createSubscription({ name: 'x', webhookUrl: PUBLIC_URL, signingSecret: '  ' })).toThrow(/signingSecret/)
      expect(() => store.createSubscription({ name: 'x', webhookUrl: PUBLIC_URL, enabled: 'yes' as unknown as boolean })).toThrow(/boolean/)
      expect(() => store.createSubscription({ name: 'x', webhookUrl: PUBLIC_URL, id: '' })).toThrow(/id/)
    })

    it('gets null for an unknown subscription and deletes idempotently', () => {
      expect(store.getSubscription('missing')).toBeNull()
      expect(store.updateSubscription('missing', { name: 'renamed' })).toBeNull()
      expect(store.deleteSubscription('missing')).toBe(false)

      const created = store.createSubscription({ name: 'delete-me', webhookUrl: PUBLIC_URL })
      expect(store.deleteSubscription(created.id)).toBe(true)
      expect(store.getSubscription(created.id)).toBeNull()
      expect(store.deleteSubscription(created.id)).toBe(false)
      expect(store.listSubscriptions()).toEqual([])
    })

    it('updates fields, masks the secret, preserves createdAt and validates the URL', () => {
      let tick = 0
      const timed = new WebhookSubscriptionStore(db, {
        now: () => new Date(Date.UTC(2026, 11, 22, 0, 0, tick++ * 10)).toISOString(),
      })
      const created = timed.createSubscription({
        name: 'before',
        webhookUrl: PUBLIC_URL,
        filter: { schemaId: 'old' },
      })
      const updated = timed.updateSubscription(created.id, {
        name: 'after',
        webhookUrl: 'https://hooks2.example.com/v2',
        enabled: false,
        filter: { namespace: 'finance', minBridgingMultiplier: 0.4 },
      })

      expect(updated).not.toBeNull()
      expect(updated!.name).toBe('after')
      expect(updated!.webhookUrl).toBe('https://hooks2.example.com/v2')
      expect(updated!.enabled).toBe(false)
      expect(updated!.filter).toEqual({ namespace: 'finance', minBridgingMultiplier: 0.4 })
      expect(updated!.createdAt).toBe(created.createdAt)
      expect(updated!.updatedAt).not.toBe(created.updatedAt)
      expect(updated!.signingSecret).toBe(maskWebhookSecret(created.signingSecret))
      expect(timed.getRawSubscription(created.id)?.signingSecret).toBe(created.signingSecret)

      expect(() => timed.updateSubscription(created.id, { webhookUrl: 'file:///etc/passwd' })).toThrow(/http/)
      expect(() => timed.updateSubscription(created.id, { webhookUrl: 'http://127.0.0.1/hook' })).toThrow(/public address/)
      expect(() => timed.updateSubscription(created.id, { name: ' ' })).toThrow(/name/)

      const rotated = timed.updateSubscription(created.id, { signingSecret: 'rotated-secret' })
      expect(rotated!.signingSecret).toBe(maskWebhookSecret('rotated-secret'))
      expect(timed.getRawSubscription(created.id)?.signingSecret).toBe('rotated-secret')
    })

    it('persists subscriptions across store instances sharing the same database', () => {
      const created = store.createSubscription({
        name: 'persisted',
        webhookUrl: PUBLIC_URL,
        filter: { sourceIds: ['a', 'b'] },
      })
      const store2 = new WebhookSubscriptionStore(db)
      const fetched = store2.getSubscription(created.id)
      expect(fetched?.name).toBe('persisted')
      expect(fetched?.filter).toEqual({ sourceIds: ['a', 'b'] })
    })
  })

  describe('webhook URL validation & SSRF guard', () => {
    it('accepts http/https URLs and trims surrounding whitespace', () => {
      expect(validateWebhookUrl('https://hooks.example.com/path?x=1')).toBe('https://hooks.example.com/path?x=1')
      expect(validateWebhookUrl('http://public.example.com:8080/hook')).toBe('http://public.example.com:8080/hook')
      expect(validateWebhookUrl('  https://hooks.example.com/x  ')).toBe('https://hooks.example.com/x')
      expect(validateWebhookUrl('https://8.8.8.8/hook')).toBe('https://8.8.8.8/hook')
    })

    it('rejects non-http(s) schemes, credentials and malformed URLs', () => {
      for (const url of [
        '',
        'not a url',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/plain,hi',
        'ftp://example.com/hook',
        'ws://example.com/hook',
        'https://user:pass@example.com/hook',
        'https://user@example.com/hook',
        'https://:pass@example.com/hook',
      ]) {
        expect(() => store.createSubscription({ name: 'bad', webhookUrl: url }), url).toThrow()
      }
    })

    it('blocks private, loopback, link-local and internal hosts by default', () => {
      const privateHosts = [
        'https://localhost/hook',
        'http://127.0.0.1:8080/hook',
        'http://127.1.2.3/hook',
        'http://2130706433/hook',
        'http://0x7f000001/hook',
        'http://10.0.0.5/hook',
        'http://172.16.5.4/hook',
        'http://172.31.255.255/hook',
        'http://192.168.1.10/hook',
        'http://169.254.169.254/latest/meta-data',
        'http://100.64.0.1/hook',
        'http://[::1]/hook',
        'http://[fc00::1]/hook',
        'http://[fd12:3456::1]/hook',
        'http://[fe80::1]/hook',
        'http://[::ffff:127.0.0.1]/hook',
        'http://metadata.google.internal/hook',
        'http://printer.local/hook',
        'http://intranet/hook',
        'http://127.0.0.1./hook',
      ]
      for (const url of privateHosts) {
        expect(isPrivateHostname(new URL(url).hostname.replace(/^\[|\]$/g, '')), url).toBe(true)
        expect(() => store.createSubscription({ name: 'ssrf', webhookUrl: url }), url).toThrow(/public address/)
      }
    })

    it('allows private/local targets only when allowPrivateHosts is enabled', () => {
      const localStore = new WebhookSubscriptionStore(db, { allowPrivateHosts: true })
      for (const url of ['http://127.0.0.1:8787/hook', 'http://localhost:3000/hook', 'http://[::1]:9000/hook']) {
        const created = localStore.createSubscription({ name: 'local', webhookUrl: url })
        expect(created.webhookUrl).toBe(url)
      }
      expect(isPrivateHostname('hooks.example.com')).toBe(false)
      expect(isPrivateHostname('8.8.8.8')).toBe(false)
    })
  })

  describe('filter normalization & matching', () => {
    it('normalizes filters deterministically', () => {
      expect(normalizeWebhookFilter(undefined)).toEqual({})
      expect(normalizeWebhookFilter(null)).toEqual({})
      expect(
        normalizeWebhookFilter({
          schemaId: '  vulbox_project  ',
          sourceIds: [' a ', 'b', 'a', ''],
          namespace: 'default',
          campTags: ['camp-x'],
          eventTypes: ['records.changed', 'records.changed'],
          minBridgingMultiplier: 0.5,
          blindspotOnly: true,
          ignoredUnknownKey: 'x',
        }),
      ).toEqual({
        schemaId: 'vulbox_project',
        sourceIds: ['a', 'b'],
        namespace: 'default',
        campTags: ['camp-x'],
        eventTypes: ['records.changed'],
        minBridgingMultiplier: 0.5,
        blindspotOnly: true,
      })
      expect(() => normalizeWebhookFilter('nope')).toThrow(/object/)
      expect(() => normalizeWebhookFilter({ sourceIds: 'a' })).toThrow(/sourceIds/)
      expect(() => normalizeWebhookFilter({ campTags: [1] })).toThrow(/campTags/)
      expect(() => normalizeWebhookFilter({ eventTypes: ['bogus'] })).toThrow(/eventTypes/)
      expect(() => normalizeWebhookFilter({ eventTypes: 'records.changed' })).toThrow(/eventTypes/)
      expect(() => normalizeWebhookFilter({ minBridgingMultiplier: Number.NaN })).toThrow(/minBridgingMultiplier/)
      expect(() => normalizeWebhookFilter({ blindspotOnly: 'yes' })).toThrow(/blindspotOnly/)
      expect(() => normalizeWebhookFilter({ schemaId: 1 })).toThrow(/schemaId/)
    })

    it('matches everything when the filter is empty', () => {
      expect(matchesFilter({}, candidate())).toBe(true)
      expect(matchesFilter({ filter: {} }, candidate())).toBe(true)
      expect(matchesWebhookFilter({ sourceIds: [] }, candidate())).toBe(true)
    })

    it('matches schemaId / sourceIds / namespace / campTags', () => {
      expect(matchesFilter({ schemaId: 'vulbox_project' }, candidate())).toBe(true)
      expect(matchesFilter({ schemaId: 'vulbox_project' }, candidate({ schemaId: 'other' }))).toBe(false)
      expect(matchesFilter({ schemaId: 'vulbox_project' }, candidate({ schemaId: undefined }))).toBe(false)

      expect(matchesFilter({ sourceIds: ['a', 'vulbox'] }, candidate())).toBe(true)
      expect(matchesFilter({ sourceIds: ['a', 'b'] }, candidate())).toBe(false)
      expect(matchesFilter({ sourceIds: ['vulbox'] }, candidate({ sourceId: undefined }))).toBe(false)
      expect(matchesFilter({ sourceIds: [] }, candidate({ sourceId: undefined }))).toBe(true)

      expect(matchesFilter({ namespace: 'default' }, candidate())).toBe(true)
      expect(matchesFilter({ namespace: 'finance' }, candidate())).toBe(false)
      expect(matchesFilter({ namespace: 'default' }, candidate({ namespace: undefined }))).toBe(false)

      expect(matchesFilter({ campTags: ['camp-alpha', 'camp-beta'] }, candidate())).toBe(true)
      expect(matchesFilter({ campTags: ['camp-beta'] }, candidate())).toBe(false)
      expect(matchesFilter({ campTags: ['camp-alpha'] }, candidate({ campTag: undefined }))).toBe(false)
    })

    it('matches eventTypes, including empty array as unrestricted', () => {
      expect(matchesFilter({ eventTypes: ['records.changed', 'signals.batch'] }, candidate())).toBe(true)
      expect(matchesFilter({ eventTypes: ['blindspot.detected'] }, candidate())).toBe(false)
      expect(matchesFilter({ eventTypes: [] }, candidate())).toBe(true)
      expect(
        matchesFilter({ eventTypes: ['blindspot.detected'] }, candidate({ eventType: 'blindspot.detected' })),
      ).toBe(true)
    })

    it('matches minBridgingMultiplier as an inclusive lower bound', () => {
      expect(matchesFilter({ minBridgingMultiplier: 0.5 }, candidate({ bridgingMultiplier: 0.6 }))).toBe(true)
      expect(matchesFilter({ minBridgingMultiplier: 0.6 }, candidate({ bridgingMultiplier: 0.6 }))).toBe(true)
      expect(matchesFilter({ minBridgingMultiplier: 0.61 }, candidate({ bridgingMultiplier: 0.6 }))).toBe(false)
      expect(matchesFilter({ minBridgingMultiplier: 0 }, candidate({ bridgingMultiplier: 0 }))).toBe(true)
      expect(matchesFilter({ minBridgingMultiplier: 0.1 }, candidate({ bridgingMultiplier: undefined }))).toBe(false)
    })

    it('matches blindspotOnly strictly', () => {
      expect(matchesFilter({ blindspotOnly: true }, candidate({ isBlindspot: true }))).toBe(true)
      expect(matchesFilter({ blindspotOnly: true }, candidate({ isBlindspot: false }))).toBe(false)
      expect(matchesFilter({ blindspotOnly: true }, candidate({ isBlindspot: undefined }))).toBe(false)
      expect(matchesFilter({ blindspotOnly: false }, candidate({ isBlindspot: false }))).toBe(true)
      expect(matchesFilter({}, candidate({ isBlindspot: false }))).toBe(true)
    })

    it('ANDs all configured criteria together', () => {
      const filter: WebhookFilter = {
        schemaId: 'vulbox_project',
        sourceIds: ['vulbox', 'bugcrowd'],
        namespace: 'default',
        campTags: ['camp-alpha'],
        eventTypes: ['records.changed'],
        minBridgingMultiplier: 0.5,
        blindspotOnly: true,
      }
      expect(matchesFilter(filter, candidate({ isBlindspot: true }))).toBe(true)
      expect(matchesFilter(filter, candidate({ isBlindspot: false }))).toBe(false)
      expect(matchesFilter(filter, candidate({ isBlindspot: true, sourceId: 'other' }))).toBe(false)
      expect(matchesFilter(filter, candidate({ isBlindspot: true, bridgingMultiplier: 0.4 }))).toBe(false)
      expect(matchesFilter(filter, candidate({ isBlindspot: true, schemaId: 'other' }))).toBe(false)
      expect(matchesFilter(filter, candidate({ isBlindspot: true, namespace: 'finance' }))).toBe(false)
      expect(matchesFilter(filter, candidate({ isBlindspot: true, campTag: 'camp-beta' }))).toBe(false)
      expect(
        matchesFilter(filter, candidate({ isBlindspot: true, eventType: 'beliefs.updated' })),
      ).toBe(false)
    })

    it('works through both the store method and a stored subscription view', () => {
      const created = store.createSubscription({
        name: 'matcher',
        webhookUrl: PUBLIC_URL,
        filter: { campTags: ['camp-alpha'], eventTypes: ['records.changed'] },
      })
      const view = store.getSubscription(created.id)!
      expect(store.matchesFilter(view, candidate())).toBe(true)
      expect(store.matchesFilter(view, candidate({ campTag: 'camp-beta' }))).toBe(false)
      expect(store.matchesFilter(view.filter, candidate())).toBe(true)
    })

    it('filters disabled subscriptions out of enabledOnly raw listing', () => {
      const enabled = store.createSubscription({ name: 'on', webhookUrl: PUBLIC_URL })
      const disabled = store.createSubscription({ name: 'off', webhookUrl: PUBLIC_URL, enabled: false })
      expect(store.listRawSubscriptions({ enabledOnly: true }).map((s) => s.id)).toEqual([enabled.id])
      expect(store.listRawSubscriptions().map((s) => s.id)).toEqual([enabled.id, disabled.id])
    })
  })
})
