/**
 * Persistent stdio JSON-lines worker (and bounded pool) for Python `trafilatura`.
 *
 * Eliminates the ~400ms+ Python interpreter + library import cold start per URL by keeping
 * a warm child process alive across requests:
 *  - Lazy on-demand startup: spawns nothing until `extract()` is actually called.
 *  - Ready handshake + single-flight serialized queue with request ID correlation so
 *    concurrent callers never interleave stdout or corrupt framing.
 *  - Idle auto-reap with `.unref()` timer & unref'd idle stdio handles so Node.js / Vitest
 *    processes exit cleanly without waiting for idle timeout.
 *  - Per-request timeout that kills & recycles a hung worker cleanly.
 *  - Transparent crash recovery (bounded retry, never infinite loop) and graceful `null`
 *    degradation when Python or the `trafilatura` module is missing.
 *  - Explicit `dispose()` + process exit cleanup hook leaving zero orphan Python processes.
 *
 * Note: This module intentionally never reads environment variables directly; callers pass
 * explicit configuration via `TrafilaturaWorkerOptions`.
 */

import { spawn, type ChildProcess } from 'node:child_process'

export interface TrafilaturaResult {
  text: string
  title?: string
  author?: string
  date?: string
  excerpt?: string
  image?: string
}

export type TrafilaturaWorkerState = 'idle' | 'starting' | 'ready' | 'disposed'

export interface TrafilaturaWorkerOptions {
  /** Python binary (or custom executable in tests). Default: `'python3'`. */
  pythonBin?: string
  /** Override spawn arguments (primarily for tests using a fake stdio worker). */
  spawnArgs?: string[]
  /** Idle auto-reap timeout in ms (`<= 0` disables idle reap). Default: `60_000`. */
  idleTimeoutMs?: number
  /** Per-request timeout in ms. Default: `10_000`. */
  requestTimeoutMs?: number
  /** Startup / ready handshake timeout in ms. Default: `10_000`. */
  startupTimeoutMs?: number
  /** Bounded retries when an already-warm worker crashes mid-request. Default: `1`. */
  maxCrashRetries?: number
  /** Cooldown in ms after permanent unavailability (missing binary / import error). Default: `30_000`. */
  unavailableCooldownMs?: number
  /** Max buffered stdout line bytes before killing the worker. Default: `10_000_000`. */
  maxResponseBytes?: number
  /** Max recent stderr chars retained for diagnostics. Default: `4_096`. */
  maxStderrChars?: number
  /** Register a synchronous `process.on('exit')` cleanup hook. Default: `true`. */
  registerExitHook?: boolean
}

export interface TrafilaturaWorkerPoolOptions extends TrafilaturaWorkerOptions {
  /** Maximum number of persistent worker processes in the pool. Default: `1`. */
  poolSize?: number
}

export interface TrafilaturaWorkerStats {
  state: TrafilaturaWorkerState
  pid: number | null
  version: string | null
  spawns: number
  requests: number
  succeeded: number
  crashes: number
  timeouts: number
  idleReaps: number
  queued: number
  inFlight: boolean
  unavailable: boolean
  lastError: string | null
  recentStderr: string
}

export interface TrafilaturaPoolStats {
  poolSize: number
  activeWorkers: number
  pids: number[]
  spawns: number
  requests: number
  succeeded: number
  crashes: number
  timeouts: number
  idleReaps: number
  queued: number
  inFlight: number
  unavailable: boolean
  lastError: string | null
}

export interface TrafilaturaExtractMeta {
  result: TrafilaturaResult | null
  workerPid: number | null
  error?: string
}

/**
 * Persistent Python worker speaking newline-delimited JSON on stdout/stdin.
 * Original stdout is reserved exclusively for protocol frames (`_proto_out`); `sys.stdout`
 * is redirected to `sys.stderr` so stray prints from third-party libraries cannot corrupt framing.
 */
