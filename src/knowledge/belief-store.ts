import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  ACTIVATION_STALE_THRESHOLD,
  TIER_DEFAULTS,
  classifyLifecycle,
  computeActivation,
  type BeliefLifecycle,
  type BeliefTier,
} from './belief-formula.ts'
import { detectHistoryIntent } from './history-intent.ts'
import { bootstrapKnowledgeSchema } from './sqlite-schema.ts'

const DAY_MS = 24 * 60 * 60 * 1000

export interface Belief {
  id: string
  namespace: string
  entityId: string
  entityName: string
  relation: string
  claimText: string
  tier: BeliefTier
  halfLifeDays: number
  baseWeight: number
  confidence: number
  reuseCount: number
  lifecycle: BeliefLifecycle
  validFrom: string
  validTo: string | null
  /** Date/timestamp of the session/document in which this belief was recorded/discussed. */
  sessionDate: string | null
  /** Date/timestamp when the underlying event actually occurred (distinct from `sessionDate`). */
  eventDate: string | null
  recordedAt: string
  lastVerifiedAt: string
  supersededBy: string | null
  sourceSignalIds: string[]
  campTag: string | null
  metadata: Record<string, unknown>
}

export interface BeliefInsertInput {
  id?: string
  namespace?: string
  entityId: string
  entityName: string
  relation?: string
  claimText: string
  tier?: BeliefTier
  halfLifeDays?: number
  baseWeight?: number
  confidence?: number
  reuseCount?: number
  lifecycle?: BeliefLifecycle
  validFrom?: string
  validTo?: string | null
  sessionDate?: string | null
  eventDate?: string | null
  recordedAt?: string
  lastVerifiedAt?: string
  supersededBy?: string | null
  sourceSignalIds?: string[]
  campTag?: string | null
  metadata?: Record<string, unknown>
}

/** Replacement belief for `applySupersede`; entity/namespace/tier are inherited from the old
 *  belief when omitted. */
export type SupersedeReplacementInput = Partial<BeliefInsertInput> & Pick<BeliefInsertInput, 'claimText'>

export interface SupersedeInput {
  oldId: string
  next: SupersedeReplacementInput
  validAt: string
}

export interface SupersedeResult {
  old: Belief
  /** Alias kept for callers that name the invalidated row `previous`. */
  previous: Belief
  next: Belief
}

export interface ReinforceOptions {
  verifiedAt?: string
  signalId?: string
  /** Optional camp tag backfilled when the existing belief has NULL camp_tag (or updated when non-null). */
  campTag?: string | null
  /** Confidence delta to add (clamped to 1); `true` adds the default 0.05. */
  boostConfidence?: number | boolean
}

export interface DecayTransition {
  id: string
  from: BeliefLifecycle
  to: BeliefLifecycle
}

export interface DecayResult {
  evaluated: number
  active: number
  stale: number
  archived: number
  transitioned: number
  toStale: number
  toArchived: number
  transitions: DecayTransition[]
}

export interface QueryGraphOptions {
  namespace?: string
  entityId?: string
  entityQuery?: string
  campTag?: string
  /** Event-time travel: what was valid at this instant? */
  asOfValidAt?: string
  /** Ingestion-time travel: what did we know at this instant? */
  asOfRecordedAt?: string
  includeSuperseded?: boolean
  /** Natural-language query used for automatic historical-intent routing. */
  query?: string
  /**
   * Explicitly include (`true`) or suppress (`false`) historical/superseded timeline routing.
   * When omitted, auto-enabled if `detectHistoryIntent(query).isHistorical` is true.
   */
  includeHistory?: boolean
  includeArchived?: boolean
  includeRetracted?: boolean
  minActivation?: number
  nowIso?: string
  limit?: number
}

export interface QueryGraphMetadata {
  historyRoutingApplied: boolean
  matchedTriggers: string[]
  includeSuperseded: boolean
}

export type QueryGraphResult = Belief[] & {
  readonly historyRoutingApplied?: boolean
  readonly metadata?: QueryGraphMetadata
}

