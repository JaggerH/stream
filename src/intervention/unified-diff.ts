/**
 * Zero-dependency deterministic unified diff generator (`git apply`-compatible).
 * Produces standard `--- a/<path>` / `+++ b/<path>` hunks with configurable context lines.
 */

interface DiffOp {
  type: 'equal' | 'delete' | 'insert'
  line: string
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n')
  if (normalized === '') return []
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function computeLineOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  // Guard against degenerate huge files (fall back to full replace hunk).
  if (n * m > 4_000_000) {
    return [
      ...a.map((line): DiffOp => ({ type: 'delete', line })),
      ...b.map((line): DiffOp => ({ type: 'insert', line })),
    ]
  }
  const dp = new Int32Array((n + 1) * (m + 1))
  const stride = m + 1
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
      } else {
        const down = dp[(i + 1) * stride + j]!
        const right = dp[i * stride + (j + 1)]!
        dp[i * stride + j] = down >= right ? down : right
      }
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', line: a[i]! })
      i++
      j++
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      ops.push({ type: 'delete', line: a[i]! })
      i++
    } else {
      ops.push({ type: 'insert', line: b[j]! })
      j++
    }
  }
  while (i < n) ops.push({ type: 'delete', line: a[i++]! })
  while (j < m) ops.push({ type: 'insert', line: b[j++]! })
  return ops
}

export function createUnifiedDiff(
  filePath: string,
  beforeText: string,
  afterText: string,
  contextLines = 3,
): string {
  const cleanPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const a = splitLines(beforeText)
  const b = splitLines(afterText)
  const ops = computeLineOps(a, b)

  const changedIndices: number[] = []
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.type !== 'equal') changedIndices.push(idx)
  }
  if (changedIndices.length === 0) return ''

  // Group nearby changes into hunks separated by > 2 * contextLines equal lines.
  const hunks: Array<{ start: number; end: number }> = []
  let curStart = Math.max(0, changedIndices[0]! - contextLines)
  let curEnd = Math.min(ops.length - 1, changedIndices[0]! + contextLines)
  for (let k = 1; k < changedIndices.length; k++) {
    const nextStart = Math.max(0, changedIndices[k]! - contextLines)
    const nextEnd = Math.min(ops.length - 1, changedIndices[k]! + contextLines)
    if (nextStart <= curEnd + 1) {
      curEnd = nextEnd
    } else {
      hunks.push({ start: curStart, end: curEnd })
      curStart = nextStart
      curEnd = nextEnd
    }
  }
  hunks.push({ start: curStart, end: curEnd })

  const out: string[] = [`--- a/${cleanPath}`, `+++ b/${cleanPath}`]

  // Precompute 1-based line numbers in a and b at each op index.
  const aLineAt: number[] = new Array(ops.length + 1)
  const bLineAt: number[] = new Array(ops.length + 1)
  let aPos = 1
  let bPos = 1
  for (let idx = 0; idx < ops.length; idx++) {
    aLineAt[idx] = aPos
    bLineAt[idx] = bPos
    const t = ops[idx]!.type
    if (t === 'equal' || t === 'delete') aPos++
    if (t === 'equal' || t === 'insert') bPos++
  }
  aLineAt[ops.length] = aPos
  bLineAt[ops.length] = bPos

  for (const h of hunks) {
    let aCount = 0
    let bCount = 0
    const body: string[] = []
    for (let idx = h.start; idx <= h.end; idx++) {
      const op = ops[idx]!
      if (op.type === 'equal') {
        aCount++
        bCount++
        body.push(` ${op.line}`)
      } else if (op.type === 'delete') {
        aCount++
        body.push(`-${op.line}`)
      } else {
        bCount++
        body.push(`+${op.line}`)
      }
    }
    const aStart = aCount === 0 ? Math.max(0, aLineAt[h.start]! - 1) : aLineAt[h.start]!
    const bStart = bCount === 0 ? Math.max(0, bLineAt[h.start]! - 1) : bLineAt[h.start]!
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`)
    out.push(...body)
  }

  return `${out.join('\n')}\n`
}
