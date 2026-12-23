import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TrafilaturaWorker, TrafilaturaWorkerPool } from './trafilatura-worker.ts'

const activeWorkers: Array<{ dispose(): Promise<void> }> = []
const tempDirs: string[] = []

function track<T extends { dispose(): Promise<void> }>(w: T): T {
  activeWorkers.push(w)
  return w
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stream-traf-worker-test-'))
  tempDirs.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000, stepMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return predicate()
}

/**
 * Node-based fake stdio JSON-lines worker speaking the exact same protocol as the
 * embedded Python worker, so unit tests run in CI with zero Python dependency.
 */
function createFakeWorkerScript(dir: string, stateFile?: string): string {
  const scriptPath = join(dir, 'fake-worker.mjs')
  const statePathLiteral = JSON.stringify(stateFile ?? '')
  writeFileSync(
    scriptPath,
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const stateFile = ${statePathLiteral}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

process.stderr.write('fake-worker stderr startup notice\\n')
send({ ready: true, pid: process.pid, version: 'fake-2.4.0' })

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  const req = JSON.parse(trimmed)
  if (req.cmd === 'shutdown') {
    send({ id: req.id, ok: true, pid: process.pid, shutdown: true })
    process.exit(0)
  }

  const html = String(req.html ?? '')
  const url = String(req.url ?? '')

  if (html.includes('HANG_ME')) {
    // Intentionally never reply to simulate a hung extractor
    return
  }

  if (html.includes('CRASH_ALWAYS')) {
    process.exit(1)
  }

  if (html.includes('CRASH_ONCE') && stateFile) {
    const count = existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) : 0
    writeFileSync(stateFile, String(count + 1))
    if (count === 0) {
      process.exit(1)
    }
  }

  if (html.includes('BAD_JSON_FRAME')) {
    process.stdout.write('not-valid-json\\n')
    return
  }

  if (html.includes('DELAY_MS=')) {
    const m = html.match(/DELAY_MS=(\\d+)/)
    const ms = m ? Number(m[1]) : 50
    await new Promise((r) => setTimeout(r, ms))
  }

  if (html.includes('RETURN_EMPTY')) {
    send({ id: req.id, ok: true, pid: process.pid, result: null })
    return
  }

  if (html.includes('EXTRACT_ERROR')) {
    send({ id: req.id, ok: false, pid: process.pid, error: 'extract_error', detail: 'simulated' })
    return
  }

  send({
    id: req.id,
    ok: true,
    pid: process.pid,
    result: {
      text: 'Extracted from ' + url + ' :: ' + html.slice(0, 40),
      title: 'Title for ' + url,
      author: 'Author ' + req.id,
      date: '2026-12-23',
      excerpt: 'Excerpt ' + req.id,
      image: 'https://example.com/img-' + req.id + '.jpg',
    },
  })
})
`.trim(),
  )
  return scriptPath
}

function createImportErrorScript(dir: string): string {
  const scriptPath = join(dir, 'import-error-worker.mjs')
  writeFileSync(
    scriptPath,
    `