export interface RenderForInjectionOptions {
  /** Force timeline rendering (`true`) or standard active rendering (`false`). Auto-detected when omitted. */
  historyMode?: boolean
}

interface BeliefRow {
  id: string
  namespace: string
  entity_id: string
  entity_name: string
  relation: string
  claim_text: string
  tier: BeliefTier
  half_life_days: number
  base_weight: number
  confidence: number
  reuse_count: number
  lifecycle: BeliefLifecycle
  valid_from: string
  valid_to: string | null
  session_date?: string | null
  event_date?: string | null
  recorded_at: string
  last_verified_at: string
  superseded_by: string | null
  source_signal_ids: string
  camp_tag: string | null
  metadata_json: string
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    // fall through to empty
  }
  return []
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // fall through to empty
  }
  return {}
}

function mapRow(row: BeliefRow): Belief {
  return {
    id: row.id,
    namespace: row.namespace,
    entityId: row.entity_id,
    entityName: row.entity_name,
    relation: row.relation,
    claimText: row.claim_text,
    tier: row.tier,
    halfLifeDays: row.half_life_days,
    baseWeight: row.base_weight,
    confidence: row.confidence,
    reuseCount: row.reuse_count,
    lifecycle: row.lifecycle,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    sessionDate: row.session_date ?? null,
    eventDate: row.event_date ?? null,
    recordedAt: row.recorded_at,
    lastVerifiedAt: row.last_verified_at,
    supersededBy: row.superseded_by,
    sourceSignalIds: safeJsonArray(row.source_signal_ids),
    campTag: row.camp_tag,
    metadata: safeJsonObject(row.metadata_json),
  }
}

