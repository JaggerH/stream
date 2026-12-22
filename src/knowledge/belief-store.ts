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
  includeArchived?: boolean
  includeRetracted?: boolean
  minActivation?: number
  nowIso?: string
  limit?: number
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
          base_weight, confidence, reuse_count, lifecycle, valid_from, valid_to, recorded_at,
          last_verified_at, superseded_by, source_signal_ids, camp_tag, metadata_json
        ) VALUES (
          @id, @namespace, @entityId, @entityName, @relation, @claimText, @tier, @halfLifeDays,
          @baseWeight, @confidence, @reuseCount, @lifecycle, @validFrom, @validTo, @recordedAt,
          @lastVerifiedAt, @supersededBy, @sourceSignalIds, @campTag, @metadataJson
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
    this.db
      .prepare(
        `UPDATE knowledge_beliefs
            SET reuse_count = reuse_count + 1,
                last_verified_at = @verifiedAt,
                confidence = @confidence,
                lifecycle = @lifecycle,
                source_signal_ids = @sourceSignalIds
          WHERE id = @id`,
      )
      .run({
        id,
        verifiedAt,
        confidence,
        lifecycle,
        sourceSignalIds: JSON.stringify(signalIds),
      })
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

  queryGraph(opts: QueryGraphOptions = {}): Belief[] {
    const clauses: string[] = []
    const params: unknown[] = []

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
      if (hasTemporal) {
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
    return limited.map((entry) => entry.belief)
  }

  /**
   * Render beliefs as clean Markdown bullets for prompt/agent injection.
   * Internal identifiers (`id`, `entity_id`, `superseded_by`, signal ids) never appear.
   */
  renderForInjection(beliefs: Belief[]): string {
    return beliefs
      .map((belief) => {
        const entity = String(belief.entityName ?? '').replace(/\s+/g, ' ').trim()
        const relation = String(belief.relation ?? 'claim').replace(/\s+/g, ' ').trim()
        const claim = String(belief.claimText ?? '').replace(/\s+/g, ' ').trim()
        const parts = [`**${entity}** — ${relation}: ${claim}`]
        const meta: string[] = []
        if (Number.isFinite(belief.confidence)) {
          meta.push(`confidence ${belief.confidence.toFixed(2)}`)
        }
        if (belief.validFrom) {
          const date = belief.validFrom.slice(0, 10)
          if (date) meta.push(`valid from ${date}`)
        }
        if (belief.campTag) {
          meta.push(`camp ${String(belief.campTag).replace(/\s+/g, ' ').trim()}`)
        }
        if (meta.length > 0) parts.push(`(${meta.join(', ')})`)
        return `- ${parts.join(' ')}`
      })
      .join('\n')
  }
}
