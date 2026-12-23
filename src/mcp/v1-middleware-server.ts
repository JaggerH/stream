/**
 * Stream M4-A — Dedicated 12-tool Middleware-Only MCP Server (`name: "stream-middleware"`).
 *
 * Mounted on `ALL /api/mcp/v1` and `ALL /api/mcp?profile=middleware` via `src/http/mcp-mount.ts`,
 * and runnable over stdio via `startMiddlewareStdio`.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  buildMiddlewareToolSpecs,
  MIDDLEWARE_MCP_TOOL_NAMES,
  MIDDLEWARE_READ_ONLY_TOOL_NAMES,
  MIDDLEWARE_WRITE_TOOL_NAMES,
  type MiddlewareMcpDeps,
  type MiddlewareMcpToolName,
  type MiddlewareToolSpec,
} from './v1-middleware-tools.ts'

export {
  buildMiddlewareToolSpecs,
  MIDDLEWARE_MCP_TOOL_NAMES,
  MIDDLEWARE_READ_ONLY_TOOL_NAMES,
  MIDDLEWARE_WRITE_TOOL_NAMES,
  type MiddlewareMcpDeps,
  type MiddlewareMcpToolName,
  type MiddlewareToolSpec,
}

export function createMiddlewareMcpServer(deps: MiddlewareMcpDeps): McpServer {
  const server = new McpServer({ name: 'stream-middleware', version: '1.0.0' })

  for (const spec of buildMiddlewareToolSpecs(deps)) {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.schema,
        annotations: spec.annotations,
      },
      async (args) => {
        try {
          const result = await spec.invoke(args as Record<string, unknown>)
          return result.isError
            ? { content: result.content, isError: true }
            : { content: result.content }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return {
            content: [{ type: 'text', text: message }],
            isError: true,
          }
        }
      },
    )
  }

  return server
}

/** Connect the clean 12-tool middleware MCP server over stdio. */
export async function startMiddlewareStdio(deps: MiddlewareMcpDeps): Promise<McpServer> {
  const server = createMiddlewareMcpServer(deps)
  await server.connect(new StdioServerTransport())
  return server
}