export const PYTHON_TRAFILATURA_WORKER_SCRIPT = `
import json
import os
import sys

_proto_out = sys.stdout
sys.stdout = sys.stderr

for _stream in (sys.stdin, _proto_out, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

def _send(obj):
    _proto_out.write(json.dumps(obj, ensure_ascii=True) + "\\n")
    _proto_out.flush()

try:
    import trafilatura
except Exception as exc:
    _send({
        "ready": False,
        "pid": os.getpid(),
        "error": "trafilatura_import_error",
        "detail": str(exc),
    })
    raise SystemExit(3)

_send({
    "ready": True,
    "pid": os.getpid(),
    "version": getattr(trafilatura, "__version__", ""),
})

while True:
    _line = sys.stdin.readline()
    if not _line:
        break
    _line = _line.strip()
    if not _line:
        continue
    try:
        _req = json.loads(_line)
    except Exception as exc:
        _send({"id": None, "ok": False, "pid": os.getpid(), "error": "invalid_json", "detail": str(exc)})
        continue

    if isinstance(_req, dict) and _req.get("cmd") == "shutdown":
        _send({"id": _req.get("id"), "ok": True, "pid": os.getpid(), "shutdown": True})
        break

    _req_id = _req.get("id") if isinstance(_req, dict) else None
    _html = _req.get("html") if isinstance(_req, dict) else None
    _url = _req.get("url") if isinstance(_req, dict) else None

    if not isinstance(_html, str):
        _send({"id": _req_id, "ok": False, "pid": os.getpid(), "error": "invalid_request", "detail": "html must be a string"})
        continue

    try:
        _raw = trafilatura.extract(
            _html,
            url=_url if isinstance(_url, str) and _url else None,
            include_comments=False,
            output_format="json",
            with_metadata=True,
        )
    except Exception as exc:
        _send({"id": _req_id, "ok": False, "pid": os.getpid(), "error": "extract_error", "detail": str(exc)})
        continue

    if not _raw:
        _send({"id": _req_id, "ok": True, "pid": os.getpid(), "result": None})
        continue

    try:
        _parsed = json.loads(_raw)
    except Exception as exc:
        _send({"id": _req_id, "ok": False, "pid": os.getpid(), "error": "invalid_extract_json", "detail": str(exc)})
        continue

    _send({"id": _req_id, "ok": True, "pid": os.getpid(), "result": _parsed})
`.trim()

interface PendingRequest {
  id: number
  html: string
  url: string
  attempts: number
  resolve: (value: TrafilaturaExtractMeta) => void
}

interface StartOutcome {
  ok: boolean
  permanent?: boolean
  error?: string
}

function parseTrafilaturaPayload(raw: unknown): TrafilaturaResult | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const text = typeof rec.text === 'string' ? rec.text.trim() : ''
  if (!text) return null
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined
  return {
    text,
    title: str(rec.title),
    author: str(rec.author),
    date: str(rec.date),
    excerpt: str(rec.excerpt),
    image: str(rec.image),
  }
}

function setChildRefState(child: ChildProcess, keepAlive: boolean): void {
  const fn = keepAlive ? 'ref' : 'unref'
  try {
    child[fn]?.()
  } catch {
    /* ignore */
  }
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    const handle = stream as (typeof stream & { ref?: () => void; unref?: () => void }) | null
    try {
      handle?.[fn]?.()
    } catch {
      /* ignore */
    }
  }
}

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

