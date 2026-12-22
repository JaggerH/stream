import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from 'cordis'
import { KnowledgeMiddlewareStore } from '../../knowledge/index.ts'

declare module 'cordis' {
  interface Context {
    /**
     * L3 双引擎结构化存储域（`src/kernel/plugins/knowledge.ts`）：
     * 模式 A Graphiti 风格双时态信念图谱 + 模式 B 用户自定义 JSON Schema 记录表。
     */
    knowledge: KnowledgeMiddlewareStore
  }
}

export interface KnowledgeConfig {
  /** SQLite 库路径；`:memory:` 用于单测。 */
  dbPath: string
  log?: (...args: unknown[]) => void
}

/**
 * 建 L3 存储域并挂成 `ctx.knowledge`。
 *
 * 一个 SQLite 句柄，登记成内核 effect：关停时由 `quiesceKernel` 统一关闭，
 * 与 `storagePlugin` 里的各个 store 同一条生命周期。
 */
export function knowledgePlugin(ctx: Context, config: KnowledgeConfig): void {
  const dbPath = config.dbPath
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  if (dbPath !== ':memory:') {
    try {
      db.pragma('journal_mode = WAL')
    } catch {
      // best-effort: some filesystems refuse WAL; the connection still works in delete mode.
    }
  }
  const store = new KnowledgeMiddlewareStore(db)
  ctx.provide('knowledge', store)
  ctx.effect(() => () => {
    try {
      db.close()
    } catch (e) {
      config.log?.('[knowledge] close failed:', e instanceof Error ? e.message : String(e))
    }
  })
}
