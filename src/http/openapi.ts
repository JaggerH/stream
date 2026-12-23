import type { Context } from 'hono'
import { FEEDBACK_ACTIONS } from '../intelligence/index.ts'
import { importFormatSchema, importedSourceKindSchema } from '../middleware/raw-signal.ts'
import { WEBHOOK_DELIVERY_STATUSES, WEBHOOK_EVENT_TYPES } from '../webhooks/index.ts'

export interface OpenApiBuildOptions {
  /** Base origin URL of the Stream server (e.g. `http://127.0.0.1:8900`). */
  baseUrl?: string
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:8900'
const SAFE_HOST_RE = /^[a-zA-Z0-9.\-:\[\]]+$/

/** Normalize a baseUrl option (strip trailing slashes; fallback to localhost:8900). */
export function normalizeBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  return trimmed || DEFAULT_BASE_URL
}

/**
 * Derive a clean origin URL from an incoming Hono request without leaking
 * query tokens or accepting malformed host headers.
 */
export function requestBaseUrl(c: Context): string {
  let parsed: URL | null = null
  try {
    parsed = new URL(c.req.url)
  } catch {
    parsed = null
  }
  const proto = parsed?.protocol === 'https:' ? 'https:' : 'http:'
  const host = (c.req.header('Host') ?? '').trim()
  if (host && SAFE_HOST_RE.test(host)) {
    return `${proto}//${host}`
  }
  if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.origin
  }
  return DEFAULT_BASE_URL
}

/**
 * Build the OpenAPI 3.1.0 specification covering Stream's headless `/api/v1/*`
 * middleware surface and public discovery / liveness endpoints.
 */