process.stdout.write(JSON.stringify({
  ready: false,
  pid: process.pid,
  error: 'trafilatura_import_error',
  detail: "No module named 'trafilatura'",
}) + '\\n')
process.exit(3)
`.trim(),
  )
  return scriptPath
}

afterEach(async () => {
  while (activeWorkers.length > 0) {
    const w = activeWorkers.pop()!
    await w.dispose()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TrafilaturaWorker (persistent JSON-lines stdio)', () => {
  it('starts lazily on demand and does not spawn on construction or empty HTML', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
    }))

    expect(worker.stats().state).toBe('idle')
    expect(worker.stats().spawns).toBe(0)
    expect(worker.pid).toBeNull()

    // Empty HTML should not spawn a process either
    expect(await worker.extract('   ', 'https://example.com/empty')).toBeNull()
    expect(worker.stats().spawns).toBe(0)
  })

  it('reuses the exact same PID across sequential and concurrent requests without interleaving', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
      idleTimeoutMs: 60_000,
    }))

    // Sequential calls
    const r1 = await worker.extractWithMeta('<article>Page 1</article>', 'https://example.com/1')
    const r2 = await worker.extractWithMeta('<article>Page 2</article>', 'https://example.com/2')
    expect(r1.result?.text).toContain('https://example.com/1')
    expect(r2.result?.text).toContain('https://example.com/2')
    expect(r1.workerPid).toBeTypeOf('number')
    expect(r2.workerPid).toBe(r1.workerPid)
    expect(worker.stats().spawns).toBe(1)

    // Concurrent calls — serialized cleanly with exact URL correlation
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        worker.extractWithMeta(
          `<article>DELAY_MS=${(8 - i) * 4} payload-${i}</article>`,
          `https://example.com/c/${i}`,
        ),
      ),
    )

    for (let i = 0; i < concurrent.length; i++) {
      expect(concurrent[i].workerPid).toBe(r1.workerPid)
      expect(concurrent[i].result?.text).toContain(`https://example.com/c/${i}`)
      expect(concurrent[i].result?.title).toBe(`Title for https://example.com/c/${i}`)
    }

    const stats = worker.stats()
    expect(stats.spawns).toBe(1)
    expect(stats.requests).toBe(10)
    expect(stats.succeeded).toBe(10)
    expect(stats.version).toBe('fake-2.4.0')
    expect(stats.recentStderr).toContain('fake-worker stderr startup notice')
  })

  it('auto-reaps idle worker after idleTimeoutMs and transparently respawns on later request', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
      idleTimeoutMs: 80,
    }))

    const first = await worker.extractWithMeta('<article>First</article>', 'https://example.com/first')
    const firstPid = first.workerPid!
    expect(firstPid).toBeGreaterThan(0)
    expect(isPidAlive(firstPid)).toBe(true)

    const reaped = await waitFor(() => worker.stats().idleReaps === 1 && !isPidAlive(firstPid), 2_000)
    expect(reaped).toBe(true)
    expect(worker.stats().state).toBe('idle')
    expect(worker.pid).toBeNull()

    const second = await worker.extractWithMeta('<article>Second</article>', 'https://example.com/second')
    expect(second.result?.text).toContain('https://example.com/second')
    expect(second.workerPid).toBeTypeOf('number')
    expect(second.workerPid).not.toBe(firstPid)
    expect(worker.stats().spawns).toBe(2)
  })

  it('kills hung worker on per-request timeout and recovers cleanly for queued and subsequent requests', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
      requestTimeoutMs: 120,
      idleTimeoutMs: 60_000,
    }))

    const warm = await worker.extractWithMeta('<article>Warm</article>', 'https://example.com/warm')
    const hungPid = warm.workerPid!

    // Launch a hanging request and a queued normal request behind it
    const [hung, recovered] = await Promise.all([
      worker.extractWithMeta('<article>HANG_ME</article>', 'https://example.com/hang'),
      worker.extractWithMeta('<article>After hang</article>', 'https://example.com/after-hang'),
    ])

    expect(hung.result).toBeNull()
    expect(hung.error).toBe('request_timeout')
    expect(recovered.result?.text).toContain('https://example.com/after-hang')
    expect(recovered.workerPid).toBeTypeOf('number')
    expect(recovered.workerPid).not.toBe(hungPid)

    const hungDead = await waitFor(() => !isPidAlive(hungPid), 1_500)
    expect(hungDead).toBe(true)
    expect(worker.stats().timeouts).toBe(1)
    expect(worker.stats().spawns).toBe(2)
  })

  it('recovers transparently after unexpected idle crash and mid-flight crash (with bounded retry)', async () => {
    const dir = makeTempDir()
    const stateFile = join(dir, 'crash-count.txt')
    const script = createFakeWorkerScript(dir, stateFile)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
      maxCrashRetries: 1,
      idleTimeoutMs: 60_000,
    }))

    // 1. Crash while idle (external SIGKILL)
    const first = await worker.extractWithMeta('<article>Before kill</article>', 'https://example.com/a')
    const pid1 = first.workerPid!
    process.kill(pid1, 'SIGKILL')
    const noticed = await waitFor(() => worker.stats().state === 'idle' && worker.stats().crashes >= 1, 1_500)
    expect(noticed).toBe(true)

    const second = await worker.extractWithMeta('<article>After kill</article>', 'https://example.com/b')
    expect(second.result?.text).toContain('https://example.com/b')
    expect(second.workerPid).not.toBe(pid1)

    // 2. Crash mid-flight once -> auto-retries once and succeeds transparently
    const retried = await worker.extractWithMeta('<article>CRASH_ONCE</article>', 'https://example.com/c')
    expect(retried.result?.text).toContain('https://example.com/c')
    expect(Number(readFileSync(stateFile, 'utf8'))).toBe(2)

    // 3. Always crashing input -> bounded by maxCrashRetries (returns null, never loops infinitely)
    const alwaysCrash = await worker.extractWithMeta('<article>CRASH_ALWAYS</article>', 'https://example.com/d')
    expect(alwaysCrash.result).toBeNull()

    // 4. Worker still recovers cleanly for the next healthy request
    const healthy = await worker.extractWithMeta('<article>Healthy again</article>', 'https://example.com/e')
    expect(healthy.result?.text).toContain('https://example.com/e')
  })

  it('keeps warm worker alive on empty extraction or per-page extract_error, and recovers from malformed JSON', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
      maxCrashRetries: 0,
    }))

    const r1 = await worker.extractWithMeta('<article>OK</article>', 'https://example.com/ok')
    const pid1 = r1.workerPid!

    const rEmpty = await worker.extractWithMeta('RETURN_EMPTY', 'https://example.com/empty')
    expect(rEmpty.result).toBeNull()
    expect(rEmpty.workerPid).toBe(pid1)

    const rErr = await worker.extractWithMeta('EXTRACT_ERROR', 'https://example.com/err')
    expect(rErr.result).toBeNull()
    expect(rErr.error).toBe('extract_error')
    expect(rErr.workerPid).toBe(pid1)
    expect(worker.stats().spawns).toBe(1)

    // Malformed protocol frame kills bad worker and recovers on next request
    const rBad = await worker.extractWithMeta('BAD_JSON_FRAME', 'https://example.com/bad')
    expect(rBad.result).toBeNull()
    const rAfter = await worker.extractWithMeta('<article>Recovered</article>', 'https://example.com/rec')
    expect(rAfter.result?.text).toContain('https://example.com/rec')
    expect(rAfter.workerPid).not.toBe(pid1)
  })

  it('degrades cleanly to null on missing binary or trafilatura import error without infinite retries', async () => {
    const missing = track(new TrafilaturaWorker({
      pythonBin: '/nonexistent/python-binary-for-p1-4-test',
      unavailableCooldownMs: 60_000,
    }))

    const m1 = await missing.extractWithMeta('<article>Hello</article>', 'https://example.com/1')
    expect(m1.result).toBeNull()
    expect(missing.stats().unavailable).toBe(true)
    expect(missing.stats().spawns).toBe(1)

    // Second call within cooldown short-circuits without spawning again
    const m2 = await missing.extractWithMeta('<article>Hello 2</article>', 'https://example.com/2')
    expect(m2.result).toBeNull()
    expect(missing.stats().spawns).toBe(1)

    // Missing trafilatura module (ready: false, exit code 3)
    const dir = makeTempDir()
    const importErrScript = createImportErrorScript(dir)
    const missingMod = track(new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [importErrScript],
      unavailableCooldownMs: 60_000,
    }))

    const i1 = await missingMod.extractWithMeta('<article>Hello</article>', 'https://example.com/3')
    expect(i1.result).toBeNull()
    expect(i1.error).toContain('trafilatura_import_error')
    expect(missingMod.stats().unavailable).toBe(true)
    expect(missingMod.stats().spawns).toBe(1)

    const i2 = await missingMod.extractWithMeta('<article>Hello</article>', 'https://example.com/4')
    expect(i2.result).toBeNull()
    expect(missingMod.stats().spawns).toBe(1)
  })

  it('dispose() terminates child cleanly leaving zero orphan processes', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const worker = new TrafilaturaWorker({
      pythonBin: process.execPath,
      spawnArgs: [script],
    })

    const res = await worker.extractWithMeta('<article>Alive</article>', 'https://example.com/alive')
    const pid = res.workerPid!
    expect(isPidAlive(pid)).toBe(true)

    await worker.dispose()
    expect(isPidAlive(pid)).toBe(false)
    expect(worker.stats().state).toBe('disposed')
    expect(await worker.extract('<article>After dispose</article>', 'https://example.com/dead')).toBeNull()
    expect(worker.stats().spawns).toBe(1)
  })

  it('unref() allows Node to exit promptly without hanging on idleTimeoutMs and leaves zero orphans', async () => {
    const dir = makeTempDir()
    const fakeWorker = createFakeWorkerScript(dir)
    const workerModulePath = fileURLToPath(new URL('./trafilatura-worker.ts', import.meta.url))
    const driver = join(dir, 'exit-driver.mts')
    writeFileSync(
      driver,
      `
import { TrafilaturaWorker } from ${JSON.stringify(workerModulePath)}
const w = new TrafilaturaWorker({
  pythonBin: process.execPath,
  spawnArgs: [${JSON.stringify(fakeWorker)}],
  idleTimeoutMs: 60_000,
})
const meta = await w.extractWithMeta('<article>Exit cleanly</article>', 'https://example.com/exit')
process.stdout.write(JSON.stringify({ pid: meta.workerPid, text: meta.result?.text }) + '\\n')
// Intentionally do NOT call w.dispose() — event loop must exit immediately and exit hook must reap worker
`.trim(),
    )

    const tsxBin = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url))
    const t0 = Date.now()
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(tsxBin, [driver], { timeout: 5_000 }, (err, out, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr}`))
        else resolve(out)
      })
    })
    const elapsedMs = Date.now() - t0
    expect(elapsedMs).toBeLessThan(5_000)

    const parsed = JSON.parse(stdout.trim()) as { pid: number; text: string }
    expect(parsed.text).toContain('https://example.com/exit')
    expect(parsed.pid).toBeGreaterThan(0)
    const dead = await waitFor(() => !isPidAlive(parsed.pid), 1_500)
    expect(dead).toBe(true)
  })
})

describe('TrafilaturaWorkerPool', () => {
  it('scales lazily up to poolSize under concurrency and disposes all workers cleanly', async () => {
    const dir = makeTempDir()
    const script = createFakeWorkerScript(dir)
    const pool = track(new TrafilaturaWorkerPool({
      pythonBin: process.execPath,
      spawnArgs: [script],
      poolSize: 2,
    }))

    expect(pool.stats().spawns).toBe(0)

    // Single sequential request only spawns 1 worker
    const first = await pool.extractWithMeta('<article>One</article>', 'https://example.com/1')
    expect(first.result?.text).toContain('https://example.com/1')
    expect(pool.stats().spawns).toBe(1)

    // Two concurrent slow requests scale pool lazily to 2 workers
    const [a, b] = await Promise.all([
      pool.extractWithMeta('<article>DELAY_MS=80 A</article>', 'https://example.com/a'),
      pool.extractWithMeta('<article>DELAY_MS=80 B</article>', 'https://example.com/b'),
    ])
    expect(a.result?.text).toContain('https://example.com/a')
    expect(b.result?.text).toContain('https://example.com/b')
    expect(a.workerPid).not.toBe(b.workerPid)
    expect(pool.stats().spawns).toBe(2)

    const pids = pool.stats().pids
    expect(pids.length).toBe(2)

    await pool.dispose()
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false)
    }
  })
})
