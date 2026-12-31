import { describe, expect, it } from 'vitest'
import {
  WEBHOOK_ENVELOPE_SCHEMA,
  WEBHOOK_EVENT_TYPES,
  signWebhookPayload,
  verifyWebhookSignature,
  type WebhookDeliveryEnvelope,
} from './envelope.ts'

const SECRET = 'whsec_test-secret-value'
const TIMESTAMP = 1_700_000_000

function sampleEnvelope(): WebhookDeliveryEnvelope {
  return {
    schema: WEBHOOK_ENVELOPE_SCHEMA,
    deliveryId: 'dlv_test_1',
    subscriptionId: 'sub_test_1',
    deliveredAt: '2026-12-22T00:00:00.000Z',
    eventType: 'records.changed',
    items: [{ id: 'row-1', value: 42 }],
    meta: { schemaId: 'vulbox_project', totalItems: 1 },
  }
}

describe('webhook envelope contract & HMAC signing', () => {
  it('exports the v1 schema identifier and supported event types', () => {
    expect(WEBHOOK_ENVELOPE_SCHEMA).toBe('stream.webhook.delivery.v1')
    expect(WEBHOOK_EVENT_TYPES).toEqual([
      'records.changed',
      'beliefs.updated',
      'blindspot.detected',
      'signals.batch',
      'recipe.drift_alert',
      'recipe.auto_healed',
    ])
  })

  it('signs deterministically as sha256=<64 lowercase hex>', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const sig = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(signWebhookPayload(rawBody, SECRET, TIMESTAMP)).toBe(sig)
    expect(signWebhookPayload(rawBody, SECRET, String(TIMESTAMP))).toBe(sig)
    // Timestamp is bound into the signed message.
    expect(signWebhookPayload(rawBody, SECRET, TIMESTAMP + 1)).not.toBe(sig)
    // Secret is bound into the signed message.
    expect(signWebhookPayload(rawBody, 'whsec_other', TIMESTAMP)).not.toBe(sig)
  })

  it('round-trips sign -> verify with numeric and string timestamps', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: SECRET,
        timestampSec: TIMESTAMP,
        signature,
        nowSec: TIMESTAMP + 5,
      }),
    ).toBe(true)
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: SECRET,
        timestampSec: String(TIMESTAMP),
        signature,
        nowSec: TIMESTAMP,
      }),
    ).toBe(true)
    // Uppercase hex represents the same digest.
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: SECRET,
        timestampSec: TIMESTAMP,
        signature: `sha256=${signature.slice('sha256='.length).toUpperCase()}`,
        nowSec: TIMESTAMP,
      }),
    ).toBe(true)
  })

  it('rejects a tampered body', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    const tampered = rawBody.replace('42', '43')
    expect(
      verifyWebhookSignature({
        rawBody: tampered,
        secret: SECRET,
        timestampSec: TIMESTAMP,
        signature,
        nowSec: TIMESTAMP,
      }),
    ).toBe(false)
  })

  it('rejects the wrong secret', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: 'whsec_wrong-secret',
        timestampSec: TIMESTAMP,
        signature,
        nowSec: TIMESTAMP,
      }),
    ).toBe(false)
  })

  it('rejects a tampered, truncated or malformed signature', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    const flipped = signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0')
    for (const bad of [
      flipped,
      signature.slice(0, -2),
      signature.replace('sha256=', 'md5='),
      'sha256=zzzz',
      '',
      'not-a-signature',
    ]) {
      expect(
        verifyWebhookSignature({
          rawBody,
          secret: SECRET,
          timestampSec: TIMESTAMP,
          signature: bad,
          nowSec: TIMESTAMP,
        }),
      ).toBe(false)
    }
  })

  it('rejects expired timestamps (too old or too far in the future) and accepts the boundary', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    const verifyAt = (nowSec: number, maxAgeSec?: number) =>
      verifyWebhookSignature({
        rawBody,
        secret: SECRET,
        timestampSec: TIMESTAMP,
        signature,
        nowSec,
        ...(maxAgeSec === undefined ? {} : { maxAgeSec }),
      })

    expect(verifyAt(TIMESTAMP + 300)).toBe(true)
    expect(verifyAt(TIMESTAMP + 301)).toBe(false)
    expect(verifyAt(TIMESTAMP - 300)).toBe(true)
    expect(verifyAt(TIMESTAMP - 301)).toBe(false)
    expect(verifyAt(TIMESTAMP + 20, 10)).toBe(false)
    expect(verifyAt(TIMESTAMP + 10, 10)).toBe(true)
  })

  it('rejects malformed timestamps and never throws from verify', () => {
    const rawBody = JSON.stringify(sampleEnvelope())
    const signature = signWebhookPayload(rawBody, SECRET, TIMESTAMP)
    for (const badTimestamp of ['', 'abc', '-1', '1.5', ' 1700000000', '9'.repeat(400)]) {
      expect(
        verifyWebhookSignature({
          rawBody,
          secret: SECRET,
          timestampSec: badTimestamp,
          signature,
          nowSec: TIMESTAMP,
        }),
      ).toBe(false)
    }
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: '',
        timestampSec: TIMESTAMP,
        signature,
        nowSec: TIMESTAMP,
      }),
    ).toBe(false)
    expect(
      verifyWebhookSignature({
        rawBody,
        secret: SECRET,
        timestampSec: TIMESTAMP,
        signature,
        maxAgeSec: -1,
        nowSec: TIMESTAMP,
      }),
    ).toBe(false)
  })

  it('refuses to sign with invalid inputs', () => {
    expect(() => signWebhookPayload('{}', '', TIMESTAMP)).toThrow(TypeError)
    expect(() => signWebhookPayload('{}', SECRET, -1)).toThrow(TypeError)
    expect(() => signWebhookPayload('{}', SECRET, 1.5)).toThrow(TypeError)
    expect(() => signWebhookPayload('{}', SECRET, 'abc')).toThrow(TypeError)
  })
})