export function buildMiddlewareOpenApiSpec(opts: OpenApiBuildOptions = {}): Record<string, unknown> {
  const baseUrl = normalizeBaseUrl(opts.baseUrl)
  const importFormats = [...importFormatSchema.options]
  const sourceKinds = [...importedSourceKindSchema.options]
  const webhookEvents = [...WEBHOOK_EVENT_TYPES]
  const deliveryStatuses = [...WEBHOOK_DELIVERY_STATUSES]
  const feedbackActions = [...FEEDBACK_ACTIONS]

  const errorResponseRef = { $ref: '#/components/schemas/ErrorResponse' }
  const errorResponses = {
    '400': {
      description: 'Validation or input error',
      content: { 'application/json': { schema: errorResponseRef } },
    },
    '401': {
      description: 'Unauthorized remote request (missing or invalid Bearer token)',
      content: { 'application/json': { schema: errorResponseRef } },
    },
    '404': {
      description: 'Resource not found',
      content: { 'application/json': { schema: errorResponseRef } },
    },
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Stream Headless Middleware API',
      version: '1.0.0',
      summary: 'Headless L1-L5 Content-as-a-Service (CaaS) HTTP API for Stream',
      description:
        'OpenAPI 3.1 specification for Stream headless middleware endpoints: L1 ecosystem source importers, ' +
        'changedetection.io webhook ingestion, L3 dual-engine structured storage (custom JSON Schemas & bi-temporal belief graph), ' +
        'L2/L4/L5 intelligence evaluation, one-way HMAC-signed webhook subscriptions, and read-only RSS 2.0 / JSON Feed 1.1 outbound feeds.\n\n' +
        'Authentication: loopback requests (127.0.0.1 / ::1) are exempt; remote requests require `Authorization: Bearer <token>` ' +
        '(configured via `STREAM_API_TOKEN`, `config.yaml` `api_token`, or auto-generated `<dataDir>/api-token`).',
    },
    servers: [
      {
        url: baseUrl,
        description: 'Stream headless backend',
      },
    ],
    security: [{ bearerAuth: [] }],
    tags: [
      { name: 'Discovery', description: 'Unauthenticated liveness, OpenAPI spec, and agent discovery' },
      { name: 'Sources', description: 'L1 ecosystem source import, persistence, health, and sandbox' },
      { name: 'Ingest', description: 'External webhook ingestion (changedetection.io)' },
      { name: 'Schemas', description: 'L3 Mode B custom JSON Schema registry and structured records' },
      { name: 'Graph', description: 'L3 Mode A bi-temporal belief graph and Ebbinghaus decay' },
      { name: 'Webhooks', description: 'M3-B one-way subscriptions, deliveries, and HMAC-signed dispatch' },
      { name: 'Intelligence', description: 'M3-A L2 attribution, L4 bridging/blindspots, and L5 feedback' },
      { name: 'Feeds', description: 'Zero-SDK read-only JSON Feed 1.1 and RSS 2.0 outbound feeds' },
    ],
    paths: {
      '/api/health': {
        get: {
          tags: ['Discovery'],
          operationId: 'getHealth',
          summary: 'Liveness probe',
          description: 'Unauthenticated liveness probe returning build identity and runtime health metadata.',
          security: [],
          responses: {
            '200': {
              description: 'Backend is alive',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                      commit: { type: 'string' },
                      started_at: { type: 'string', format: 'date-time' },
                      dirty_since_start: { type: 'integer' },
                      last_harvest_at: { type: 'string', format: 'date-time' },
                      pending_restart: { type: 'integer' },
                      browserBackend: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/v1/openapi.json': {
        get: {
          tags: ['Discovery'],
          operationId: 'getOpenApiSpec',
          summary: 'OpenAPI 3.1 specification',
          description: 'Public read-only OpenAPI 3.1.0 JSON document describing all `/api/v1/*` endpoints.',
          security: [],
          responses: {
            '200': {
              description: 'OpenAPI 3.1.0 JSON document',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/llms.txt': {
        get: {
          tags: ['Discovery'],
          operationId: 'getLlmsTxt',
          summary: 'AI agent discovery index',
          description: 'Public Markdown index directing AI agents to MCP, OpenAPI, feeds, health, and SKILL.md.',
          security: [],
          responses: {
            '200': {
              description: 'Markdown agent directory',
              content: { 'text/markdown': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/api/v1/sources/import': {
        post: {
          tags: ['Sources'],
          operationId: 'importSources',
          summary: 'Parse and optionally persist L1 sources (Horizon, OPML, Substack, OSINT)',
          description:
            'Dry-run parses source specifications by default (`apply: false`). Pass `apply: true` to persist every parsed source ' +
            'idempotently into the `imported_sources` SQLite table.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['format'],
                  properties: {
                    format: { type: 'string', enum: importFormats },
                    content: {
                      oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }],
                      description: 'Raw YAML/JSON/OPML/URL content (required for horizon, opml, substack).',
                    },
                    categories: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Optional OSINT category filter when format is osint.',
                    },
                    substackOptions: { type: 'object', additionalProperties: true },
                    apply: {
                      type: 'boolean',
                      default: false,
                      description: 'When true, persist parsed sources idempotently into imported_sources.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Parsed import result (plus persistence counts when apply=true)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok', 'data'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                      data: {
                        type: 'object',
                        properties: {
                          format: { type: 'string', enum: importFormats },
                          sources: { type: 'array', items: { $ref: '#/components/schemas/ImportedSourceSpec' } },
                          warnings: { type: 'array', items: { type: 'string' } },
                          skipped: { type: 'array', items: { type: 'object' } },
                          applied: { type: 'boolean' },
                          persistedCount: { type: 'integer' },
                          updatedCount: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/sources/imported': {
        get: {
          tags: ['Sources'],
          operationId: 'listImportedSources',
          summary: 'List persisted imported sources',
          parameters: [
            { name: 'format', in: 'query', schema: { type: 'string', enum: importFormats } },
            { name: 'kind', in: 'query', schema: { type: 'string', enum: sourceKinds } },
            { name: 'enabled', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: {
            '200': {
              description: 'List of persisted imported sources',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok', 'data'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                      data: { type: 'array', items: { $ref: '#/components/schemas/PersistedImportedSource' } },
                    },
                  },
                },
              },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/sources/imported/{sourceId}': {
        delete: {
          tags: ['Sources'],
          operationId: 'deleteImportedSource',
          summary: 'Delete a persisted imported source',
          parameters: [
            { name: 'sourceId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Source deleted',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok', 'data'],
                    properties: {
                      ok: { type: 'boolean', const: true },
                      data: {
                        type: 'object',
                        properties: {
                          sourceId: { type: 'string' },
                          deleted: { type: 'boolean', const: true },
                        },
                      },
                    },
                  },
                },
              },
            },
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/sources/health': {
        get: {
          tags: ['Sources', 'Intelligence'],
          operationId: 'getSourcesHealth',
          summary: 'Get L5 source reputation health, metabolism report, and sandbox candidates',
          parameters: [
            { name: 'sourceId', in: 'query', schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['active', 'throttled', 'quarantined'] } },
          ],
          responses: {
            '200': {
              description: 'Source health snapshot',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/sources/sandbox': {
        post: {
          tags: ['Sources', 'Intelligence'],
          operationId: 'manageSourceSandbox',
          summary: 'Propose, observe, or evaluate L5 source discovery sandbox candidates',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['action'],
                  properties: {
                    action: { type: 'string', enum: ['propose', 'observe', 'evaluate'] },
                    url: { type: 'string', format: 'uri' },
                    discoveredFrom: { type: 'string' },
                    observationDays: { type: 'number' },
                    candidateId: { type: 'string' },
                    signalsDelta: { type: 'number', minimum: 0 },
                    positiveDelta: { type: 'number', minimum: 0 },
                    negativeDelta: { type: 'number', minimum: 0 },
                    nowIso: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Sandbox action result',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/ingest/changedetection': {
        post: {
          tags: ['Ingest'],
          operationId: 'ingestChangeDetection',
          summary: 'Ingest a changedetection.io webhook payload into L1/L3',
          parameters: [
            { name: 'targetSchema', in: 'query', schema: { type: 'string' } },
            { name: 'namespace', in: 'query', schema: { type: 'string' } },
            { name: 'persist', in: 'query', schema: { type: 'boolean' } },
            { name: 'sourceId', in: 'query', schema: { type: 'string' } },
            { name: 'credibilityTier', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 4 } },
            { name: 'campTag', in: 'query', schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  description: 'Raw changedetection.io webhook payload or envelope `{ payload, targetSchema?, namespace?, persist?, record? }`.',
                  additionalProperties: true,
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Normalized RawSignal and optional persistence receipts',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/schemas': {
        post: {
          tags: ['Schemas'],
          operationId: 'registerSchema',
          summary: 'Register or update a custom JSON Schema (L3 Mode B)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['schemaId', 'name', 'primaryKey', 'updatePolicy', 'jsonSchema'],
                  properties: {
                    schemaId: { type: 'string' },
                    name: { type: 'string' },
                    description: { type: 'string' },
                    version: { type: 'integer' },
                    primaryKey: { type: 'string' },
                    dedupKey: { type: ['string', 'null'] },
                    updatePolicy: { type: 'string', enum: ['upsert', 'append', 'versioned'] },
                    jsonSchema: { type: 'object', additionalProperties: true },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Registered schema metadata',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
        get: {
          tags: ['Schemas'],
          operationId: 'listSchemas',
          summary: 'List all registered custom JSON Schemas',
          responses: {
            '200': {
              description: 'Registered schemas',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/schemas/{schemaId}/records': {
        post: {
          tags: ['Schemas'],
          operationId: 'writeSchemaRecords',
          summary: 'Validate and write records to a custom schema',
          parameters: [
            { name: 'schemaId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['records'],
                  properties: {
                    records: {
                      oneOf: [
                        { type: 'array', items: { type: 'object', additionalProperties: true } },
                        { type: 'object', additionalProperties: true },
                      ],
                    },
                    sourceId: { type: 'string' },
                    signalId: { type: 'string' },
                    observedAt: { type: 'string', format: 'date-time' },
                    dispatchWebhooks: { type: 'boolean', default: false },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Write receipt with inserted/updated/unchanged counts',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
        get: {
          tags: ['Schemas'],
          operationId: 'querySchemaRecords',
          summary: 'Query structured records with filtering, sorting, pagination, and incremental since cursor',
          parameters: [
            { name: 'schemaId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'where', in: 'query', schema: { type: 'string' }, description: 'JSON-encoded filter predicate object.' },
            { name: 'sortBy', in: 'query', schema: { type: 'string' } },
            { name: 'sortDir', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] } },
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Return records strictly updated after this ISO timestamp.' },
            { name: 'includeHistory', in: 'query', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
          ],
          responses: {
            '200': {
              description: 'Matching stored records',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/graph/beliefs': {
        post: {
          tags: ['Graph'],
          operationId: 'mutateGraphBeliefs',
          summary: 'Insert, supersede, or reinforce a bi-temporal belief (L3 Mode A)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    action: { type: 'string', enum: ['insert', 'supersede', 'reinforce'], default: 'insert' },
                    namespace: { type: 'string' },
                    entityId: { type: 'string' },
                    entityName: { type: 'string' },
                    relation: { type: 'string' },
                    claimText: { type: 'string' },
                    tier: { type: 'string', enum: ['ephemeral', 'tactical', 'structural'] },
                    confidence: { type: 'number' },
                    oldId: { type: 'string' },
                    id: { type: 'string' },
                    validAt: { type: 'string', format: 'date-time' },
                    dispatchWebhooks: { type: 'boolean', default: false },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Mutated belief payload',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
        get: {
          tags: ['Graph'],
          operationId: 'queryGraphBeliefs',
          summary: 'Query bi-temporal belief graph (JSON or Markdown context injection)',
          parameters: [
            { name: 'namespace', in: 'query', schema: { type: 'string' } },
            { name: 'entityId', in: 'query', schema: { type: 'string' } },
            { name: 'entityQuery', in: 'query', schema: { type: 'string' } },
            { name: 'campTag', in: 'query', schema: { type: 'string' } },
            { name: 'asOfValidAt', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'asOfRecordedAt', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'includeSuperseded', in: 'query', schema: { type: 'boolean' } },
            { name: 'includeArchived', in: 'query', schema: { type: 'boolean' } },
            { name: 'includeRetracted', in: 'query', schema: { type: 'boolean' } },
            { name: 'minActivation', in: 'query', schema: { type: 'number' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'markdown'], default: 'json' } },
          ],
          responses: {
            '200': {
              description: 'Belief query result',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/graph/decay': {
        post: {
          tags: ['Graph'],
          operationId: 'runGraphDecay',
          summary: 'Run Ebbinghaus belief decay sweep',
          parameters: [
            { name: 'nowIso', in: 'query', schema: { type: 'string', format: 'date-time' } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    nowIso: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Decay transition summary',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/subscriptions': {
        post: {
          tags: ['Webhooks'],
          operationId: 'createSubscription',
          summary: 'Create a one-way HMAC-signed webhook subscription',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'webhookUrl'],
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    webhookUrl: { type: 'string', format: 'uri' },
                    signingSecret: { type: 'string' },
                    enabled: { type: 'boolean', default: true },
                    filter: { $ref: '#/components/schemas/WebhookFilter' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Created subscription (signingSecret returned once on creation)',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
        get: {
          tags: ['Webhooks'],
          operationId: 'listSubscriptions',
          summary: 'List webhook subscriptions (signing secrets masked)',
          responses: {
            '200': {
              description: 'Subscriptions list',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/subscriptions/{id}': {
        patch: {
          tags: ['Webhooks'],
          operationId: 'updateSubscription',
          summary: 'Update a webhook subscription',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    webhookUrl: { type: 'string', format: 'uri' },
                    signingSecret: { type: 'string' },
                    enabled: { type: 'boolean' },
                    filter: { $ref: '#/components/schemas/WebhookFilter' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated subscription',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
        delete: {
          tags: ['Webhooks'],
          operationId: 'deleteSubscription',
          summary: 'Delete a webhook subscription',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Subscription deleted',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/subscriptions/{id}/deliveries': {
        get: {
          tags: ['Webhooks'],
          operationId: 'listSubscriptionDeliveries',
          summary: 'List webhook delivery attempts for a subscription',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'status', in: 'query', schema: { type: 'string', enum: deliveryStatuses } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1 } },
          ],
          responses: {
            '200': {
              description: 'Delivery log records',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/webhooks/dispatch': {
        post: {
          tags: ['Webhooks'],
          operationId: 'dispatchWebhooks',
          summary: 'Dispatch a signed webhook event batch to matching subscriptions',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['eventType', 'items'],
                  properties: {
                    eventType: { type: 'string', enum: webhookEvents },
                    items: { type: 'array', items: { type: 'object', additionalProperties: true } },
                    schemaId: { type: 'string' },
                    sourceId: { type: 'string' },
                    namespace: { type: 'string' },
                    campTag: { type: 'string' },
                    bridgingMultiplier: { type: 'number' },
                    isBlindspot: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Dispatch delivery report',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/feedback': {
        post: {
          tags: ['Intelligence'],
          operationId: 'recordFeedback',
          summary: 'Record L5 anonymized feedback against a source',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['sourceId', 'action'],
                  properties: {
                    sourceId: { type: 'string' },
                    signalId: { type: 'string' },
                    action: { type: 'string', enum: feedbackActions },
                    recordedAt: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Updated source reputation health',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/intelligence/evaluate': {
        post: {
          tags: ['Intelligence'],
          operationId: 'evaluateIntelligence',
          summary: 'Evaluate L2 primary source attribution, L4 cross-camp bridging, and blindspots',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    signals: { type: 'array', items: { type: 'object', additionalProperties: true } },
                    events: { type: 'array', items: { type: 'object', additionalProperties: true } },
                    attributionOptions: { type: 'object', additionalProperties: true },
                    bridgingPolicy: { type: 'object', additionalProperties: true },
                    blindspotOptions: { type: 'object', additionalProperties: true },
                    dispatchWebhooks: { type: 'boolean', default: false },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Intelligence evaluation output',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
          },
        },
      },
      '/api/v1/feeds/{schemaId}.json': {
        get: {
          tags: ['Feeds'],
          operationId: 'getSchemaJsonFeed',
          summary: 'Read-only JSON Feed 1.1 for a custom schema',
          parameters: [
            { name: 'schemaId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 0, default: 50 } },
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
          ],
          responses: {
            '200': {
              description: 'JSON Feed 1.1 document',
              content: {
                'application/feed+json': {
                  schema: {
                    type: 'object',
                    required: ['version', 'title', 'items'],
                    properties: {
                      version: { type: 'string', const: 'https://jsonfeed.org/version/1.1' },
                      title: { type: 'string' },
                      home_page_url: { type: 'string', format: 'uri' },
                      feed_url: { type: 'string', format: 'uri' },
                      description: { type: 'string' },
                      items: { type: 'array', items: { type: 'object' } },
                    },
                  },
                },
              },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
      '/api/v1/feeds/{schemaId}.rss': {
        get: {
          tags: ['Feeds'],
          operationId: 'getSchemaRssFeed',
          summary: 'Read-only RSS 2.0 XML feed for a custom schema',
          parameters: [
            { name: 'schemaId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 0, default: 50 } },
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
          ],
          responses: {
            '200': {
              description: 'RSS 2.0 XML document',
              content: {
                'application/rss+xml': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': errorResponses['400'],
            '401': errorResponses['401'],
            '404': errorResponses['404'],
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Token',
          description:
            'Bearer token for remote requests (`Authorization: Bearer <token>`). ' +
            'Configured via `STREAM_API_TOKEN` env var (highest precedence), `config.yaml` `api_token`, ' +
            'or auto-generated `<dataDir>/api-token`. Loopback clients (127.0.0.1 / ::1) are exempt.',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: false },
            error: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    code: { type: 'string' },
                    message: { type: 'string' },
                  },
                },
              ],
            },
          },
        },
        ImportedSourceSpec: {
          type: 'object',
          required: ['sourceId', 'name', 'adapter', 'url', 'kind'],
          properties: {
            sourceId: { type: 'string' },
            name: { type: 'string' },
            adapter: { type: 'string' },
            url: { type: 'string', format: 'uri' },
            kind: { type: 'string', enum: sourceKinds },
            credibilityTier: { type: 'integer', enum: [1, 2, 3, 4] },
            campTag: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            pollIntervalMinutes: { type: 'integer', minimum: 1 },
            meta: { type: 'object', additionalProperties: true },
          },
        },
        PersistedImportedSource: {
          allOf: [
            { $ref: '#/components/schemas/ImportedSourceSpec' },
            {
              type: 'object',
              required: ['format', 'enabled', 'importedAt', 'updatedAt'],
              properties: {
                format: { type: 'string', enum: importFormats },
                enabled: { type: 'boolean' },
                importedAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
            },
          ],
        },
        WebhookFilter: {
          type: 'object',
          properties: {
            schemaId: { type: 'string' },
            sourceIds: { type: 'array', items: { type: 'string' } },
            namespace: { type: 'string' },
            campTags: { type: 'array', items: { type: 'string' } },
            eventTypes: { type: 'array', items: { type: 'string', enum: webhookEvents } },
            minBridgingMultiplier: { type: 'number' },
            blindspotOnly: { type: 'boolean' },
          },
        },
      },
    },
  }
}

/**
 * Build the concise `/llms.txt` Markdown discovery index for AI agents.
 */
export function buildLlmsTxt(opts: OpenApiBuildOptions = {}): string {
  const baseUrl = normalizeBaseUrl(opts.baseUrl)
  return [
    '# Stream — Headless Information Middleware',
    '',
    '> Headless Content-as-a-Service (CaaS) backend providing L1 source ingestion, L3 dual-engine structured storage (custom JSON Schemas & bi-temporal belief graph), L2/L4/L5 intelligence evaluation, HMAC-signed webhooks, MCP tools, and read-only RSS/JSON feeds.',
    '',
    '## Entrypoints',
    '',
    `- [MCP Endpoint (Streamable HTTP)](${baseUrl}/api/mcp/v1): Model Context Protocol server for AI agents (also mounted at \`${baseUrl}/api/mcp\`).`,
    `- [OpenAPI 3.1 Specification](${baseUrl}/api/v1/openapi.json): Complete machine-readable schema for all \`/api/v1/*\` endpoints.`,
    `- [Health Probe](${baseUrl}/api/health): Unauthenticated liveness check and build identity.`,
    `- [Outbound JSON Feed 1.1](${baseUrl}/api/v1/feeds/:schemaId.json): Read-only structured feed for any registered custom schema (\`?limit=50&since=<ISO>\`).`,
    `- [Outbound RSS 2.0 Feed](${baseUrl}/api/v1/feeds/:schemaId.rss): Read-only RSS 2.0 XML feed for any registered custom schema (\`?limit=50&since=<ISO>\`).`,
    '- [Agent Skill Guide](SKILL.md): Concise operational runbook and recipes for AI agents using Stream.',
    '',
    '## Authentication',
    '',
    '- Loopback (`127.0.0.1`, `::1`): no token required.',
    '- Remote callers: send `Authorization: Bearer <token>` (or `?token=<token>` for feed/WebSocket clients).',
    '- Token precedence: `STREAM_API_TOKEN` env var > `config.yaml` `api_token` > auto-generated `<dataDir>/api-token`.',
    '- Public read-only endpoints (no auth): `GET /api/health`, `GET /api/v1/openapi.json`, `GET /llms.txt`.',
    '',
    '## Core `/api/v1/*` Surface',
    '',
    '- `POST /api/v1/sources/import`: Parse Horizon/OPML/Substack/OSINT sources (`apply: true` persists idempotently).',
    '- `GET /api/v1/sources/imported` & `DELETE /api/v1/sources/imported/:sourceId`: Manage persisted imported sources.',
    '- `POST /api/v1/ingest/changedetection`: Ingest changedetection.io webhooks into a custom schema or belief graph.',
    '- `POST|GET /api/v1/schemas` & `POST|GET /api/v1/schemas/:schemaId/records`: Register custom JSON Schemas and write/query validated records (`?since=...`).',
    '- `POST|GET /api/v1/graph/beliefs` & `POST /api/v1/graph/decay`: Mutate, query (JSON/Markdown), and decay bi-temporal beliefs.',
    '- `POST|GET /api/v1/subscriptions`, `PATCH|DELETE /api/v1/subscriptions/:id`, `GET /api/v1/subscriptions/:id/deliveries`, `POST /api/v1/webhooks/dispatch`: Manage and dispatch HMAC-SHA256 signed webhooks.',
    '- `POST /api/v1/feedback`, `GET /api/v1/sources/health`, `POST /api/v1/sources/sandbox`, `POST /api/v1/intelligence/evaluate`: L2/L4/L5 intelligence and source reputation.',
    '- `GET /api/v1/feeds/:schemaId.json` & `GET /api/v1/feeds/:schemaId.rss`: Read-only JSON Feed 1.1 and RSS 2.0 feeds.',
    '',
  ].join('\n')
}
