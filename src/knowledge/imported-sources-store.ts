import type Database from 'better-sqlite3'
import type {
  CredibilityTier,
  ImportFormat,
  ImportedSourceKind,
  ImportedSourceSpec,
  RawSignalAdapter,
} from '../middleware/raw-signal.ts'
import { bootstrapKnowledgeSchema } from './sqlite-schema.ts'

export interface PersistedImportedSource {
  sourceId: string
  format: ImportFormat
  name: string
  adapter: RawSignalAdapter
  url: string
  kind: ImportedSourceKind
  credibilityTier?: CredibilityTier
  campTag?: string
  tags: string[]
  pollIntervalMinutes?: number
  meta: Record<string, unknown>
  enabled: boolean
  importedAt: string
  updatedAt: string
}

export interface ListImportedSourcesOptions {
  format?: ImportFormat
  kind?: ImportedSourceKind | string
  enabled?: boolean
}

export interface UpsertImportedSourcesResult {
  persistedCount: number
  updatedCount: number
  sources: PersistedImportedSource[]
}

interface ImportedSourceRow {
  source_id: string
  format: string
  name: string
  adapter: string
  url: string
  kind: string
  credibility_tier: number | null
  camp_tag: string | null
  tags_json: string
  poll_interval_minutes: number | null
  meta_json: string
  enabled: number
  imported_at: string
  updated_at: string
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    // fall through
  }
  return []
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // fall through
  }
  return {}
}

function mapRow(row: ImportedSourceRow): PersistedImportedSource {
  return {
    sourceId: row.source_id,
    format: row.format as ImportFormat,
    name: row.name,
    adapter: row.adapter as RawSignalAdapter,
    url: row.url,
    kind: row.kind as ImportedSourceKind,
    ...(row.credibility_tier !== null ? { credibilityTier: row.credibility_tier as CredibilityTier } : {}),
    ...(row.camp_tag !== null ? { campTag: row.camp_tag } : {}),
    tags: parseJsonArray(row.tags_json),
    ...(row.poll_interval_minutes !== null ? { pollIntervalMinutes: row.poll_interval_minutes } : {}),
    meta: parseJsonObject(row.meta_json),
    enabled: row.enabled === 1,
    importedAt: row.imported_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Persistent SQLite store for L1 imported sources (`imported_sources` table in `knowledge.db`).
 * Populated when `POST /api/v1/sources/import` is invoked with `apply: true`.
 */
export class ImportedSourcesStore {
  readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
    bootstrapKnowledgeSchema(db)
  }

  /**
   * Idempotently persist a batch of parsed `ImportedSourceSpec` items.
   *
   * - New `sourceId` entries are inserted (`persistedCount += 1`, `enabled = 1`).
   * - Existing `sourceId` entries are updated in-place (`updatedCount += 1`),
   *   preserving their original `imported_at` timestamp and `enabled` flag.
   */
  upsertBatch(
    format: ImportFormat,
    sources: readonly ImportedSourceSpec[],
    nowIso = new Date().toISOString(),
  ): UpsertImportedSourcesResult {
    // Deduplicate within the incoming batch by sourceId (last entry wins).
    const deduped = new Map<string, ImportedSourceSpec>()
    for (const spec of sources) {
      if (!spec.sourceId) continue
      deduped.set(spec.sourceId, spec)
    }

    const existsStmt = this.db.prepare('SELECT 1 FROM imported_sources WHERE source_id = ?')
    const insertStmt = this.db.prepare(
      `INSERT INTO imported_sources (
        source_id, format, name, adapter, url, kind,
        credibility_tier, camp_tag, tags_json, poll_interval_minutes,
        meta_json, enabled, imported_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    const updateStmt = this.db.prepare(
      `UPDATE imported_sources
          SET format = ?, name = ?, adapter = ?, url = ?, kind = ?,
              credibility_tier = ?, camp_tag = ?, tags_json = ?,
              poll_interval_minutes = ?, meta_json = ?, updated_at = ?
        WHERE source_id = ?`,
    )
    const selectStmt = this.db.prepare('SELECT * FROM imported_sources WHERE source_id = ?')

    let persistedCount = 0
    let updatedCount = 0
    const persisted: PersistedImportedSource[] = []

    const run = this.db.transaction(() => {
      for (const spec of deduped.values()) {
        const tagsJson = JSON.stringify(spec.tags ?? [])
        const metaJson = JSON.stringify(spec.meta ?? {})
        const credibilityTier = spec.credibilityTier ?? null
        const campTag = spec.campTag ?? null
        const pollIntervalMinutes = spec.pollIntervalMinutes ?? null

        const existing = existsStmt.get(spec.sourceId)
        if (existing) {
          updateStmt.run(
            format,
            spec.name,
            spec.adapter,
            spec.url,
            spec.kind,
            credibilityTier,
            campTag,
            tagsJson,
            pollIntervalMinutes,
            metaJson,
            nowIso,
            spec.sourceId,
          )
          updatedCount += 1
        } else {
          insertStmt.run(
            spec.sourceId,
            format,
            spec.name,
            spec.adapter,
            spec.url,
            spec.kind,
            credibilityTier,
            campTag,
            tagsJson,
            pollIntervalMinutes,
            metaJson,
            nowIso,
            nowIso,
          )
          persistedCount += 1
        }
        const row = selectStmt.get(spec.sourceId) as ImportedSourceRow | undefined
        if (row) persisted.push(mapRow(row))
      }
    })
    run()

    return { persistedCount, updatedCount, sources: persisted }
  }

  get(sourceId: string): PersistedImportedSource | null {
    const row = this.db
      .prepare('SELECT * FROM imported_sources WHERE source_id = ?')
      .get(sourceId) as ImportedSourceRow | undefined
    return row ? mapRow(row) : null
  }

  list(opts: ListImportedSourcesOptions = {}): PersistedImportedSource[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (opts.format !== undefined) {
      clauses.push('format = ?')
      params.push(opts.format)
    }
    if (opts.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(opts.kind)
    }
    if (opts.enabled !== undefined) {
      clauses.push('enabled = ?')
      params.push(opts.enabled ? 1 : 0)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM imported_sources ${where} ORDER BY source_id ASC`)
      .all(...params) as ImportedSourceRow[]
    return rows.map(mapRow)
  }

  setEnabled(sourceId: string, enabled: boolean, nowIso = new Date().toISOString()): PersistedImportedSource | null {
    const res = this.db
      .prepare('UPDATE imported_sources SET enabled = ?, updated_at = ? WHERE source_id = ?')
      .run(enabled ? 1 : 0, nowIso, sourceId)
    if (res.changes === 0) return null
    return this.get(sourceId)
  }

  delete(sourceId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM imported_sources WHERE source_id = ?')
      .run(sourceId)
    return res.changes > 0
  }
}
