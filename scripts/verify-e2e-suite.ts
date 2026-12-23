/**
 * CLI entrypoint for the reproducible 6-scenario multi-consumer E2E verification
 * suite (`pnpm verify:e2e`).
 *
 * Flags:
 *   --live                 Enable strictly read-only real-world public probes
 *   --target-url <url>     Optional remote Stream base URL for Scenario 6 live read-only audit
 *                          (also accepts `--cortana-url <url>`)
 *   --json-out <path>      Write deterministic JSON scorecard to path
 *   --md-out <path>        Write Markdown scorecard to path
 *   --timeout-ms <ms>      Per-request timeout for live probes (default 12000)
 */
import { formatScorecardTable, runVerifySuite } from './verify-e2e/runner.ts'
import type { VerifySuiteOptions } from './verify-e2e/types.ts'

function parseArgs(argv: string[]): VerifySuiteOptions {
  const opts: VerifySuiteOptions = { live: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--live') {
      opts.live = true
    } else if ((arg === '--cortana-url' || arg === '--target-url') && argv[i + 1]) {
      opts.cortanaUrl = argv[++i]
    } else if (arg.startsWith('--cortana-url=')) {
      opts.cortanaUrl = arg.slice('--cortana-url='.length)
    } else if (arg.startsWith('--target-url=')) {
      opts.cortanaUrl = arg.slice('--target-url='.length)
    } else if (arg === '--json-out' && argv[i + 1]) {
      opts.jsonOut = argv[++i]
    } else if (arg.startsWith('--json-out=')) {
      opts.jsonOut = arg.slice('--json-out='.length)
    } else if (arg === '--md-out' && argv[i + 1]) {
      opts.mdOut = argv[++i]
    } else if (arg.startsWith('--md-out=')) {
      opts.mdOut = arg.slice('--md-out='.length)
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const n = Number(argv[++i])
      if (Number.isFinite(n) && n > 0) opts.liveTimeoutMs = n
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: pnpm verify:e2e [-- --live] [--target-url <url>] [--json-out <path>] [--md-out <path>]',
          '',
          'Modes:',
          '  (default)  Offline deterministic 6-scenario verification (0 external network, <15s)',
          '  --live     Offline suite + strictly read-only real public & optional remote Stream probes',
        ].join('\n'),
      )
      process.exit(0)
    }
  }
  return opts
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const report = await runVerifySuite(opts)
  console.log(formatScorecardTable(report))
  if (opts.jsonOut) console.log(`\nJSON scorecard written to: ${opts.jsonOut}`)
  if (opts.mdOut) console.log(`Markdown scorecard written to: ${opts.mdOut}`)
  process.exit(report.summary.failedScenarios === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('[verify-e2e] fatal error:', err)
  process.exit(1)
})
