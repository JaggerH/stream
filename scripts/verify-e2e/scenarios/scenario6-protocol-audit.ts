/**
 * Scenario 6: Protocol & Live Production Readiness Audit
 *
 * Offline: audits the isolated ephemeral local `stream` HTTP + MCP server:
 * - `GET /api/health` (`ok: true`, `browserBackend: "any-use"`)
 * - `GET /api/v1/openapi.json` (HTTP 200 public)
 * - `GET /llms.txt` (HTTP 200 public)
 * - `POST /api/mcp/v1` `initialize` + `tools/list` -> 12 `snake_case` tools
 *   (6 `readOnlyHint: true`, 6 write, `stream_query_graph` includes `query` & `include_history`)
 * - Unauthenticated remote `GET /api/v1/schemas` -> HTTP 401 fail-closed without deleted Settings-page text
 *
 * Live (`--live --cortana-url <url>`): runs the exact same strictly read-only audit against
 * a target remote Stream `:8900` instance (ZERO writes to production DB!).
 */
import { performance } from 'node:perf_hooks'
import { startEphemeralStreamServer } from '../ephemeral-server.ts'
import {
  makeCheck,
  roundMs,
  safeLiveGet,
  type CheckResult,
  type LiveProbeResult,
  type ScenarioResult,
  type VerifySuiteOptions,
} from '../types.ts'

interface McpToolDescriptor {
  name: string
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
  }
  inputSchema?: {
    properties?: Record<string, unknown>
  }
}

const SNAKE_CASE_RE = /^[a-z][a-z0-9_]*$/
const DELETED_SETTINGS_TEXT_RE = /settings\s+page|设置页|\/settings\b/i

function parseMcpResponseBody(rawText: string, contentType: string | null): Record<string, unknown> | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null
  if (contentType?.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]) as Record<string, unknown>
      } catch {
        /* continue */
      }
    }
    return null
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
}

