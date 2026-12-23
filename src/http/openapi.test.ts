import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHttpApiFixture, type HttpApiFixture } from './__fixtures__/app-harness.ts'
import { buildLlmsTxt, buildMiddlewareOpenApiSpec } from './openapi.ts'

const REQUIRED_PATHS = [
  '/api/health',
  '/api/v1/openapi.json',
  '/llms.txt',
  '/api/v1/sources/import',
  '/api/v1/sources/imported',
  '/api/v1/sources/imported/{sourceId}',
  '/api/v1/sources/health',
  '/api/v1/sources/sandbox',
  '/api/v1/ingest/changedetection',
  '/api/v1/schemas',
  '/api/v1/schemas/{schemaId}/records',
  '/api/v1/graph/beliefs',
  '/api/v1/graph/decay',
  '/api/v1/subscriptions',
  '/api/v1/subscriptions/{id}',
  '/api/v1/subscriptions/{id}/deliveries',
  '/api/v1/webhooks/dispatch',
  '/api/v1/feedback',
  '/api/v1/intelligence/evaluate',
  '/api/v1/feeds/{schemaId}.json',
  '/api/v1/feeds/{schemaId}.rss',
]

describe('buildMiddlewareOpenApiSpec', () => {
  it('returns a valid OpenAPI 3.1.0 document covering all /api/v1/* endpoints and Bearer auth', () => {
    const spec = buildMiddlewareOpenApiSpec({ baseUrl: 'https://stream.example.com/' }) as {
      openapi: string
      info: { title: string; version: string }
      servers: Array<{ url: string }>
      security: Array<Record<string, unknown[]>>
      paths: Record<string, Record<string, { operationId?: string; security?: unknown[] }>>
      components: {
        securitySchemes: Record<string, { type: string; scheme: string; description: string }>
      }
    }

    expect(spec.openapi).toBe('3.1.0')
    expect(spec.info.title).toContain('Stream')
    expect(spec.servers[0].url).toBe('https://stream.example.com')
    expect(spec.security).toEqual([{ bearerAuth: [] }])
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    })
    expect(spec.components.securitySchemes.bearerAuth.description).toContain('STREAM_API_TOKEN')

    for (const path of REQUIRED_PATHS) {
      expect(spec.paths[path], `missing path ${path}`).toBeDefined()
    }

    // Public discovery endpoints explicitly override global Bearer security.
    expect(spec.paths['/api/health'].get.security).toEqual([])
    expect(spec.paths['/api/v1/openapi.json'].get.security).toEqual([])
    expect(spec.paths['/llms.txt'].get.security).toEqual([])

    // Schemas & subscriptions cover both GET and POST/PATCH/DELETE.
    expect(spec.paths['/api/v1/schemas'].post.operationId).toBe('registerSchema')
    expect(spec.paths['/api/v1/schemas'].get.operationId).toBe('listSchemas')
    expect(spec.paths['/api/v1/schemas/{schemaId}/records'].post.operationId).toBe('writeSchemaRecords')
    expect(spec.paths['/api/v1/schemas/{schemaId}/records'].get.operationId).toBe('querySchemaRecords')
    expect(spec.paths['/api/v1/subscriptions/{id}'].patch.operationId).toBe('updateSubscription')
    expect(spec.paths['/api/v1/subscriptions/{id}'].delete.operationId).toBe('deleteSubscription')
  })

  it('defaults baseUrl to http://127.0.0.1:8900 when omitted', () => {
    const spec = buildMiddlewareOpenApiSpec() as { servers: Array<{ url: string }> }
    expect(spec.servers[0].url).toBe('http://127.0.0.1:8900')
  })
})

describe('buildLlmsTxt', () => {
  it('points AI agents to MCP, OpenAPI, health, outbound feeds, and SKILL.md', () => {
    const md = buildLlmsTxt({ baseUrl: 'http://10.0.0.5:8900/' })
    expect(md).toContain('http://10.0.0.5:8900/api/mcp/v1')
    expect(md).toContain('http://10.0.0.5:8900/api/v1/openapi.json')
    expect(md).toContain('http://10.0.0.5:8900/api/health')
    expect(md).toContain('http://10.0.0.5:8900/api/v1/feeds/:schemaId.json')
    expect(md).toContain('http://10.0.0.5:8900/api/v1/feeds/:schemaId.rss')
    expect(md).toContain('SKILL.md')
    expect(md).toContain('STREAM_API_TOKEN')
  })
})

describe('HTTP discovery routes (/api/v1/openapi.json & /llms.txt)', () => {
  const SECRET_TOKEN = 'super-secret-token-value-1234567890'
  let fixture: HttpApiFixture

  beforeEach(() => {
    fixture = createHttpApiFixture()
  })

  afterEach(() => {
    fixture.close()
  })

  it('serves /api/v1/openapi.json and /llms.txt publicly without auth and leaks zero secrets', async () => {
    const app = fixture.build(undefined, {
      accessGuard: { token: SECRET_TOKEN },
    })

    const remoteEnv = { incoming: { socket: { remoteAddress: '10.9.8.21' } } }
    const headers = { Host: '10.9.8.21:8900' }

    const specRes = await app.request('/api/v1/openapi.json', { headers }, remoteEnv)
    expect(specRes.status).toBe(200)
    const specText = await specRes.text()
    expect(specText).not.toContain(SECRET_TOKEN)
    const spec = JSON.parse(specText) as { openapi: string; servers: Array<{ url: string }>; paths: Record<string, unknown> }
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.servers[0].url).toBe('http://10.9.8.21:8900')
    expect(spec.paths['/api/v1/feeds/{schemaId}.rss']).toBeDefined()

    const llmsRes = await app.request('/llms.txt', { headers }, remoteEnv)
    expect(llmsRes.status).toBe(200)
    expect(llmsRes.headers.get('content-type')).toContain('text/markdown')
    const llmsText = await llmsRes.text()
    expect(llmsText).not.toContain(SECRET_TOKEN)
    expect(llmsText).toContain('http://10.9.8.21:8900/api/mcp/v1')
    expect(llmsText).toContain('http://10.9.8.21:8900/api/v1/openapi.json')
    expect(llmsText).toContain('SKILL.md')
  })
})