function ageDaysBetween(nowMs: number, iso: string): number {
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return 0
  return Math.max(0, (nowMs - then) / DAY_MS)
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/** Max activation bump applied by `reinforce` when `boostConfidence === true`. */
export const DEFAULT_CONFIDENCE_BOOST = 0.05

/** Clamp public activation floor so callers can request "at least `minActivation`". */
export const DEFAULT_STALE_THRESHOLD = ACTIVATION_STALE_THRESHOLD

export class BeliefGraphStore {
  readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
    bootstrapKnowledgeSchema(db)
  }

  insert(input: BeliefInsertInput): Belief {
    return this.insertInternal(input)
  }

  /**
   * Insert or update a belief by `id`. On conflict, increments `reuse_count`, refreshes
   * `last_verified_at` / `confidence` / `source_signal_ids` / `metadata_json`, and backfills
   * `camp_tag = COALESCE(excluded.camp_tag, knowledge_beliefs.camp_tag)` so re-verified
   * beliefs inherit newly mapped camp tags instead of remaining NULL.
   */
  upsert(input: BeliefInsertInput): Belief {
    const now = new Date().toISOString()
    const tier: BeliefTier = input.tier ?? 'tactical'
    const halfLifeDays = input.halfLifeDays ?? TIER_DEFAULTS[tier].halfLifeDays
    const recordedAt = input.recordedAt ?? now
    const validFrom = input.validFrom ?? recordedAt
    const lastVerifiedAt = input.lastVerifiedAt ?? recordedAt
    const id = input.id ?? randomUUID()
    const existing = this.get(id)
    const mergedSignalIds = [
      ...new Set([...(existing?.sourceSignalIds ?? []), ...(input.sourceSignalIds ?? [])]),
    ]
    const mergedMetadata = existing
      ? { ...existing.metadata, ...(input.metadata ?? {}) }
      : (input.metadata ?? {})

    this.db
      .prepare(
        `INSERT INTO knowledge_beliefs (
          id, namespace, entity_id, entity_name, relation, claim_text, tier, half_life_days,
          base_weight, confidence, reuse_count, lifecycle, valid_from, valid_to, session_date,
          event_date, recorded_at, last_verified_at, superseded_by, source_signal_ids, camp_tag,
          metadata_json
        ) VALUES (
          @id, @namespace, @entityId, @entityName, @relation, @claimText, @tier, @halfLifeDays,
          @baseWeight, @confidence, @reuseCount, @lifecycle, @validFrom, @validTo, @sessionDate,
          @eventDate, @recordedAt, @lastVerifiedAt, @supersededBy, @sourceSignalIds, @campTag,
          @metadataJson
        )
        ON CONFLICT(id) DO UPDATE SET
          reuse_count = knowledge_beliefs.reuse_count + 1,
          last_verified_at = excluded.last_verified_at,
          confidence = MAX(knowledge_beliefs.confidence, excluded.confidence),
          lifecycle = CASE WHEN knowledge_beliefs.lifecycle = 'stale' THEN 'active' ELSE knowledge_beliefs.lifecycle END,
          source_signal_ids = excluded.source_signal_ids,
          camp_tag = COALESCE(excluded.camp_tag, knowledge_beliefs.camp_tag),
          metadata_json = excluded.metadata_json`,
      )
      .run({
        id,
        namespace: input.namespace ?? 'default',
        entityId: input.entityId,
        entityName: input.entityName,
        relation: input.relation ?? 'claim',
        claimText: input.claimText,
        tier,
        halfLifeDays,
        baseWeight: input.baseWeight ?? 1.0,
        confidence: input.confidence ?? 0.7,
        reuseCount: input.reuseCount ?? 0,
        lifecycle: input.lifecycle ?? 'active',
        validFrom,
        validTo: input.validTo ?? null,
        sessionDate: input.sessionDate ?? null,
        eventDate: input.eventDate ?? null,
        recordedAt,
        lastVerifiedAt,
        supersededBy: input.supersededBy ?? null,
        sourceSignalIds: JSON.stringify(mergedSignalIds),
        campTag: input.campTag ?? null,
        metadataJson: JSON.stringify(mergedMetadata),
      })
    return this.get(id)!
  }

  /** Alias for `upsert` matching L3 storage naming conventions. */
  upsertBelief(input: BeliefInsertInput): Belief {
    return this.upsert(input)
  }

  private insertInternal(input: BeliefInsertInput): Belief {
    const now = new Date().toISOString()
    const tier: BeliefTier = input.tier ?? 'tactical'
    const halfLifeDays = input.halfLifeDays ?? TIER_DEFAULTS[tier].halfLifeDays
    const recordedAt = input.recordedAt ?? now
    const validFrom = input.validFrom ?? recordedAt
    const lastVerifiedAt = input.lastVerifiedAt ?? recordedAt
    const id = input.id ?? randomUUID()
    const sourceSignalIds = [...new Set(input.sourceSignalIds ?? [])]
    const belief: Belief = {
      id,
      namespace: input.namespace ?? 'default',
      entityId: input.entityId,
      entityName: input.entityName,
      relation: input.relation ?? 'claim',
      claimText: input.claimText,
      tier,
      halfLifeDays,
      baseWeight: input.baseWeight ?? 1.0,
      confidence: input.confidence ?? 0.7,
      reuseCount: input.reuseCount ?? 0,
      lifecycle: input.lifecycle ?? 'active',
      validFrom,
      validTo: input.validTo ?? null,
      sessionDate: input.sessionDate ?? null,
      eventDate: input.eventDate ?? null,
      recordedAt,
      lastVerifiedAt,
      supersededBy: input.supersededBy ?? null,
      sourceSignalIds,
      campTag: input.campTag ?? null,
      metadata: input.metadata ?? {},
    }
    this.db
      .prepare(
        `INSERT INTO knowledge_beliefs (
          id, namespace, entity_id, entity_name, relation, claim_text, tier, half_life_days,
          base_weight, confidence, reuse_count, lifecycle, valid_from, valid_to, session_date,
          event_date, recorded_at, last_verified_at, superseded_by, source_signal_ids, camp_tag,
          metadata_json
        ) VALUES (
          @id, @namespace, @entityId, @entityName, @relation, @claimText, @tier, @halfLifeDays,
          @baseWeight, @confidence, @reuseCount, @lifecycle, @validFrom, @validTo, @sessionDate,
          @eventDate, @recordedAt, @lastVerifiedAt, @supersededBy, @sourceSignalIds, @campTag,
          @metadataJson
        )`,
      )
      .run({
        id: belief.id,
        namespace: belief.namespace,
        entityId: belief.entityId,
        entityName: belief.entityName,
        relation: belief.relation,
        claimText: belief.claimText,
        tier: belief.tier,
        halfLifeDays: belief.halfLifeDays,
        baseWeight: belief.baseWeight,
        confidence: belief.confidence,
        reuseCount: belief.reuseCount,
        lifecycle: belief.lifecycle,
        validFrom: belief.validFrom,
        validTo: belief.validTo,
        sessionDate: belief.sessionDate,
        eventDate: belief.eventDate,
        recordedAt: belief.recordedAt,
        lastVerifiedAt: belief.lastVerifiedAt,
        supersededBy: belief.supersededBy,
        sourceSignalIds: JSON.stringify(belief.sourceSignalIds),
        campTag: belief.campTag,
        metadataJson: JSON.stringify(belief.metadata),
      })
    return belief
  }

  get(id: string): Belief | null {
    const row = this.db.prepare('SELECT * FROM knowledge_beliefs WHERE id = ?').get(id) as
      | BeliefRow
      | undefined
    return row ? mapRow(row) : null
  }

  reinforce(id: string, opts: ReinforceOptions = {}): Belief | null {
    const existing = this.get(id)
    if (!existing) return null
    const verifiedAt = opts.verifiedAt ?? new Date().toISOString()
    const signalIds = [...existing.sourceSignalIds]
    if (opts.signalId && !signalIds.includes(opts.signalId)) signalIds.push(opts.signalId)
    const boost =
      typeof opts.boostConfidence === 'number'
        ? opts.boostConfidence
        : opts.boostConfidence === true
          ? DEFAULT_CONFIDENCE_BOOST
          : 0
    const confidence = Math.min(1, Math.max(0, existing.confidence + boost))
    const lifecycle: BeliefLifecycle = existing.lifecycle === 'stale' ? 'active' : existing.lifecycle
    const nextCampTag = opts.campTag !== undefined && opts.campTag !== null ? opts.campTag : null
    this.db
      .prepare(
        `UPDATE knowledge_beliefs
            SET reuse_count = reuse_count + 1,
                last_verified_at = @verifiedAt,
                confidence = @confidence,
                lifecycle = @lifecycle,
                source_signal_ids = @sourceSignalIds,
                camp_tag = COALESCE(@campTag, camp_tag)
          WHERE id = @id`,
      )
      .run({
        id,
        verifiedAt,
        confidence,
        lifecycle,
        sourceSignalIds: JSON.stringify(signalIds),
        campTag: nextCampTag,
      })
    return this.get(id)
  }

  /** Mark an existing belief as superseded by another already-inserted belief. */
  markSuperseded(oldId: string, supersededById: string, validTo: string): Belief | null {
    const existing = this.get(oldId)
    if (!existing) return null
    this.db
      .prepare(
        `UPDATE knowledge_beliefs
            SET valid_to = @validTo,
                superseded_by = @supersededById,
                lifecycle = 'superseded'
          WHERE id = @oldId`,
      )
      .run({ oldId, supersededById, validTo })
    return this.get(oldId)
  }

  /** Shallow-merge fields into a belief's `metadata_json`. */
  updateMetadata(id: string, patch: Record<string, unknown>): Belief | null {
    const existing = this.get(id)
    if (!existing) return null
    const merged = { ...existing.metadata, ...patch }
    this.db
      .prepare(`UPDATE knowledge_beliefs SET metadata_json = @metadataJson WHERE id = @id`)
      .run({ id, metadataJson: JSON.stringify(merged) })
    return this.get(id)
  }

  applySupersede({ oldId, next, validAt }: SupersedeInput): SupersedeResult {
    const run = this.db.transaction((): SupersedeResult => {
      const old = this.get(oldId)
      if (!old) throw new Error(`Belief not found: ${oldId}`)
      const tier = next.tier ?? old.tier
      const halfLifeDays =
        next.halfLifeDays ??
        (next.tier !== undefined ? TIER_DEFAULTS[tier].halfLifeDays : old.halfLifeDays)
      const replacement = this.insertInternal({
        ...next,
        namespace: next.namespace ?? old.namespace,
        entityId: next.entityId ?? old.entityId,
        entityName: next.entityName ?? old.entityName,
        relation: next.relation ?? old.relation,
        tier,
        halfLifeDays,
        lifecycle: next.lifecycle ?? 'active',
        validFrom: next.validFrom ?? validAt,
        recordedAt: next.recordedAt ?? new Date().toISOString(),
      })
      this.db
        .prepare(
          `UPDATE knowledge_beliefs
              SET valid_to = @validAt,
                  superseded_by = @nextId,
                  lifecycle = 'superseded'
            WHERE id = @oldId`,
        )
        .run({ validAt, nextId: replacement.id, oldId })
      const updatedOld = this.get(oldId)
      if (!updatedOld) throw new Error(`Belief vanished during supersede: ${oldId}`)
      return { old: updatedOld, previous: updatedOld, next: replacement }
    })
    return run()
  }

  runDecay(nowIso: string = new Date().toISOString()): DecayResult {
    const nowMs = Date.parse(nowIso)
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_beliefs WHERE lifecycle IN ('active','stale')`)
      .all() as BeliefRow[]
    const update = this.db.prepare('UPDATE knowledge_beliefs SET lifecycle = ? WHERE id = ?')
    const transitions: DecayTransition[] = []
    let active = 0
    let stale = 0
    let archived = 0
    let toStale = 0
    let toArchived = 0
    const apply = this.db.transaction(() => {
      for (const row of rows) {
        const belief = mapRow(row)
        const ageDays = ageDaysBetween(effectiveNowMs, belief.lastVerifiedAt || belief.recordedAt)
        const activation = computeActivation({
          baseWeight: belief.baseWeight,
          confidence: belief.confidence,
          reuseCount: belief.reuseCount,
          halfLifeDays: belief.halfLifeDays,
          ageDays,
        })
        const nextLifecycle = classifyLifecycle({
          activation,
          ageDays,
          halfLifeDays: belief.halfLifeDays,
          currentLifecycle: belief.lifecycle,
        })
        if (nextLifecycle !== belief.lifecycle) {
          update.run(nextLifecycle, belief.id)
          transitions.push({ id: belief.id, from: belief.lifecycle, to: nextLifecycle })
          if (nextLifecycle === 'stale') toStale += 1
          if (nextLifecycle === 'archived') toArchived += 1
        }
        if (nextLifecycle === 'active') active += 1
        else if (nextLifecycle === 'stale') stale += 1
        else if (nextLifecycle === 'archived') archived += 1
      }
    })
    apply()
    return {
      evaluated: rows.length,
      active,
      stale,
      archived,
      transitioned: transitions.length,
      toStale,
      toArchived,
      transitions,
    }
  }

  queryGraphWithMetadata(opts: QueryGraphOptions = {}): {
    beliefs: QueryGraphResult
    metadata: QueryGraphMetadata
  } {
    const clauses: string[] = []
    const params: unknown[] = []

    const intent =
      opts.query !== undefined
        ? detectHistoryIntent(opts.query)
        : { isHistorical: false, matchedTriggers: [] }
    const historyRoutingApplied =
      opts.includeHistory === true || (opts.includeHistory !== false && intent.isHistorical)
    const effectiveIncludeSuperseded = opts.includeSuperseded === true || historyRoutingApplied

    if (opts.namespace !== undefined) {
      clauses.push('namespace = ?')
      params.push(opts.namespace)
    }
    if (opts.entityId !== undefined) {
      clauses.push('entity_id = ?')
      params.push(opts.entityId)
    }
    if (opts.entityQuery !== undefined) {
      clauses.push(`LOWER(entity_name) LIKE ? ESCAPE '\\'`)
      params.push(`%${escapeLike(opts.entityQuery.toLowerCase())}%`)
    }
    if (opts.campTag !== undefined) {
      clauses.push('camp_tag = ?')
      params.push(opts.campTag)
    }
    if (opts.asOfValidAt !== undefined) {
      clauses.push('valid_from <= ?')
      params.push(opts.asOfValidAt)
      clauses.push('(valid_to IS NULL OR valid_to > ?)')
      params.push(opts.asOfValidAt)
    }
    if (opts.asOfRecordedAt !== undefined) {
      clauses.push('recorded_at <= ?')
      params.push(opts.asOfRecordedAt)
    }

    const includeAll = opts.includeSuperseded === true
    const hasTemporal = opts.asOfValidAt !== undefined || opts.asOfRecordedAt !== undefined
    if (!includeAll) {
      if (historyRoutingApplied) {
        const allowed: string[] = ['active', 'stale', 'superseded']
        if (opts.includeArchived) allowed.push('archived')
        if (opts.includeRetracted) allowed.push('retracted')
        clauses.push(`lifecycle IN (${allowed.map(() => '?').join(',')})`)
        params.push(...allowed)
      } else if (hasTemporal) {
        // Time travel needs the historically valid superseded row. Archived/retracted stay
        // hidden unless explicitly requested; retracted is also excluded from historical views.
        const allowed: string[] = ['active', 'stale', 'superseded']
        if (opts.includeArchived) allowed.push('archived')
        if (opts.includeRetracted) allowed.push('retracted')
        clauses.push(`lifecycle IN (${allowed.map(() => '?').join(',')})`)
        params.push(...allowed)
        if (opts.asOfRecordedAt !== undefined && opts.asOfValidAt === undefined) {
          // When only transaction time is pinned, a superseded row is part of history only if it
          // had not yet been invalidated at that moment.
          clauses.push(`(lifecycle != 'superseded' OR valid_to IS NULL OR valid_to > ?)`)
          params.push(opts.asOfRecordedAt)
        }
      } else {
        const allowed: string[] = ['active', 'stale']
        if (opts.includeArchived) allowed.push('archived')
        if (opts.includeRetracted) allowed.push('retracted')
        clauses.push(`lifecycle IN (${allowed.map(() => '?').join(',')})`)
        params.push(...allowed)
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT * FROM knowledge_beliefs ${where}
         ORDER BY last_verified_at DESC, recorded_at DESC, id ASC`,
      )
      .all(...params) as BeliefRow[]

    const nowMs = Date.parse(opts.nowIso ?? new Date().toISOString())
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
    const scored = rows.map((row, index) => {
      const belief = mapRow(row)
      const ageDays = ageDaysBetween(effectiveNowMs, belief.lastVerifiedAt || belief.recordedAt)
      const activation = computeActivation({
        baseWeight: belief.baseWeight,
        confidence: belief.confidence,
        reuseCount: belief.reuseCount,
        halfLifeDays: belief.halfLifeDays,
        ageDays,
      })
      return { belief, activation, index }
    })

    const filtered =
      opts.minActivation === undefined
        ? scored
        : scored.filter((entry) => entry.activation >= (opts.minActivation as number))

    filtered.sort((a, b) => {
      if (b.activation !== a.activation) return b.activation - a.activation
      return a.index - b.index
    })

    const limited =
      opts.limit !== undefined && opts.limit >= 0 ? filtered.slice(0, opts.limit) : filtered
    const metadata: QueryGraphMetadata = {
      historyRoutingApplied,
      matchedTriggers: intent.matchedTriggers,
      includeSuperseded: effectiveIncludeSuperseded,
    }
    const beliefs = limited.map((entry) => entry.belief) as QueryGraphResult
    // Attach non-enumerable metadata so array equality/JSON serialization stays 100% backward-compatible.
    Object.defineProperties(beliefs, {
      historyRoutingApplied: { value: metadata.historyRoutingApplied, enumerable: false },
      metadata: { value: metadata, enumerable: false },
    })
    return { beliefs, metadata }
  }

  queryGraph(opts: QueryGraphOptions = {}): QueryGraphResult {
    return this.queryGraphWithMetadata(opts).beliefs
  }

  /**
   * Render beliefs as clean Markdown bullets for prompt/agent injection.
   * Internal identifiers (`id`, `entity_id`, `superseded_by`, signal ids) never appear.
   *
   * When history mode is active (explicitly via `opts.historyMode`, or automatically when
   * `beliefs` includes superseded rows or came from a history-routed `queryGraph` call),
   * superseded + active beliefs are grouped into explicit chronological timelines.
   */
  renderForInjection(beliefs: Belief[], opts: RenderForInjectionOptions = {}): string {
    if (beliefs.length === 0) return ''

    const tagged = beliefs as QueryGraphResult
    const hasSuperseded = beliefs.some((b) => b.lifecycle === 'superseded')
    const useHistoryMode =
      opts.historyMode === true ||
      (opts.historyMode !== false && (hasSuperseded || tagged.historyRoutingApplied === true))

    const clean = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim()
    const shortDate = (iso: string | null | undefined): string | null => {
      if (!iso) return null
      const trimmed = iso.trim()
      if (!trimmed) return null
      return trimmed.slice(0, 10)
    }

    if (!useHistoryMode) {
      return beliefs
        .map((belief) => {
          const entity = clean(belief.entityName)
          const relation = clean(belief.relation || 'claim')
          const claim = clean(belief.claimText)
          const parts = [`**${entity}** — ${relation}: ${claim}`]
          const meta: string[] = []
          if (Number.isFinite(belief.confidence)) {
            meta.push(`confidence ${belief.confidence.toFixed(2)}`)
          }
          const eventDay = shortDate(belief.eventDate)
          const sessionDay = shortDate(belief.sessionDate)
          const validDay = shortDate(belief.validFrom)
          if (eventDay && sessionDay && eventDay !== sessionDay) {
            meta.push(`event: ${eventDay}, noted: ${sessionDay}`)
          } else if (eventDay) {
            meta.push(`event: ${eventDay}`)
          } else if (sessionDay) {
            if (validDay && validDay !== sessionDay) {
              meta.push(`valid from ${validDay}, noted: ${sessionDay}`)
            } else {
              meta.push(`noted: ${sessionDay}`)
            }
          } else if (validDay) {
            meta.push(`valid from ${validDay}`)
          }
          if (belief.campTag) {
            meta.push(`camp ${clean(belief.campTag)}`)
          }
          if (meta.length > 0) parts.push(`(${meta.join(', ')})`)
          return `- ${parts.join(' ')}`
        })
        .join('\n')
    }

    const formatHistoryStep = (belief: Belief): string => {
      const claim = clean(belief.claimText)
      const validFromDay = shortDate(belief.validFrom) ?? 'unknown'
      const validToDay = shortDate(belief.validTo)
      const eventDay = shortDate(belief.eventDate)
      const sessionDay = shortDate(belief.sessionDate)

      const bracket: string[] = []
      if (belief.lifecycle === 'superseded') {
        bracket.push(`valid: ${validFromDay} → ${validToDay ?? 'ended'}`)
      } else if (validToDay) {
        bracket.push(`valid: ${validFromDay} → ${validToDay}`)
      } else {
        bracket.push(`valid: ${validFromDay} → ${belief.lifecycle}`)
      }

      if (eventDay && sessionDay && eventDay !== sessionDay) {
        bracket.push(`event: ${eventDay}, noted: ${sessionDay}`)
      } else if (eventDay) {
        bracket.push(`event: ${eventDay}`)
      } else if (sessionDay) {
        bracket.push(`noted: ${sessionDay}`)
      }

      if (belief.lifecycle === 'superseded') {
        bracket.push('superseded')
      } else if (validToDay) {
        bracket.push(belief.lifecycle)
      }

      if (belief.campTag) {
        bracket.push(`camp: ${clean(belief.campTag)}`)
      }
      return `${claim} [${bracket.join(', ')}]`
    }

    const chronoCompare = (a: Belief, b: Belief): number => {
      const aTime = a.eventDate ?? a.validFrom ?? a.sessionDate ?? a.recordedAt
      const bTime = b.eventDate ?? b.validFrom ?? b.sessionDate ?? b.recordedAt
      const cmp = aTime.localeCompare(bTime)
      if (cmp !== 0) return cmp
      const aSess = a.sessionDate ?? a.recordedAt
      const bSess = b.sessionDate ?? b.recordedAt
      return aSess.localeCompare(bSess)
    }

    const byId = new Map<string, Belief>()
    const indexById = new Map<string, number>()
    beliefs.forEach((b, i) => {
      byId.set(b.id, b)
      indexById.set(b.id, i)
    })

    // 1. Reconstruct explicit supersede chains via `supersededBy` (in-memory only; IDs never printed).
    const hasPredecessor = new Set<string>()
    for (const b of beliefs) {
      if (b.supersededBy && byId.has(b.supersededBy) && b.supersededBy !== b.id) {
        hasPredecessor.add(b.supersededBy)
      }
    }

    const visited = new Set<string>()
    const groups: Array<{ order: number; chain: Belief[] }> = []

    const walkChain = (start: Belief): Belief[] => {
      const chain: Belief[] = []
      let curr: Belief | undefined = start
      while (curr && !visited.has(curr.id)) {
        visited.add(curr.id)
        chain.push(curr)
        curr = curr.supersededBy ? byId.get(curr.supersededBy) : undefined
      }
      return chain
    }

    for (const b of beliefs) {
      if (visited.has(b.id)) continue
      if (!hasPredecessor.has(b.id) && b.supersededBy && byId.has(b.supersededBy)) {
        const chain = walkChain(b)
        const order = Math.min(...chain.map((node) => indexById.get(node.id) ?? Number.MAX_SAFE_INTEGER))
        groups.push({ order, chain })
      }
    }

    // 2. Group remaining unchained beliefs by (entityName, relation) only when a superseded row is present.
    const unchained = beliefs.filter((b) => !visited.has(b.id))
    const bySubjectPredicate = new Map<string, Belief[]>()
    for (const b of unchained) {
      const key = `${clean(b.entityName).toLowerCase()}::${clean(b.relation || 'claim').toLowerCase()}`
      const bucket = bySubjectPredicate.get(key)
      if (bucket) bucket.push(b)
      else bySubjectPredicate.set(key, [b])
    }

    for (const bucket of bySubjectPredicate.values()) {
      const containsSuperseded = bucket.some((b) => b.lifecycle === 'superseded')
      if (bucket.length > 1 && containsSuperseded) {
        const sorted = [...bucket].sort(chronoCompare)
        const order = Math.min(...sorted.map((node) => indexById.get(node.id) ?? Number.MAX_SAFE_INTEGER))
        groups.push({ order, chain: sorted })
      } else {
        for (const single of bucket) {
          groups.push({
            order: indexById.get(single.id) ?? Number.MAX_SAFE_INTEGER,
            chain: [single],
          })
        }
      }
    }

    groups.sort((a, b) => a.order - b.order)

    return groups
      .map(({ chain }) => {
        const head = chain[chain.length - 1]
        const entity = clean(head.entityName)
        const relation = clean(head.relation || 'claim')
        const steps = chain.map(formatHistoryStep).join(' → ')
        return `- **${entity}** — ${relation}: ${steps}`
      })
      .join('\n')
  }
}
