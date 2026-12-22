# Stream M3-B — One-Way Subscriptions & Signed Webhook Push Engine

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m3b-webhooks`

## 1. Summary

Implements Stream M3 Track B under `src/webhooks/**`: a one-way subscription registry and
HMAC-signed incremental webhook delivery engine for downstream consumers (`StreamLine` L6,
Orca vertical bots, external agents).

- **Envelope + signing contract**: `stream.webhook.delivery.v1` JSON envelope with
  HMAC-SHA256 request signing and constant-time, replay-window-aware verification.
- **Subscription registry**: SQLite-backed CRUD over `webhook_subscriptions`, strict
  `http(s)` URL validation with an optional SSRF private-host guard, one-time raw signing
  secret disclosure, masked list/get views, and deterministic filter matching.
- **Delivery dispatcher**: filter fan-out, per-attempt signed HTTP POSTs, bounded retries
  with exponential backoff for network errors / 5xx / 429, permanent failures for other
  4xx, and a persisted delivery audit log.

No new npm dependencies were added (only `better-sqlite3` and Node built-ins `node:crypto`
/ `node:net`). No files outside `src/webhooks/**` and this change note were modified.

## 2. Envelope contract & HMAC signing (`src/webhooks/envelope.ts`)

- `WEBHOOK_ENVELOPE_SCHEMA = "stream.webhook.delivery.v1"`.
- `WebhookDeliveryEnvelope`: `schema`, `deliveryId`, `subscriptionId`, `deliveredAt`,
  `eventType` (`records.changed | beliefs.updated | blindspot.detected | signals.batch`),
  `items`, and optional `meta` (`schemaId?`, `sourceId?`, `namespace?`, `totalItems`).
- `signWebhookPayload(rawBody, secret, timestampSec)` computes
  `sha256=` + hex(HMAC-SHA256(secret, `${timestampSec}.${rawBody}`)).
- `verifyWebhookSignature({ rawBody, secret, timestampSec, signature, maxAgeSec = 300,
  nowSec? })` verifies with `crypto.timingSafeEqual` and rejects timestamps outside
  `|nowSec - timestampSec| <= maxAgeSec`. It never throws on malformed input, so `StreamLine`
  L6 can call it directly on incoming requests.

## 3. SQLite schema & subscription store

### Schema (`src/webhooks/sqlite-schema.ts`)

`bootstrapWebhookSchema(db)` applies idempotent DDL (`CREATE TABLE / INDEX IF NOT EXISTS`):

| Table | Purpose | Key columns |
|---|---|---|
| `webhook_subscriptions` | Consumer subscription registry | `id`, `name`, `webhook_url`, `signing_secret`, `enabled`, `filter_json`, `created_at`, `updated_at` |
| `webhook_deliveries` | Delivery audit log | `delivery_id`, `subscription_id`, `event_type`, `status` (`pending`/`delivered`/`failed`/`retrying`), `attempts`, `http_status`, `last_error`, `payload_json`, `created_at`, `delivered_at` |

Indexes: `webhook_subscriptions(enabled)`, `webhook_deliveries(subscription_id, created_at)`,
and `webhook_deliveries(status)`.

### Store (`src/webhooks/subscription-store.ts`)

- `WebhookSubscriptionStore(db, { allowPrivateHosts?, now?, generateId?, generateSecret? })`.
- `validateWebhookUrl` / `isPrivateHostname`: accepts only `http://` / `https://`, rejects
  embedded credentials, and unless `allowPrivateHosts: true` blocks loopback, RFC1918,
  link-local, CGNAT, multicast/reserved IPv4/IPv6 (including IPv4-mapped IPv6), `localhost`,
  `.local`, `.internal`, and single-label hosts. Numeric IPv4 forms are normalized by the
  WHATWG URL parser before the check.
- `createSubscription(spec)` generates a `whsec_<base64url>` secret when none is supplied and
  is the only call that returns the raw secret. `listSubscriptions()` / `getSubscription(id)` /
  `updateSubscription(id, patch)` return masked views (`whsec_****abcd`).
  Internal engine accessors (`getRawSubscription`, `listRawSubscriptions`) expose raw secrets
  only to the dispatcher.
- `deleteSubscription(id)` removes the subscription row while preserving delivery audit rows.
- `normalizeWebhookFilter` validates/trims/dedupes filters:
  `schemaId?`, `sourceIds?`, `namespace?`, `campTags?`, `eventTypes?`,
  `minBridgingMultiplier?`, `blindspotOnly?`.
- `matchesFilter(subscription, candidate)` (also `matchesWebhookFilter` and the store method)
  is a pure AND-combination matcher over `eventType`, `schemaId`, `sourceId`, `namespace`,
  `campTag`, inclusive `bridgingMultiplier >= minBridgingMultiplier`, and strict
  `blindspotOnly`. Empty arrays are treated as unrestricted.

## 4. Delivery dispatcher (`src/webhooks/dispatcher.ts`)

- `WebhookDispatcher(store, { fetch?, maxAttempts = 3, baseBackoffMs = 100, timeoutMs = 10000,
  now?, sleep?, generateDeliveryId? })`.
- `dispatchEvent({ eventType, items, schemaId?, sourceId?, namespace?, campTag?,
  bridgingMultiplier?, isBlindspot? })`:
  - validates the event type and items, selects enabled subscriptions whose filter matches,
    and builds one `stream.webhook.delivery.v1` envelope per subscription with a unique
    `dlv_...` idempotency key;
  - posts JSON with headers `Content-Type: application/json`, `X-Stream-Signature`,
    `X-Stream-Timestamp`, `X-Stream-Delivery-Id`, and `X-Stream-Event`;
  - enforces `timeoutMs` via `AbortSignal.timeout`;
  - retries network errors, HTTP 5xx, and 429 up to `maxAttempts` with exponential backoff
    (`baseBackoffMs * 2^(attempt-1)`, capped at 30 s), never retrying other 4xx statuses;
  - persists `pending` → `retrying` → `delivered` / `failed` state, `attempts`, `httpStatus`,
    `lastError`, and `deliveredAt` in `webhook_deliveries`;
  - returns `{ eventType, matched, deliveries }`.
- `listDeliveries(subscriptionId?, { status?, limit? })` (also accepts options as the first
  argument) returns newest-first audit records with parsed `payload` alongside `payloadJson`.

## 5. Verification

- `pnpm typecheck` — 0 errors.
- `pnpm exec vitest run src/webhooks/` — 43 tests passing across:
  - `envelope.test.ts`: schema/event constants, deterministic HMAC, sign/verify round-trip,
    tampered body rejection, wrong-secret rejection, malformed signatures, past/future replay
    window boundaries, malformed timestamp handling, invalid sign inputs;
  - `subscription-store.test.ts`: CRUD, one-time raw secret + masked list/get, validation of
    malformed input, URL scheme/credential rejection, SSRF private-host matrix plus
    `allowPrivateHosts: true`, filter normalization/matching matrix across all dimensions,
    and enabled-only listing;
  - `dispatcher.test.ts`: end-to-end headers + signature verification, 503 retry → success on
    attempt 2, 429 backoff, 400/410 permanent no-retry, network error exhaustion and recovery,
    filter/disabled skips, multi-subscription fan-out, timeout handling, minimal response
    compatibility, input validation, and delivery log ordering/limits.