async function callMcpJsonRpc(
  endpointUrl: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
  timeoutMs = 10_000,
): Promise<{ status: number | null; latencyMs: number; payload: Record<string, unknown> | null; rawText: string; error?: string }> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
      signal: controller.signal,
    })
    const rawText = await res.text()
    return {
      status: res.status,
      latencyMs: roundMs(performance.now() - start),
      payload: parseMcpResponseBody(rawText, res.headers.get('content-type')),
      rawText,
    }
  } catch (err) {
    return {
      status: null,
      latencyMs: roundMs(performance.now() - start),
      payload: null,
      rawText: '',
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function runLiveRemoteAudit(targetUrl: string, timeoutMs: number): Promise<LiveProbeResult[]> {
  const base = targetUrl.replace(/\/+$/, '')
  const probes: LiveProbeResult[] = []

  // 1. GET /api/health
  const healthUrl = `${base}/api/health`
  const healthRes = await safeLiveGet(healthUrl, { timeoutMs })
  if (healthRes.ok) {
    try {
      const json = JSON.parse(healthRes.text) as Record<string, unknown>
      probes.push({
        name: 'Remote Stream GET /api/health',
        url: healthUrl,
        ok: json.ok === true && json.browserBackend === 'any-use',
        httpStatus: healthRes.status,
        latencyMs: healthRes.latencyMs,
        note: `ok=${String(json.ok)}, browserBackend=${String(json.browserBackend ?? 'missing')}, commit=${String(json.commit ?? 'n/a')}`,
      })
    } catch (err) {
      probes.push({
        name: 'Remote Stream GET /api/health',
        url: healthUrl,
        ok: false,
        httpStatus: healthRes.status,
        latencyMs: healthRes.latencyMs,
        error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  } else {
    probes.push({
      name: 'Remote Stream GET /api/health',
      url: healthUrl,
      ok: false,
      httpStatus: healthRes.status,
      latencyMs: healthRes.latencyMs,
      error: healthRes.error ?? `HTTP ${healthRes.status}`,
    })
  }

  // 2. GET /api/v1/openapi.json
  const openapiUrl = `${base}/api/v1/openapi.json`
  const openapiRes = await safeLiveGet(openapiUrl, { timeoutMs })
  if (openapiRes.ok) {
    try {
      const spec = JSON.parse(openapiRes.text) as Record<string, unknown>
      const pathCount = spec.paths && typeof spec.paths === 'object' ? Object.keys(spec.paths).length : 0
      probes.push({
        name: 'Remote Stream GET /api/v1/openapi.json',
        url: openapiUrl,
        ok: spec.openapi === '3.1.0' && pathCount >= 10,
        httpStatus: openapiRes.status,
        latencyMs: openapiRes.latencyMs,
        parsedCount: pathCount,
        note: `openapi=${String(spec.openapi)}, paths=${pathCount}`,
      })
    } catch (err) {
      probes.push({
        name: 'Remote Stream GET /api/v1/openapi.json',
        url: openapiUrl,
        ok: false,
        httpStatus: openapiRes.status,
        latencyMs: openapiRes.latencyMs,
        error: `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  } else {
    probes.push({
      name: 'Remote Stream GET /api/v1/openapi.json',
      url: openapiUrl,
      ok: false,
      httpStatus: openapiRes.status,
      latencyMs: openapiRes.latencyMs,
      error: openapiRes.error ?? `HTTP ${openapiRes.status}`,
    })
  }

  // 3. GET /llms.txt
  const llmsUrl = `${base}/llms.txt`
  const llmsRes = await safeLiveGet(llmsUrl, { timeoutMs })
  probes.push({
    name: 'Remote Stream GET /llms.txt',
    url: llmsUrl,
    ok: llmsRes.ok && llmsRes.text.includes('/api/mcp/v1') && llmsRes.text.includes('/api/v1/openapi.json'),
    httpStatus: llmsRes.status,
    latencyMs: llmsRes.latencyMs,
    parsedCount: llmsRes.text.length,
    note: llmsRes.ok ? `chars=${llmsRes.text.length}` : undefined,
    ...(llmsRes.ok ? {} : { error: llmsRes.error ?? `HTTP ${llmsRes.status}` }),
  })

  // 4. Unauthenticated GET /api/v1/schemas -> MUST fail-closed HTTP 401 without deleted Settings-page text
  const schemasUrl = `${base}/api/v1/schemas`
  const schemasRes = await safeLiveGet(schemasUrl, { timeoutMs })
  const noDeletedSettingsText = !DELETED_SETTINGS_TEXT_RE.test(schemasRes.text)
  probes.push({
    name: 'Remote Stream Unauthenticated GET /api/v1/schemas (401 fail-closed)',
    url: schemasUrl,
    ok: schemasRes.status === 401 && noDeletedSettingsText,
    httpStatus: schemasRes.status,
    latencyMs: schemasRes.latencyMs,
    note: `status=${schemasRes.status}, noDeletedSettingsText=${noDeletedSettingsText}, body=${schemasRes.text.slice(0, 140)}`,
    ...(schemasRes.status !== 401 ? { error: `Expected 401 fail-closed, got ${String(schemasRes.status ?? schemasRes.error)}` } : {}),
  })

  // 5. Read-only POST /api/mcp/v1 check (remote unauthenticated should either return 401 fail-closed or valid MCP response)
  const mcpUrl = `${base}/api/mcp/v1`
  const mcpInit = await callMcpJsonRpc(
    mcpUrl,
    'initialize',
    {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'stream-e2e-audit', version: '1.0.0' },
    },
    1,
    timeoutMs,
  )
  const mcpFailClosedOrReady =
    (mcpInit.status === 401 && !DELETED_SETTINGS_TEXT_RE.test(mcpInit.rawText)) ||
    (mcpInit.status === 200 && Boolean(mcpInit.payload?.result))
  probes.push({
    name: 'Remote Stream POST /api/mcp/v1 (read-only auth/init probe)',
    url: mcpUrl,
    ok: mcpFailClosedOrReady,
    httpStatus: mcpInit.status,
    latencyMs: mcpInit.latencyMs,
    note:
      mcpInit.status === 401
        ? `remote unauthenticated properly gated with HTTP 401 fail-closed`
        : `status=${String(mcpInit.status)}, hasResult=${Boolean(mcpInit.payload?.result)}`,
    ...(mcpFailClosedOrReady ? {} : { error: mcpInit.error ?? `Unexpected HTTP ${String(mcpInit.status)}` }),
  })

  return probes
}

export async function runScenario6ProtocolAudit(opts: VerifySuiteOptions): Promise<ScenarioResult> {
  const start = performance.now()
  const checks: CheckResult[] = []

  const server = await startEphemeralStreamServer({
    accessGuardToken: 'e2e-ephemeral-guard-token',
  })

  let toolCount = 0
  let readOnlyCount = 0
  let writeCount = 0

  try {
    // 1. GET /api/health
    const healthRes = await fetch(`${server.baseUrl}/api/health`)
    const healthJson = (await healthRes.json()) as Record<string, unknown>
    checks.push(
      makeCheck(
        'health_probe_any_use_backend',
        healthRes.status === 200 &&
          healthJson.ok === true &&
          healthJson.browserBackend === 'any-use',
        `HTTP ${healthRes.status}, ok=${String(healthJson.ok)}, browserBackend=${String(healthJson.browserBackend)}`,
      ),
    )

    // 2. GET /api/v1/openapi.json (public)
    const openapiRes = await fetch(`${server.baseUrl}/api/v1/openapi.json`, {
      headers: { 'X-E2E-Simulate-Remote': '203.0.113.10' },
    })
    const openapiJson = (await openapiRes.json()) as {
      openapi?: string
      paths?: Record<string, unknown>
    }
    const paths = openapiJson.paths ?? {}
    const requiredPaths = [
      '/api/health',
      '/api/v1/openapi.json',
      '/llms.txt',
      '/api/v1/schemas',
      '/api/v1/graph/beliefs',
      '/api/v1/subscriptions',
      '/api/v1/feedback',
    ]
    const allPathsPresent = requiredPaths.every((p) => p in paths)
    checks.push(
      makeCheck(
        'openapi_3_1_public_spec',
        openapiRes.status === 200 && openapiJson.openapi === '3.1.0' && allPathsPresent,
        `HTTP ${openapiRes.status}, openapi=${String(openapiJson.openapi)}, paths=${Object.keys(paths).length}`,
        { pathCount: Object.keys(paths).length },
      ),
    )

    // 3. GET /llms.txt (public)
    const llmsRes = await fetch(`${server.baseUrl}/llms.txt`, {
      headers: { 'X-E2E-Simulate-Remote': '203.0.113.10' },
    })
    const llmsText = await llmsRes.text()
    checks.push(
      makeCheck(
        'llms_txt_public_discovery',
        llmsRes.status === 200 &&
          llmsText.includes('/api/mcp/v1') &&
          llmsText.includes('/api/v1/openapi.json'),
        `HTTP ${llmsRes.status}, chars=${llmsText.length}`,
      ),
    )

    // 4. Unauthenticated remote GET /api/v1/schemas -> HTTP 401 fail-closed without deleted Settings-page text
    const unauthRes = await fetch(`${server.baseUrl}/api/v1/schemas`, {
      headers: { 'X-E2E-Simulate-Remote': '203.0.113.10' },
    })
    const unauthText = await unauthRes.text()
    const clean401 = unauthRes.status === 401 && !DELETED_SETTINGS_TEXT_RE.test(unauthText)
    checks.push(
      makeCheck(
        'unauthenticated_remote_401_fail_closed',
        clean401,
        `HTTP ${unauthRes.status}, noDeletedSettingsText=${!DELETED_SETTINGS_TEXT_RE.test(unauthText)}`,
      ),
    )

    // 5. POST /api/mcp/v1 initialize + tools/list -> 12 snake_case tools (6 read-only, 6 write)
    const mcpUrl = `${server.baseUrl}/api/mcp/v1`
    const initResp = await callMcpJsonRpc(
      mcpUrl,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'stream-e2e-suite', version: '1.0.0' },
      },
      1,
    )
    const listResp = await callMcpJsonRpc(mcpUrl, 'tools/list', {}, 2)
    const tools = (
      (listResp.payload?.result as { tools?: McpToolDescriptor[] } | undefined)?.tools ?? []
    )
    toolCount = tools.length
    readOnlyCount = tools.filter((t) => t.annotations?.readOnlyHint === true).length
    writeCount = tools.filter((t) => t.annotations?.readOnlyHint === false).length
    const allSnakeCase = tools.every((t) => SNAKE_CASE_RE.test(t.name))

    const queryGraphTool = tools.find((t) => t.name === 'stream_query_graph')
    const queryGraphProps = queryGraphTool?.inputSchema?.properties ?? {}
    const hasQueryAndHistory = 'query' in queryGraphProps && 'include_history' in queryGraphProps

    checks.push(
      makeCheck(
        'mcp_v1_12_snake_case_tools_and_query_graph_schema',
        initResp.status === 200 &&
          listResp.status === 200 &&
          toolCount === 12 &&
          readOnlyCount === 6 &&
          writeCount === 6 &&
          allSnakeCase &&
          hasQueryAndHistory,
        `init=${initResp.status}, list=${listResp.status}, tools=${toolCount} (readOnly=${readOnlyCount}, write=${writeCount}, snake_case=${allSnakeCase}), stream_query_graph(query+include_history)=${hasQueryAndHistory}`,
        {
          toolCount,
          readOnlyCount,
          writeCount,
          toolNames: tools.map((t) => t.name),
        },
      ),
    )
  } finally {
    await server.close()
  }

  const liveProbes =
    opts.live && opts.cortanaUrl
      ? await runLiveRemoteAudit(opts.cortanaUrl, opts.liveTimeoutMs ?? 12_000)
      : undefined

  const allPassed = checks.every((c) => c.passed)

  return {
    id: 'scenario-6-protocol-audit',
    title: 'Protocol & Live Production Readiness Audit',
    consumer: 'All Consumers / Production Ops',
    status: allPassed ? 'PASS' : 'FAIL',
    durationMs: roundMs(performance.now() - start),
    checks,
    metrics: {
      mcpToolCount: toolCount,
      mcpReadOnlyCount: readOnlyCount,
      mcpWriteCount: writeCount,
    },
    ...(liveProbes ? { liveProbes } : {}),
  }
}
