import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createKernel, quiesceKernel } from '../context.ts'
import { knowledgePlugin } from './knowledge.ts'

describe('knowledgePlugin', () => {
  it('supports an in-memory database and disposes its SQLite handle with the kernel', async () => {
    const kernel = createKernel()
    await kernel.plugin(knowledgePlugin, { dbPath: ':memory:' })
    const store = kernel.knowledge
    const belief = store.beliefs.insert({
      entityId: 'org:example',
      entityName: 'Example',
      claimText: 'In-memory belief',
    })
    expect(store.beliefs.get(belief.id)?.claimText).toBe('In-memory belief')
    await quiesceKernel(kernel)
    // The connection was closed by the registered effect; touching it now throws cleanly.
    expect(() => store.beliefs.get(belief.id)).toThrow(/not open|closed/i)
  })

  it('persists schemas, records, and beliefs across restarts under knowledge.db', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stream-knowledge-plugin-'))
    const dbPath = join(dir, 'knowledge.db')
    try {
      const first = createKernel()
      await first.plugin(knowledgePlugin, { dbPath })
      first.knowledge.schemas.registerSchema({
        schemaId: 'persisted_schema',
        name: 'Persisted',
        primaryKey: 'id',
        updatePolicy: 'upsert',
        jsonSchema: {
          type: 'object',
          required: ['id', 'value'],
          properties: { id: { type: 'string' }, value: { type: 'number' } },
          additionalProperties: false,
        },
      })
      first.knowledge.schemas.writeRecords('persisted_schema', [{ id: 'r1', value: 42 }])
      first.knowledge.beliefs.insert({
        entityId: 'org:persisted',
        entityName: 'Persisted',
        claimText: 'Survives restart',
      })
      await quiesceKernel(first)

      const second = createKernel()
      await second.plugin(knowledgePlugin, { dbPath })
      expect(second.knowledge.schemas.getSchema('persisted_schema')?.name).toBe('Persisted')
      expect(second.knowledge.schemas.queryRecords('persisted_schema')).toMatchObject([
        { recordKey: 'r1', data: { id: 'r1', value: 42 } },
      ])
      expect(second.knowledge.beliefs.queryGraph({ entityId: 'org:persisted' })).toMatchObject([
        { claimText: 'Survives restart' },
      ])
      await quiesceKernel(second)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
