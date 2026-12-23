/**
 * Scenario 5: Multi-Consumer Middleware Flywheel
 * (3 Consumers + Signed Webhook Security + L5 Bayesian Reputation)
 *
 * Exercises real `JaggerH/stream` HTTP + SQLite + Webhook + Reputation stack:
 * - Isolated ephemeral local `stream` HTTP server (`:0`, temp SQLite DB, `allowPrivateHosts: true`)
 * - 3 real local HTTP webhook receiver servers simulating `Bug Hunter`, `自媒体`, and `StreamLine`
 * - `POST /api/v1/subscriptions` with distinct HMAC secrets & topic/schema filters
 * - `POST /api/v1/schemas/:id/records` (`dispatchWebhooks: true`) & `POST /api/v1/graph/beliefs` (`dispatchWebhooks: true`)
 * - `verifyWebhookSignature` fail-closed tests (tampered payload, wrong secret, stale/future timestamp >300s, duplicate `deliveryId`)
 * - 10 rounds of `POST /api/v1/feedback` (`src_good` vs `src_spam`) + `GET /api/v1/sources/health`
 * - Clean teardown of all servers and temp files (`0` lingering handles)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import {
  WEBHOOK_ENVELOPE_SCHEMA,
  verifyWebhookSignature,
  type WebhookDeliveryEnvelope,
} from '../../../src/webhooks/index.ts'
import { startEphemeralStreamServer } from '../ephemeral-server.ts'
import {
  makeCheck,
  roundMs,
  type CheckResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface ReceivedWebhook {
  rawBody: string
  signature: string
  timestamp: string
  deliveryId: string
  eventType: string
  envelope: WebhookDeliveryEnvelope
  signatureValid: boolean
  duplicate: boolean
}

interface LocalWebhookReceiver {
  name: string
  url: string
  secret: string
  received: ReceivedWebhook[]
  processedDeliveryIds: Set<string>
  close: () => Promise<void>
}

async function startWebhookReceiver(name: string, secret: string): Promise<LocalWebhookReceiver> {
  const received: ReceivedWebhook[] = []
  const processedDeliveryIds = new Set<string>()

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const signature = String(req.headers['x-stream-signature'] ?? '')
      const timestamp = String(req.headers['x-stream-timestamp'] ?? '')
      const deliveryId = String(req.headers['x-stream-delivery-id'] ?? '')
      const eventType = String(req.headers['x-stream-event'] ?? '')

      const signatureValid = verifyWebhookSignature({
        rawBody,
        secret,
        timestampSec: timestamp,
        signature,
      })

      let envelope: WebhookDeliveryEnvelope
      try {
        envelope = JSON.parse(rawBody) as WebhookDeliveryEnvelope
      } catch {
        res.statusCode = 400
        res.end('invalid json')
        return
      }

      if (!signatureValid) {
        res.statusCode = 401
        res.end('invalid signature')
        return
      }

      const duplicate = processedDeliveryIds.has(deliveryId)
      if (!duplicate) {
        processedDeliveryIds.add(deliveryId)
      }
      received.push({
        rawBody,
        signature,
        timestamp,
        deliveryId,
        eventType,
        envelope,
        signatureValid,
        duplicate,
      })
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, duplicate }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}/webhook/${name}`

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
    })
  }

  return { name, url, secret, received, processedDeliveryIds, close }
}

export async function runScenario5MiddlewareFlywheel(
  _opts: VerifySuiteOptions,
): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []

  const streamServer = await startEphemeralStreamServer({ allowPrivateHosts: true })
  const rxBugHunter = await startWebhookReceiver('bug-hunter', 'whsec_e2e_bughunter_01')
  const rxMedia = await startWebhookReceiver('capital-gradient', 'whsec_e2e_media_02')
  const rxStreamLine = await startWebhookReceiver('streamline', 'whsec_e2e_streamline_03')

  let srcGoodMean = 0
  let srcSpamMean = 0
  let srcSpamStatus = ''

  try {
    // 1. Register 3 subscriptions with distinct HMAC secrets & schema/namespace filters
    const subSpecs = [
      {
        id: 'sub_bug_hunter',
        name: 'Bug Hunter Consumer',
        webhookUrl: rxBugHunter.url,
        signingSecret: rxBugHunter.secret,
        filter: { schemaId: 'bug_hunter_bounty_delta', eventTypes: ['records.changed'] },
      },
      {
        id: 'sub_capital_gradient',
        name: 'Capital Gradient Consumer',
        webhookUrl: rxMedia.url,
        signingSecret: rxMedia.secret,
        filter: { namespace: 'capital_gradient', eventTypes: ['beliefs.updated'] },
      },
      {
        id: 'sub_streamline',
        name: 'StreamLine Consumer',
        webhookUrl: rxStreamLine.url,
        signingSecret: rxStreamLine.secret,
        filter: { eventTypes: ['records.changed', 'beliefs.updated'] },
      },
    ]

    let subsCreated = 0
    for (const spec of subSpecs) {
      const res = await fetch(`${streamServer.baseUrl}/api/v1/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec),
      })
      if (res.ok) subsCreated += 1
    }

    // 2. Push schema records -> Bug Hunter & StreamLine receive signed deliveries; Media receives 0
    await fetch(`${streamServer.baseUrl}/api/v1/schemas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schemaId: 'bug_hunter_bounty_delta',
        name: 'Bug Hunter Delta',
        primaryKey: 'id',
        updatePolicy: 'upsert',
        jsonSchema: {
          type: 'object',
          required: ['id', 'project', 'max_bounty'],
          properties: {
            id: { type: 'string' },
            project: { type: 'string' },
            max_bounty: { type: 'number' },
          },
        },
      }),
    })

    const recRes = await fetch(
      `${streamServer.baseUrl}/api/v1/schemas/bug_hunter_bounty_delta/records`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          records: [{ id: 'cantina:rollup-01', project: 'ZK Rollup', max_bounty: 400000 }],
          sourceId: 'src_good',
          dispatchWebhooks: true,
        }),
      },
    )
    const recOk = recRes.ok

    // 3. Push belief -> Capital Gradient & StreamLine receive signed deliveries; Bug Hunter stays at 1
    const beliefRes = await fetch(`${streamServer.baseUrl}/api/v1/graph/beliefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'insert',
        namespace: 'capital_gradient',
        entityId: 'nvda',
        entityName: 'NVIDIA',
        relation: 'sec_10q_update',
        claimText: 'NVIDIA Q3 FY27 non-marketable equity securities reached $47.90B',
        dispatchWebhooks: true,
      }),
    })
    const beliefOk = beliefRes.ok

    const routingExact =
      subsCreated === 3 &&
      recOk &&
      beliefOk &&
      rxBugHunter.received.length === 1 &&
      rxBugHunter.received[0].eventType === 'records.changed' &&
      rxMedia.received.length === 1 &&
      rxMedia.received[0].eventType === 'beliefs.updated' &&
      rxStreamLine.received.length === 2

    const allSignedValid = [
      ...rxBugHunter.received,
      ...rxMedia.received,
      ...rxStreamLine.received,
    ].every(
      (d) =>
        d.signatureValid &&
        d.envelope.schema === WEBHOOK_ENVELOPE_SCHEMA &&
        typeof d.deliveryId === 'string' &&
        d.deliveryId.length > 0,
    )

    checks.push(
      makeCheck(
        'three_consumer_filtered_signed_webhook_fanout',
        routingExact && allSignedValid,
        `subs=${subsCreated}/3, deliveries(bugHunter=${rxBugHunter.received.length}, media=${rxMedia.received.length}, streamLine=${rxStreamLine.received.length}), allValidHmacV1=${allSignedValid}`,
        {
          bugHunterDeliveries: rxBugHunter.received.length,
          mediaDeliveries: rxMedia.received.length,
          streamLineDeliveries: rxStreamLine.received.length,
        },
      ),
    )

    // 4. Fail-closed security verification
    const sample = rxBugHunter.received[0]
    const tsNum = Number(sample.timestamp)
    const tamperedRejected = !verifyWebhookSignature({
      rawBody: sample.rawBody.replace('400000', '999999'),
      secret: rxBugHunter.secret,
      timestampSec: sample.timestamp,
      signature: sample.signature,
      nowSec: tsNum,
    })
    const wrongSecretRejected = !verifyWebhookSignature({
      rawBody: sample.rawBody,
      secret: 'whsec_wrong_secret',
      timestampSec: sample.timestamp,
      signature: sample.signature,
      nowSec: tsNum,
    })
    const staleTimestampRejected = !verifyWebhookSignature({
      rawBody: sample.rawBody,
      secret: rxBugHunter.secret,
      timestampSec: sample.timestamp,
      signature: sample.signature,
      nowSec: tsNum + 301,
    })
    const futureTimestampRejected = !verifyWebhookSignature({
      rawBody: sample.rawBody,
      secret: rxBugHunter.secret,
      timestampSec: sample.timestamp,
      signature: sample.signature,
      nowSec: tsNum - 301,
    })

    // Replay exact same signed webhook delivery to receiver -> consumer dedupes by deliveryId
    const replayRes = await fetch(rxBugHunter.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Stream-Signature': sample.signature,
        'X-Stream-Timestamp': sample.timestamp,
        'X-Stream-Delivery-Id': sample.deliveryId,
        'X-Stream-Event': sample.eventType,
      },
      body: sample.rawBody,
    })
    const replayJson = (await replayRes.json()) as { ok: boolean; duplicate: boolean }
    const duplicateDeduped =
      replayRes.ok &&
      replayJson.duplicate === true &&
      rxBugHunter.processedDeliveryIds.size === 1

    checks.push(
      makeCheck(
        'webhook_fail_closed_security_and_delivery_dedup',
        tamperedRejected &&
          wrongSecretRejected &&
          staleTimestampRejected &&
          futureTimestampRejected &&
          duplicateDeduped,
        `tamperedRejected=${tamperedRejected}, wrongSecretRejected=${wrongSecretRejected}, stale>300sRejected=${staleTimestampRejected}, future>300sRejected=${futureTimestampRejected}, duplicateDeliveryDeduped=${duplicateDeduped}`,
      ),
    )

    // 5. 10 rounds of L5 feedback (`src_good` vs `src_spam`) -> verify reputation & quarantine
    const goodActions = [
      'cite', 'save', 'cite', 'save', 'cite',
      'save', 'cite', 'save', 'cite', 'save',
    ] as const
    const spamActions = [
      'false_positive', 'quick_skip', 'false_positive', 'quick_skip', 'false_positive',
      'false_positive', 'quick_skip', 'false_positive', 'quick_skip', 'false_positive',
    ] as const

    for (let i = 0; i < 10; i++) {
      const rGood = await fetch(`${streamServer.baseUrl}/api/v1/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'src_good', signalId: `sig_g_${i}`, action: goodActions[i] }),
      })
      const rSpam = await fetch(`${streamServer.baseUrl}/api/v1/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'src_spam', signalId: `sig_s_${i}`, action: spamActions[i] }),
      })
      if (!rGood.ok || !rSpam.ok) {
        throw new Error(`Feedback round ${i} failed`)
      }
    }

    const healthRes = await fetch(`${streamServer.baseUrl}/api/v1/sources/health`)
    const healthJson = (await healthRes.json()) as {
      ok: boolean
      data: {
        sources: Array<{
          sourceId: string
          mean: number
          status: string
          currentPollMinutes: number
          totalFeedback: number
        }>
        metabolism: { pruneCandidates: string[] }
      }
    }
    const goodHealth = healthJson.data.sources.find((s) => s.sourceId === 'src_good')
    const spamHealth = healthJson.data.sources.find((s) => s.sourceId === 'src_spam')
    srcGoodMean = goodHealth ? Math.round(goodHealth.mean * 1000) / 1000 : 0
    srcSpamMean = spamHealth ? Math.round(spamHealth.mean * 1000) / 1000 : 0
    srcSpamStatus = spamHealth?.status ?? 'missing'

    const l5ReputationOk =
      Boolean(goodHealth) &&
      Boolean(spamHealth) &&
      goodHealth!.mean > spamHealth!.mean &&
      goodHealth!.status === 'active' &&
      (spamHealth!.status === 'quarantined' || spamHealth!.status === 'throttled') &&
      goodHealth!.currentPollMinutes < spamHealth!.currentPollMinutes &&
      healthJson.data.metabolism.pruneCandidates.includes('src_spam')

    checks.push(
      makeCheck(
        'l5_bayesian_reputation_and_dynamic_quarantine',
        l5ReputationOk,
        `src_good(mean=${srcGoodMean}, status=${goodHealth?.status}, poll=${goodHealth?.currentPollMinutes}m) vs src_spam(mean=${srcSpamMean}, status=${srcSpamStatus}, poll=${spamHealth?.currentPollMinutes}m, pruneCandidate=${healthJson.data.metabolism.pruneCandidates.includes('src_spam')})`,
        {
          srcGoodMean,
          srcSpamMean,
          srcGoodPollMinutes: goodHealth?.currentPollMinutes,
          srcSpamPollMinutes: spamHealth?.currentPollMinutes,
          srcSpamStatus,
        },
      ),
    )
  } finally {
    await Promise.all([
      rxBugHunter.close(),
      rxMedia.close(),
      rxStreamLine.close(),
      streamServer.close(),
    ])
  }

  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-5-middleware-flywheel',
    title: 'Multi-Consumer Middleware Flywheel (Webhooks + Security + L5)',
    consumer: 'Bug Hunter + 自媒体 + StreamLine',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      srcGoodMean,
      srcSpamMean,
      srcSpamStatus,
    },
  }
}
