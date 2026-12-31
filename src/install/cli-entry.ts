/**
 * `stream` 命令的入口（被 `scripts/build-cli.mjs` 打成 `cli/bin/stream.mjs`，也可经 `tsx src/install/cli.ts` 直接调用）。
 *
 * 子命令（`init` / `mcp` / `import` / `read` / `query` / `doctor` / `skills` / `add` / `remove` /
 * `update` / `restart` / `recipe` / `cdp-bind`）在起后端**之前**分叉出去：它们不 chdir 到资源目录、
 * 也不 import `server.mjs`。只有 `serve`（或裸 `stream`）起 Headless 后端。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync, mkdirSync } from 'node:fs'
import { parseCliArgs, envForServer, defaultDataDir, HELP } from './cli.ts'

declare const __STREAM_CLI_VERSION__: string | undefined

const opts = parseCliArgs(process.argv.slice(2))

if (opts.unknown.length) {
  console.error(`stream: 不认识的参数 ${opts.unknown.join(' ')}\n`)
  console.error(HELP)
  process.exit(2)
}
if (opts.help) {
  console.log(HELP)
  process.exit(0)
}
if (opts.version) {
  console.log(typeof __STREAM_CLI_VERSION__ === 'string' ? __STREAM_CLI_VERSION__ : 'dev')
  process.exit(0)
}
if (opts.error) {
  console.error(`stream: ${opts.error}\n`)
  process.exit(2)
}

if (opts.command && opts.command.kind !== 'serve') {
  if (opts.command.kind === 'init') {
    const { runInitCommand } = await import('./init-command.ts')
    const result = runInitCommand(opts.command, {
      env: process.env,
      dataDir: opts.dataDir,
      port: opts.port,
    })
    process.exitCode = result.exitCode
  } else if (opts.command.kind === 'mcp') {
    // **stdout 从这一刻起只有 JSON-RPC**：日志一律走 stderr（runMcpCommand 自己守着这条）。
    const { runMcpCommand } = await import('./mcp-command.ts')
    const env = { ...process.env }
    if (opts.port) env.STREAM_BACKEND_URL = `http://127.0.0.1:${opts.port}`
    if (opts.dataDir) env.STREAM_DATA_DIR = opts.dataDir
    await runMcpCommand({ env, ...(opts.command.profile ? { profile: opts.command.profile } : {}) })
  } else if (opts.command.kind === 'import') {
    const { runImportCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runImportCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'read') {
    const { runReadCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runReadCommand(opts.command, { env: process.env })
  } else if (opts.command.kind === 'query') {
    const { runQueryCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runQueryCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'doctor') {
    const { runDoctorCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runDoctorCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'cycle') {
    const { runCycleCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runCycleCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'digest') {
    const { runDigestCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runDigestCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'export-pack') {
    const { runExportPackCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runExportPackCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'eval-accuracy') {
    const { runEvalAccuracyCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runEvalAccuracyCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'collect-api-economics') {
    const { runCollectApiEconomicsCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runCollectApiEconomicsCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'collect-primary-market') {
    const { runCollectPrimaryMarketCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runCollectPrimaryMarketCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'export-hotfix') {
    const { runExportHotfixCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runExportHotfixCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'skills-install') {
    const { runSkillsInstallCommand } = await import('./middleware-cli.ts')
    process.exitCode = await runSkillsInstallCommand(opts.command, {
      env: process.env,
      port: opts.port,
      dataDir: opts.dataDir,
    })
  } else if (opts.command.kind === 'recipe-run') {
    const { runRecipeRunCommand } = await import('./recipe-run.ts')
    const { DEFAULT_BACKEND_URL } = await import('./mcp-command.ts')
    const backendUrl = opts.port ? `http://127.0.0.1:${opts.port}` : (process.env.STREAM_BACKEND_URL ?? DEFAULT_BACKEND_URL)
    process.exitCode = await runRecipeRunCommand(opts.command, { backendUrl, apiToken: process.env.STREAM_API_TOKEN })
  } else if (opts.command.kind === 'recipe-contribute') {
    const { runRecipeContributeCommand } = await import('./recipe-contribute.ts')
    process.exitCode = await runRecipeContributeCommand(opts.command, {
      dataDir: opts.dataDir,
      selfEntry: process.argv[1],
      streamVersion: typeof __STREAM_CLI_VERSION__ === 'string' ? __STREAM_CLI_VERSION__ : 'dev',
    })
  } else if (opts.command.kind === 'cdp-bind') {
    const { runCdpBindCommand } = await import('./cdp-bind-command.ts')
    process.exitCode = await runCdpBindCommand(opts.command)
  } else {
    const { runAddCommand, runRemoveCommand, runUpdateCommand, runRestartCommand } = await import('./add-command.ts')
    const env = { ...process.env }
    if (opts.port) env.STREAM_BACKEND_URL = `http://127.0.0.1:${opts.port}`
    const shared = { env, dataDir: opts.dataDir, selfEntry: process.argv[1] }
    process.exitCode = opts.command.kind === 'restart'
      ? await runRestartCommand(opts.command, shared)
      : opts.command.kind === 'add'
        ? await runAddCommand(opts.command, { ...shared, restartFlag: opts.command.restart })
        : opts.command.kind === 'update'
          ? await runUpdateCommand(opts.command, { ...shared, restartFlag: opts.command.restart })
          : await runRemoveCommand(opts.command, { ...shared, restartFlag: opts.command.restart })
  }
} else {
  const here = dirname(fileURLToPath(import.meta.url))
  const packagedResources = join(here, '..', 'resources')
  const packagedServer = join(packagedResources, 'server.mjs')
  const sourceServer = join(here, '..', 'serve.ts')

  const dataDir = opts.dataDir ?? defaultDataDir()
  mkdirSync(dataDir, { recursive: true })
  Object.assign(process.env, envForServer(opts))

  const port = process.env.STREAM_PORT ?? '8900'
  const host = process.env.STREAM_HOST ?? '::'

  if (existsSync(packagedServer)) {
    // **cwd 必须是资源目录**：发行包后端按相对路径找内置包和那份 job 清单。
    process.chdir(packagedResources)
    console.log(`[stream] Headless middleware dataDir=${dataDir} listen=${host}:${port} (HTTP /api/v1/*, MCP /api/mcp/v1)`)
    await import(pathToFileURL(packagedServer).href)
  } else if (existsSync(sourceServer)) {
    console.log(`[stream] Headless middleware (source) dataDir=${dataDir} listen=${host}:${port} (HTTP /api/v1/*, MCP /api/mcp/v1)`)
    await import(pathToFileURL(sourceServer).href)
  } else {
    console.error(`stream: 找不到后端入口（${packagedServer} 或 ${sourceServer}）——包可能是空壳，请重装 @streamapp/stream`)
    process.exit(1)
  }
}