function forceKillSync(child: ChildProcess): void {
  if (!isChildAlive(child)) return
  try {
    child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
}

export class TrafilaturaWorker {
  private readonly pythonBin: string
  private readonly spawnArgs: string[]
  private readonly idleTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly maxCrashRetries: number
  private readonly unavailableCooldownMs: number
  private readonly maxResponseBytes: number
  private readonly maxStderrChars: number

  private state: TrafilaturaWorkerState = 'idle'
  private child: ChildProcess | null = null
  private workerPid: number | null = null
  private workerVersion: string | null = null
  private stdoutBuf = ''
  private stderrBuf = ''

  private nextRequestId = 1
  private queue: PendingRequest[] = []
  private active: PendingRequest | null = null

  private startPromise: Promise<StartOutcome> | null = null
  private resolveStart: ((outcome: StartOutcome) => void) | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private requestTimer: NodeJS.Timeout | null = null
  private idleTimer: NodeJS.Timeout | null = null

  private unavailableUntil = 0
  private lastError: string | null = null
  private spawns = 0
  private requests = 0
  private succeeded = 0
  private crashes = 0
  private timeouts = 0
  private idleReaps = 0

  private readonly dyingChildren = new Set<ChildProcess>()
  private readonly exitHook: (() => void) | null

  constructor(options: TrafilaturaWorkerOptions = {}) {
    this.pythonBin = options.pythonBin?.trim() || 'python3'
    this.spawnArgs = options.spawnArgs ?? ['-u', '-c', PYTHON_TRAFILATURA_WORKER_SCRIPT]
    this.idleTimeoutMs = options.idleTimeoutMs ?? 60_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000
    this.maxCrashRetries = Math.max(0, options.maxCrashRetries ?? 1)
    this.unavailableCooldownMs = Math.max(0, options.unavailableCooldownMs ?? 30_000)
    this.maxResponseBytes = options.maxResponseBytes ?? 10_000_000
    this.maxStderrChars = options.maxStderrChars ?? 4_096

    if (options.registerExitHook !== false) {
      this.exitHook = () => {
        if (this.child) forceKillSync(this.child)
        for (const dying of this.dyingChildren) forceKillSync(dying)
      }
      process.on('exit', this.exitHook)
    } else {
      this.exitHook = null
    }
  }

  /** Number of requests currently waiting or running on this worker. */
  get load(): number {
    return this.queue.length + (this.active ? 1 : 0)
  }

  /** Current live child PID, or null when idle/stopped. */
  get pid(): number | null {
    return this.child && isChildAlive(this.child) ? (this.workerPid ?? this.child.pid ?? null) : null
  }

  stats(): TrafilaturaWorkerStats {
    return {
      state: this.state,
      pid: this.pid,
      version: this.workerVersion,
      spawns: this.spawns,
      requests: this.requests,
      succeeded: this.succeeded,
      crashes: this.crashes,
      timeouts: this.timeouts,
      idleReaps: this.idleReaps,
      queued: this.queue.length,
      inFlight: this.active !== null,
      unavailable: Date.now() < this.unavailableUntil,
      lastError: this.lastError,
      recentStderr: this.stderrBuf,
    }
  }

  /** Extract article text & metadata via the persistent worker; returns null on any failure. */
  async extract(html: string, finalUrl: string): Promise<TrafilaturaResult | null> {
    const meta = await this.extractWithMeta(html, finalUrl)
    return meta.result
  }

  /** Same as `extract()`, also returning the worker PID and optional diagnostic error code. */
  extractWithMeta(html: string, finalUrl: string): Promise<TrafilaturaExtractMeta> {
    if (this.state === 'disposed') {
      return Promise.resolve({ result: null, workerPid: null, error: 'worker_disposed' })
    }
    if (!html.trim()) {
      return Promise.resolve({ result: null, workerPid: this.pid })
    }
    if (Date.now() < this.unavailableUntil) {
      return Promise.resolve({
        result: null,
        workerPid: null,
        error: this.lastError ?? 'worker_unavailable',
      })
    }

    this.requests++
    return new Promise<TrafilaturaExtractMeta>((resolve) => {
      this.queue.push({
        id: this.nextRequestId++,
        html,
        url: finalUrl,
        attempts: 0,
        resolve,
      })
      this.pump()
    })
  }

  /** Gracefully terminate the worker and guarantee zero orphan child processes. */
  async dispose(): Promise<void> {
    if (this.state === 'disposed') {
      await this.waitForDyingChildren()
      return
    }
    this.state = 'disposed'
    this.clearIdleTimer()
    this.clearStartupTimer()
    this.clearRequestTimer()

    if (this.exitHook) {
      process.off('exit', this.exitHook)
    }

    if (this.resolveStart) {
      const done = this.resolveStart
      this.resolveStart = null
      this.startPromise = null
      done({ ok: false, error: 'worker_disposed' })
    }

    if (this.active) {
      const req = this.active
      this.active = null
      req.resolve({ result: null, workerPid: null, error: 'worker_disposed' })
    }

    while (this.queue.length > 0) {
      const req = this.queue.shift()!
      req.resolve({ result: null, workerPid: null, error: 'worker_disposed' })
    }

    const current = this.detachCurrentChild()
    const waits: Promise<void>[] = []
    if (current) {
      waits.push(this.terminateChild(current, false, true))
    }
    waits.push(this.waitForDyingChildren(true))
    await Promise.all(waits)
  }

  private pump(): void {
    if (this.state === 'disposed') return
    if (this.active) return
    if (this.queue.length === 0) {
      this.scheduleIdleReap()
      return
    }

    this.clearIdleTimer()

    if (this.state === 'ready' && this.child && isChildAlive(this.child)) {
      this.dispatchNext()
      return
    }

    if (this.state === 'starting' && this.startPromise) {
      return
    }

    if (Date.now() < this.unavailableUntil) {
      this.drainQueueWithError(this.lastError ?? 'worker_unavailable')
      return
    }

    void this.startAndDrain()
  }

  private async startAndDrain(): Promise<void> {
    const outcome = await this.ensureStarted()
    if (this.state === 'disposed') return
    if (!outcome.ok) {
      if (outcome.permanent && this.unavailableCooldownMs > 0) {
        this.unavailableUntil = Date.now() + this.unavailableCooldownMs
      }
      this.drainQueueWithError(outcome.error ?? 'worker_start_failed')
      return
    }
    this.pump()
  }

  private drainQueueWithError(error: string): void {
    while (this.queue.length > 0) {
      const req = this.queue.shift()!
      req.resolve({ result: null, workerPid: null, error })
    }
  }

  private ensureStarted(): Promise<StartOutcome> {
    if (this.state === 'ready' && this.child && isChildAlive(this.child)) {
      return Promise.resolve({ ok: true })
    }
    if (this.startPromise) return this.startPromise

    this.state = 'starting'
    this.stdoutBuf = ''
    this.stderrBuf = ''
    this.workerPid = null
    this.workerVersion = null
    this.spawns++

    this.startPromise = new Promise<StartOutcome>((resolve) => {
      let settled = false
      const settleStart = (outcome: StartOutcome) => {
        if (settled) return
        settled = true
        this.clearStartupTimer()
        if (this.resolveStart === settleStart) this.resolveStart = null
        this.startPromise = null
        resolve(outcome)
      }
      this.resolveStart = settleStart

      let child: ChildProcess
      try {
        child = spawn(this.pythonBin, this.spawnArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        this.state = 'idle'
        this.lastError = `spawn_error:${err instanceof Error ? err.message : String(err)}`
        settleStart({ ok: false, permanent: true, error: this.lastError })
        return
      }

      this.child = child
      this.workerPid = child.pid ?? null
      setChildRefState(child, true)

      this.startupTimer = setTimeout(() => {
        if (this.child !== child) return
        this.lastError = 'startup_timeout'
        this.timeouts++
        const detached = this.detachCurrentChild()
        if (this.state !== 'disposed') this.state = 'idle'
        if (detached) void this.terminateChild(detached, true, false)
        settleStart({ ok: false, permanent: false, error: 'startup_timeout' })
      }, this.startupTimeoutMs)

      child.stdin?.on('error', () => {
        /* EPIPE when child exits before consuming stdin; close handler reconciles */
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        if (this.child !== child) return
        this.stderrBuf += chunk
        if (this.stderrBuf.length > this.maxStderrChars) {
          this.stderrBuf = this.stderrBuf.slice(-this.maxStderrChars)
        }
      })

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (this.child !== child) return
        this.stdoutBuf += chunk
        if (this.stdoutBuf.length > this.maxResponseBytes) {
          this.handleProtocolFailure(child, 'response_too_large')
          return
        }
        while (this.child === child) {
          const nl = this.stdoutBuf.indexOf('\n')
          if (nl === -1) break
          const line = this.stdoutBuf.slice(0, nl).trim()
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
          if (line) this.handleStdoutLine(child, line)
        }
      })

      child.on('error', (err: NodeJS.ErrnoException) => {
        if (this.child !== child) return
        const code = err.code ?? 'spawn_error'
        const permanent = code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR'
        this.lastError = `${code}:${err.message}`
        this.detachCurrentChild()
        if (this.state !== 'disposed') this.state = 'idle'
        if (this.resolveStart === settleStart) {
          settleStart({ ok: false, permanent, error: this.lastError })
        } else {
          this.handleUnexpectedExit(null, null)
        }
      })

      child.on('close', (code, signal) => {
        if (this.child !== child) return
        this.detachCurrentChild()
        if (this.state !== 'disposed') this.state = 'idle'
        if (this.resolveStart === settleStart) {
          const permanent = code === 3 || this.lastError === 'trafilatura_import_error'
          const errMsg = this.lastError ?? `startup_exit:${code ?? signal ?? 'unknown'}`
          this.lastError = errMsg
          settleStart({ ok: false, permanent, error: errMsg })
          return
        }
        this.handleUnexpectedExit(code, signal)
      })
    })

    return this.startPromise
  }

  private handleStdoutLine(child: ChildProcess, line: string): void {
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.handleProtocolFailure(child, 'invalid_protocol_frame')
        return
      }
      msg = parsed as Record<string, unknown>
    } catch {
      this.handleProtocolFailure(child, 'invalid_json_frame')
      return
    }

    if (this.state === 'starting') {
      if (msg.ready === true) {
        if (typeof msg.pid === 'number') this.workerPid = msg.pid
        if (typeof msg.version === 'string') this.workerVersion = msg.version
        this.state = 'ready'
        this.lastError = null
        this.unavailableUntil = 0
        const done = this.resolveStart
        this.resolveStart = null
        this.clearStartupTimer()
        done?.({ ok: true })
        return
      }
      if (msg.ready === false) {
        const errCode = typeof msg.error === 'string' ? msg.error : 'worker_not_ready'
        const detail = typeof msg.detail === 'string' && msg.detail ? `:${msg.detail}` : ''
        this.lastError = `${errCode}${detail}`
        const permanent = errCode === 'trafilatura_import_error'
        const detached = this.detachCurrentChild()
        this.state = 'idle'
        if (detached) void this.terminateChild(detached, true)
        const done = this.resolveStart
        this.resolveStart = null
        this.clearStartupTimer()
        done?.({ ok: false, permanent, error: this.lastError })
        return
      }
      this.handleProtocolFailure(child, 'unexpected_startup_frame')
      return
    }

    if (!this.active) return

    if (msg.id !== this.active.id) {
      this.handleProtocolFailure(child, 'request_id_mismatch')
      return
    }

    const req = this.active
    this.active = null
    this.clearRequestTimer()

    const responsePid = typeof msg.pid === 'number' ? msg.pid : this.pid

    if (msg.ok === true) {
      const result = parseTrafilaturaPayload(msg.result)
      if (result) this.succeeded++
      req.resolve({ result, workerPid: responsePid })
    } else {
      const errCode = typeof msg.error === 'string' ? msg.error : 'extract_error'
      this.lastError = errCode
      req.resolve({ result: null, workerPid: responsePid, error: errCode })
    }

    this.pump()
  }

  private handleProtocolFailure(child: ChildProcess, reason: string): void {
    this.lastError = reason
    if (this.state === 'starting') {
      const detached = this.detachCurrentChild()
      this.state = 'idle'
      if (detached) void this.terminateChild(detached, true)
      const done = this.resolveStart
      this.resolveStart = null
      this.clearStartupTimer()
      done?.({ ok: false, permanent: false, error: reason })
      return
    }

    const detached = this.detachCurrentChild()
    if (this.state !== 'disposed') this.state = 'idle'
    if (detached) void this.terminateChild(detached, true)
    this.handleUnexpectedExit(null, null, reason)
  }

  private dispatchNext(): void {
    const child = this.child
    if (!child || !isChildAlive(child) || !child.stdin || child.stdin.destroyed) {
      if (this.state !== 'disposed') this.state = 'idle'
      this.pump()
      return
    }

    const req = this.queue.shift()
    if (!req) {
      this.scheduleIdleReap()
      return
    }

    this.active = req
    setChildRefState(child, true)

    this.requestTimer = setTimeout(() => {
      if (this.active !== req) return
      this.active = null
      this.clearRequestTimer()
      this.timeouts++
      this.lastError = 'request_timeout'
      const detached = this.detachCurrentChild()
      if (this.state !== 'disposed') this.state = 'idle'
      if (detached) void this.terminateChild(detached, true, false)
      req.resolve({ result: null, workerPid: null, error: 'request_timeout' })
      this.pump()
    }, this.requestTimeoutMs)

    const payload = `${JSON.stringify({ id: req.id, html: req.html, url: req.url })}\n`
    try {
      child.stdin.write(payload)
    } catch (err) {
      this.lastError = `stdin_write_error:${err instanceof Error ? err.message : String(err)}`
      const detached = this.detachCurrentChild()
      if (this.state !== 'disposed') this.state = 'idle'
      if (detached) void this.terminateChild(detached, true)
      this.handleUnexpectedExit(null, null, this.lastError)
    }
  }

  private handleUnexpectedExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    reasonOverride?: string,
  ): void {
    this.clearIdleTimer()
    this.clearRequestTimer()
    if (this.state === 'disposed') return

    this.crashes++
    this.lastError = reasonOverride ?? `worker_exited:${code ?? signal ?? 'unknown'}`

    const req = this.active
    this.active = null

    if (req) {
      if (req.attempts < this.maxCrashRetries) {
        req.attempts++
        this.queue.unshift(req)
      } else {
        req.resolve({ result: null, workerPid: null, error: this.lastError })
      }
    }

    this.pump()
  }

  private scheduleIdleReap(): void {
    this.clearIdleTimer()
    if (this.state !== 'ready' || !this.child || !isChildAlive(this.child)) return
    if (this.active || this.queue.length > 0) return

    // Release event loop references while idle so Node / Vitest exit cleanly without hanging.
    setChildRefState(this.child, false)

    if (this.idleTimeoutMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.reapIdle()
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private reapIdle(): void {
    if (this.state !== 'ready' || this.active || this.queue.length > 0) return
    const current = this.detachCurrentChild()
    this.state = 'idle'
    if (!current) return
    this.idleReaps++
    void this.terminateChild(current, false)
  }

  private detachCurrentChild(): ChildProcess | null {
    const current = this.child
    this.child = null
    this.workerPid = null
    this.stdoutBuf = ''
    return current
  }

  private terminateChild(child: ChildProcess, immediateKill: boolean, keepLoopAlive = false): Promise<void> {
    if (!isChildAlive(child)) return Promise.resolve()

    this.dyingChildren.add(child)
    setChildRefState(child, keepLoopAlive)

    return new Promise<void>((resolve) => {
      let finished = false
      let termTimer: NodeJS.Timeout | null = null
      let killTimer: NodeJS.Timeout | null = null

      const done = () => {
        if (finished) return
        finished = true
        if (termTimer) clearTimeout(termTimer)
        if (killTimer) clearTimeout(killTimer)
        this.dyingChildren.delete(child)
        resolve()
      }

      child.once('close', done)
      child.once('exit', done)

      if (immediateKill) {
        forceKillSync(child)
        killTimer = setTimeout(done, 500)
        if (!keepLoopAlive) killTimer.unref()
        return
      }

      // Graceful shutdown: close stdin so Python exits its readline loop cleanly.
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        /* ignore */
      }

      termTimer = setTimeout(() => {
        if (!isChildAlive(child)) return done()
        try {
          child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
        killTimer = setTimeout(() => {
          forceKillSync(child)
          done()
        }, 300)
        if (!keepLoopAlive) killTimer.unref()
      }, 200)
      if (!keepLoopAlive) termTimer.unref()
    })
  }

  private async waitForDyingChildren(keepLoopAlive = true): Promise<void> {
    if (this.dyingChildren.size === 0) return
    await Promise.all(
      [...this.dyingChildren].map((child) => {
        if (!isChildAlive(child)) {
          this.dyingChildren.delete(child)
          return Promise.resolve()
        }
        return this.terminateChild(child, true, keepLoopAlive)
      }),
    )
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  private clearRequestTimer(): void {
    if (this.requestTimer) {
      clearTimeout(this.requestTimer)
      this.requestTimer = null
    }
  }
}

/**
 * Bounded pool of persistent `TrafilaturaWorker` instances.
 * Scales lazily from 0 up to `poolSize` only when concurrent requests arrive.
 */
export class TrafilaturaWorkerPool {
  private readonly maxWorkers: number
  private readonly workerOptions: TrafilaturaWorkerOptions
  private readonly workers: TrafilaturaWorker[] = []
  private disposed = false

  constructor(options: TrafilaturaWorkerPoolOptions = {}) {
    const { poolSize = 1, ...workerOptions } = options
    this.maxWorkers = Math.max(1, Math.floor(poolSize))
    this.workerOptions = workerOptions
  }

  async extract(html: string, finalUrl: string): Promise<TrafilaturaResult | null> {
    const meta = await this.extractWithMeta(html, finalUrl)
    return meta.result
  }

  extractWithMeta(html: string, finalUrl: string): Promise<TrafilaturaExtractMeta> {
    if (this.disposed) {
      return Promise.resolve({ result: null, workerPid: null, error: 'pool_disposed' })
    }
    const worker = this.pickWorker()
    return worker.extractWithMeta(html, finalUrl)
  }

  stats(): TrafilaturaPoolStats {
    const list = this.workers.map((w) => w.stats())
    return {
      poolSize: this.maxWorkers,
      activeWorkers: list.filter((s) => s.state === 'ready' || s.state === 'starting').length,
      pids: list.map((s) => s.pid).filter((p): p is number => p !== null),
      spawns: list.reduce((a, s) => a + s.spawns, 0),
      requests: list.reduce((a, s) => a + s.requests, 0),
      succeeded: list.reduce((a, s) => a + s.succeeded, 0),
      crashes: list.reduce((a, s) => a + s.crashes, 0),
      timeouts: list.reduce((a, s) => a + s.timeouts, 0),
      idleReaps: list.reduce((a, s) => a + s.idleReaps, 0),
      queued: list.reduce((a, s) => a + s.queued, 0),
      inFlight: list.filter((s) => s.inFlight).length,
      unavailable: list.length > 0 && list.every((s) => s.unavailable),
      lastError: list.find((s) => s.lastError)?.lastError ?? null,
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const current = this.workers.splice(0, this.workers.length)
    await Promise.all(current.map((w) => w.dispose()))
  }

  private pickWorker(): TrafilaturaWorker {
    // Prefer an already-created idle worker first.
    let best: TrafilaturaWorker | null = null
    for (const w of this.workers) {
      if (w.load === 0) return w
      if (!best || w.load < best.load) best = w
    }
    // Scale lazily up to maxWorkers when all existing workers are busy.
    if (this.workers.length < this.maxWorkers) {
      const created = new TrafilaturaWorker(this.workerOptions)
      this.workers.push(created)
      return created
    }
    return best!
  }
}
