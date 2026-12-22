# Stream M2-B — L3 Dual-Engine Structured Storage

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m2b-dual-storage`

## 1. Summary

Implements the L3 dual-engine structured storage layer from
`docs/design/stream-data-middleware.md` §4 under `src/knowledge/**`:

- **Mode A (default) — Graphiti-style bi-temporal knowledge graph**: `BeliefGraphStore`
  over `knowledge_beliefs`, isomorphic with `StreamLine` / `brain-wiki` `intel_beliefs`
  (`valid_from` / `valid_to` / `recorded_at` / `last_verified_at` / `superseded_by` /
  `lifecycle`, three-tier forgetting curve, and non-destructive supersede chains).
- **Mode B (on demand) — user custom JSON Schema engine**: `CustomSchemaStore` over
  `knowledge_schemas` + `knowledge_records`, with dependency-free JSON Schema subset
  validation, canonical SHA-256 data hashing, `upsert | append | versioned` update policies,
  safe filtering/sorting, and incremental `since` diff queries.
- **Unified facade**: `KnowledgeMiddlewareStore(db)` combining both engines with an
  `ingestToSchemaOrGraph(...)` router.

No new npm dependencies were added (only `better-sqlite3`, `node:crypto`, and existing
repo tooling are used). No files outside `src/knowledge/**` and this change note were
modified.

## 2. SQLite schema (`src/knowledge/sqlite-schema.ts`)

`bootstrapKnowledgeSchema(db)` applies idempotent DDL (`CREATE TABLE / INDEX IF NOT EXISTS`)
to any `better-sqlite3` `Database`:

| Table | Purpose | Key columns |
|---|---|---|
| `knowledge_beliefs` | Mode A bi-temporal graph nodes / claims | `id`, `namespace`, `entity_id`, `entity_name`, `relation`, `claim_text`, `tier`, `half_life_days`, `base_weight`, `confidence`, `reuse_count`, `lifecycle`, `valid_from`, `valid_to`, `recorded_at`, `last_verified_at`, `superseded_by`, `source_signal_ids`, `camp_tag`, `metadata_json` |
| `knowledge_schemas` | Mode B JSON Schema registry | `schema_id`, `name`, `description`, `version`, `primary_key`, `dedup_key`, `update_policy`, `json_schema_json`, `created_at`, `updated_at` |
| `knowledge_records` | Mode B structured rows | `row_id`, `schema_id`, `record_key`, `version`, `is_latest`, `data_json`, `data_hash`, `source_id`, `signal_id`, `observed_at`, `updated_at`, `deleted_at` |

Indexes: `knowledge_beliefs(namespace, entity_id, lifecycle)`,
`knowledge_beliefs(lifecycle, valid_to)`, `knowledge_beliefs(entity_name)`,
`knowledge_records(schema_id, record_key, is_latest)`, and
`knowledge_records(schema_id, updated_at)`.

## 3. Mode A — bi-temporal belief graph

### Formula (`src/knowledge/belief-formula.ts`)

- `TIER_DEFAULTS`: `ephemeral` (half-life 3d), `tactical` (60d), `structural` (365d).
- `computeActivation({ baseWeight, confidence, reuseCount, halfLifeDays, ageDays })`:
  `baseWeight × confidence × 2^(-ageDays / halfLifeDays) × (1 + min(reuseCount × 0.05, 0.5))`.
- `classifyLifecycle(...)`:
  - preserves terminal `superseded` / `retracted`;
  - `activation < 0.10` or `ageDays >= halfLifeDays × 3.5` → `archived`;
  - `activation < 0.25` or `ageDays >= halfLifeDays × 2.0` → `stale`;
  - otherwise `active`.

### Store (`src/knowledge/belief-store.ts`)

- `insert(input)` — inserts a belief using `TIER_DEFAULTS` for the tier and sensible defaults
  (`namespace='default'`, `relation='claim'`, `confidence=0.7`, `base_weight=1.0`).
- `get(id)` — fetch by ID (`null` when absent).
- `reinforce(id, { verifiedAt?, signalId?, boostConfidence? })` — increments `reuse_count`,
  updates `last_verified_at`, appends `signalId` deduplicated, boosts confidence (clamped to 1),
  and reactivates `stale → active`.
- `applySupersede({ oldId, next, validAt })` — **single SQLite transaction**: inserts the
  replacement belief (inheriting namespace/entity/relation/tier when omitted), isolates the
  previous belief with `valid_to = validAt`, `superseded_by = next.id`, `lifecycle = 'superseded'`.
  History is never deleted; failure rolls back both writes.
- `runDecay(nowIso)` — scans `active` / `stale` rows, ages from `last_verified_at` (fallback
  `recorded_at`), and persists lifecycle transitions with counts
  (`evaluated`, `active`, `stale`, `archived`, `transitioned`, `toStale`, `toArchived`,
  `transitions`).
- `queryGraph({ namespace?, entityId?, entityQuery?, campTag?, asOfValidAt?, asOfRecordedAt?,
  includeSuperseded?, minActivation?, nowIso?, limit? })` — supports event-time travel
  (`valid_from <= t < valid_to`) and ingestion-time travel (`recorded_at <= t`). By default
  excludes `superseded` / `archived` / `retracted` rows; temporal queries surface the row that
  was valid/known at the requested instant.
- `renderForInjection(beliefs)` — clean Markdown bullets containing entity, relation, claim,
  confidence, valid-from date and optional camp tag. Internal IDs (`id`, `entity_id`,
  `superseded_by`, source signal IDs) are never rendered.

## 4. Mode B — custom JSON Schema engine

### Validator (`src/knowledge/schema-validator.ts`)

- Dependency-free JSON Schema subset: `type` (`object | string | number | integer | boolean |
  array | null`, or array of types), `required`, `properties`, `additionalProperties`
  (boolean or nested schema), `enum`, `minimum` / `maximum`, `minLength` / `maxLength`,
  `items`, `minItems` / `maxItems`.
- `validateJsonSchema(schema, value)` returns `{ valid, errors }` where each error carries
  `path` (alias `field`), `keyword`, and `message`.
- `validateSchemaDefinition(schema)` validates registered schema definitions.
- `SchemaValidationError` wraps field-level issues (`errors` / `issues`) when
  `registerSchema` or `writeRecords` rejects input.

### Store (`src/knowledge/record-store.ts`)

- `registerSchema(spec)` — validates schema id/name/primaryKey/updatePolicy and the JSON Schema
  definition; creates version 1 or bumps `version` on a real definition change. Identical
  re-registration is idempotent and does not bump the version.
- `getSchema(schemaId)` / `listSchemas()`.
- `writeRecords(schemaId, records, { sourceId?, signalId?, observedAt? })`:
  - validates every record before touching SQLite (atomic batch rejection with field errors);
  - extracts `record_key` from `primary_key` (falling back to `dedup_key`);
  - computes canonical sorted-key JSON SHA-256 `data_hash` so key reordering is a no-op;
  - `upsert`: updates in place only when hash changes (bumps `updated_at`), returns
    `{ inserted, updated, unchanged, skipped, versioned, rows }`;
  - `append`: always inserts a new row unless `dedup_key + data_hash` is an exact duplicate;
  - `versioned`: marks previous rows `is_latest = 0` and inserts `version + 1` with
    `is_latest = 1` inside a transaction, only when the hash changed.
- `queryRecords(schemaId, { where?, sortBy?, sortDir?, since?, includeHistory?, limit?,
  offset? })`:
  - safe JS evaluation over parsed JSON for `eq`/`ne`/`gte`/`lte`/`gt`/`lt`/`contains`/`in`/
    `nin` filters (field names are data, never SQL);
  - parameterized `schema_id` / `since` SQL (`updated_at > ?`), default latest-only view,
    optional history, sorting, limit/offset.

## 5. Unified facade (`src/knowledge/index.ts`)

`KnowledgeMiddlewareStore(db)` exposes `beliefs: BeliefGraphStore` and
`schemas: CustomSchemaStore`, re-exports both engines, and provides
`ingestToSchemaOrGraph(...)` routing to Mode B when `targetSchema` names a registered schema
and to Mode A otherwise (`'graphiti'` / default).

## 6. Verification

- `pnpm typecheck` — 0 errors.
- `pnpm exec vitest run src/knowledge/` — 25 tests passing across
  `belief-store.test.ts` and `record-store.test.ts`, covering:
  - bi-temporal supersede transaction + rollback, `asOfValidAt` / `asOfRecordedAt` time travel;
  - 3-tier decay across 0d → 1300d, stale reactivation, reinforcement, ID-free rendering;
  - schema registration/version bump, field-level validation failures, canonical key-reorder
    no-ops, `upsert` / `append` / `versioned` history preservation, filtering/sorting/`since`
    incremental diffs, and SQL-injection-safe field names;
  - facade routing to both engines.
