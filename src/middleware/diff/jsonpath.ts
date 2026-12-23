import { isPlainObject } from '../internal.ts'

/**
 * Lightweight, zero-dependency, eval-free JSONPath engine for L2 structured
 * catalog/snapshot sub-field filtering.
 *
 * Supports RFC 9535 / changedetection.io JSONPath syntax:
 * - Optional `json:` prefix normalization (`json:$.a.b` -> `$.a.b`)
 * - Root `$`, dot properties `.foo` / `.foo-bar` / `._id`
 * - Bracket quoted properties `['foo.bar']`, `["foo bar"]`
 * - Array index `[0]`, negative index `[-1]`
 * - Wildcards `[*]` and `.*`
 * - Array slices `[0:2]`, `[1:]`, `[:3]`, `[0:6:2]`, `[::-1]`
 * - Unions `[0,2]`, `['a','b']`, mixed unions
 * - Recursive descent `..versionName`, `..*`, `..[0]`, `..['k']`
 * - Safe filter expressions `[?(@.id=='x')]`, `[?(@.active)]`, `[?(@.n>=10 && !@.archived)]`
 *
 * Object keys are traversed in deterministic lexicographical order for wildcard
 * and recursive-descent selectors so canonical diffing remains invariant to
 * JSON object key reordering.
 */

export class JsonPathError extends Error {
  readonly expression: string
  readonly position?: number

  constructor(message: string, expression: string, position?: number) {
    super(
      position !== undefined
        ? `${message} at position ${position} in "${expression}"`
        : `${message} in "${expression}"`,
    )
    this.name = 'JsonPathError'
    this.expression = expression
    this.position = position
  }
}

export type FilterComparisonOp = '==' | '===' | '!=' | '!==' | '<' | '<=' | '>' | '>='

export type FilterOperand =
  | { type: 'literal'; value: string | number | boolean | null }
  | { type: 'path'; root: '@' | '$'; segments: JsonPathSegment[] }

export type FilterExpr =
  | { type: 'exists'; operand: FilterOperand }
  | { type: 'compare'; op: FilterComparisonOp; left: FilterOperand; right: FilterOperand }
  | { type: 'not'; expr: FilterExpr }
  | { type: 'and'; left: FilterExpr; right: FilterExpr }
  | { type: 'or'; left: FilterExpr; right: FilterExpr }

export type JsonPathSelector =
  | { type: 'property'; name: string }
  | { type: 'index'; index: number }
  | { type: 'wildcard' }
  | { type: 'slice'; start?: number; end?: number; step?: number }
  | { type: 'filter'; expr: FilterExpr }

export interface JsonPathSegment {
  recursive: boolean
  selectors: JsonPathSelector[]
}

export interface ParsedJsonPath {
  raw: string
  normalized: string
  segments: JsonPathSegment[]
  /** True when the expression addresses at most one concrete node (no wildcard, slice, union, filter, or recursive descent). */
  isSingular: boolean
}

const MAX_FILTER_DEPTH = 16
const MAX_EXPRESSION_LENGTH = 4096

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

function isUnquotedPropChar(ch: string | undefined): boolean {
  if (!ch) return false
  if (isWhitespace(ch)) return false
  switch (ch) {
    case '.':
    case '[':
    case ']':
    case "'":
    case '"':
    case '(':
    case ')':
    case ',':
    case ':':
    case '?':
    case '*':
    case '=':
    case '!':
    case '<':
    case '>':
    case '&':
    case '|':
    case '\\':
      return false
    default:
      return true
  }
}

/** Normalize an optional `json:` prefix and surrounding whitespace. */
export function normalizeJsonPath(expr: string): string {
  if (typeof expr !== 'string') {
    throw new JsonPathError('JSONPath expression must be a string', String(expr))
  }
  let trimmed = expr.trim()
  if (/^json:/i.test(trimmed)) {
    trimmed = trimmed.slice(5).trim()
  }
  if (!trimmed) {
    throw new JsonPathError('Empty JSONPath expression', expr, 0)
  }
  if (trimmed.length > MAX_EXPRESSION_LENGTH) {
    throw new JsonPathError(
      `JSONPath expression exceeds maximum length of ${MAX_EXPRESSION_LENGTH}`,
      expr,
    )
  }
  if (!trimmed.startsWith('$')) {
    throw new JsonPathError('JSONPath expression must start with "$"', expr, 0)
  }
  return trimmed
}

class JsonPathParser {
  private readonly src: string
  private readonly raw: string
  private pos = 0
  private filterDepth = 0

  constructor(src: string, raw: string) {
    this.src = src
    this.raw = raw
  }

  parseRoot(): JsonPathSegment[] {
    if (this.src[this.pos] !== '$') {
      throw new JsonPathError('JSONPath expression must start with "$"', this.raw, this.pos)
    }
    this.pos += 1
    const segments = this.parseSegments(false)
    this.skipWs()
    if (this.pos < this.src.length) {
      throw new JsonPathError(`Unexpected character "${this.src[this.pos]}"`, this.raw, this.pos)
    }
    return segments
  }

  private parseSegments(stopOnFilterBoundary: boolean): JsonPathSegment[] {
    const segments: JsonPathSegment[] = []
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]
      if (ch === '.') {
        this.pos += 1
        if (this.src[this.pos] === '.') {
          this.pos += 1
          segments.push(this.parseAfterDot(true))
        } else {
          segments.push(this.parseAfterDot(false))
        }
      } else if (ch === '[') {
        segments.push({
          recursive: false,
          selectors: this.parseBracketSelectors(),
        })
      } else if (stopOnFilterBoundary) {
        break
      } else {
        throw new JsonPathError(`Unexpected character "${ch}"`, this.raw, this.pos)
      }
    }
    return segments
  }

  private parseAfterDot(recursive: boolean): JsonPathSegment {
    if (this.pos >= this.src.length) {
      throw new JsonPathError(
        `Unexpected end of expression after "${recursive ? '..' : '.'}"`,
        this.raw,
        this.pos,
      )
    }
    const ch = this.src[this.pos]
    if (ch === '*') {
      this.pos += 1
      return { recursive, selectors: [{ type: 'wildcard' }] }
    }
    if (recursive && ch === '[') {
      return { recursive: true, selectors: this.parseBracketSelectors() }
    }
    if (!isUnquotedPropChar(ch)) {
      throw new JsonPathError(
        `Expected property name or "*" after "${recursive ? '..' : '.'}"`,
        this.raw,
        this.pos,
      )
    }
    const start = this.pos
    while (this.pos < this.src.length && isUnquotedPropChar(this.src[this.pos])) {
      this.pos += 1
    }
    return {
      recursive,
      selectors: [{ type: 'property', name: this.src.slice(start, this.pos) }],
    }
  }

  private parseBracketSelectors(): JsonPathSelector[] {
    // Caller ensured src[pos] === '['
    this.pos += 1
    this.skipWs()
    if (this.pos >= this.src.length) {
      throw new JsonPathError('Unterminated "[" selector', this.raw, this.pos)
    }
    if (this.src[this.pos] === ']') {
      throw new JsonPathError('Empty bracket selector "[]"', this.raw, this.pos)
    }

    const selectors: JsonPathSelector[] = []
    while (this.pos < this.src.length) {
      this.skipWs()
      selectors.push(this.parseSingleBracketSelector())
      this.skipWs()
      if (this.pos >= this.src.length) {
        throw new JsonPathError('Unterminated "[" selector', this.raw, this.pos)
      }
      const next = this.src[this.pos]
      if (next === ',') {
        this.pos += 1
        this.skipWs()
        if (this.src[this.pos] === ']') {
          throw new JsonPathError('Trailing comma in bracket selector', this.raw, this.pos)
        }
        continue
      }
      if (next === ']') {
        this.pos += 1
        return selectors
      }
      throw new JsonPathError(`Expected "," or "]" but found "${next}"`, this.raw, this.pos)
    }

    throw new JsonPathError('Unterminated "[" selector', this.raw, this.pos)
  }

  private parseSingleBracketSelector(): JsonPathSelector {
    const ch = this.src[this.pos]
    if (ch === '*') {
      this.pos += 1
      return { type: 'wildcard' }
    }
    if (ch === "'" || ch === '"') {
      return { type: 'property', name: this.parseQuotedString() }
    }
    if (ch === '?') {
      this.pos += 1
      this.filterDepth += 1
      if (this.filterDepth > MAX_FILTER_DEPTH) {
        throw new JsonPathError('Filter nesting depth limit exceeded', this.raw, this.pos)
      }
      try {
        this.skipWs()
        const expr = this.parseOrExpr()
        return { type: 'filter', expr }
      } finally {
        this.filterDepth -= 1
      }
    }
    return this.parseIndexOrSlice()
  }

  private parseIndexOrSlice(): JsonPathSelector {
    const startPos = this.pos
    const first = this.tryParseInteger()
    this.skipWs()

    if (this.src[this.pos] === ':') {
      this.pos += 1
      this.skipWs()
      const end = this.tryParseInteger()
      this.skipWs()
      let step: number | undefined
      if (this.src[this.pos] === ':') {
        this.pos += 1
        this.skipWs()
        step = this.tryParseInteger()
        this.skipWs()
      }
      return {
        type: 'slice',
        ...(first !== undefined ? { start: first } : {}),
        ...(end !== undefined ? { end } : {}),
        ...(step !== undefined ? { step } : {}),
      }
    }

    if (first === undefined) {
      throw new JsonPathError('Invalid bracket selector', this.raw, startPos)
    }
    return { type: 'index', index: first }
  }

  private tryParseInteger(): number | undefined {
    const saved = this.pos
    let sign = 1
    if (this.src[this.pos] === '-') {
      sign = -1
      this.pos += 1
    }
    const digitStart = this.pos
    while (isDigit(this.src[this.pos])) {
      this.pos += 1
    }
    if (this.pos === digitStart) {
      this.pos = saved
      return undefined
    }
    const num = sign * Number.parseInt(this.src.slice(digitStart, this.pos), 10)
    if (!Number.isSafeInteger(num)) {
      throw new JsonPathError('Integer index out of safe range', this.raw, saved)
    }
    return num
  }

  private parseQuotedString(): string {
    const quote = this.src[this.pos]
    const startPos = this.pos
    this.pos += 1
    let out = ''
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]
      if (ch === quote) {
        this.pos += 1
        return out
      }
      if (ch === '\\') {
        this.pos += 1
        if (this.pos >= this.src.length) {
          throw new JsonPathError('Unterminated escape sequence in string', this.raw, this.pos)
        }
        const esc = this.src[this.pos]
        this.pos += 1
        switch (esc) {
          case '\\':
          case "'":
          case '"':
          case '/':
            out += esc
            break
          case 'n':
            out += '\n'
            break
          case 'r':
            out += '\r'
            break
          case 't':
            out += '\t'
            break
          case 'b':
            out += '\b'
            break
          case 'f':
            out += '\f'
            break
          case 'u': {
            const hex = this.src.slice(this.pos, this.pos + 4)
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new JsonPathError('Invalid unicode escape sequence', this.raw, this.pos)
            }
            out += String.fromCharCode(Number.parseInt(hex, 16))
            this.pos += 4
            break
          }
          default:
            out += esc
            break
        }
        continue
      }
      out += ch
      this.pos += 1
    }
    throw new JsonPathError('Unterminated quoted string', this.raw, startPos)
  }

  // ---- Safe recursive-descent filter expression parser (zero eval) ----

  private parseOrExpr(): FilterExpr {
    let left = this.parseAndExpr()
    while (true) {
      this.skipWs()
      if (this.src.slice(this.pos, this.pos + 2) === '||') {
        this.pos += 2
        this.skipWs()
        const right = this.parseAndExpr()
        left = { type: 'or', left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseAndExpr(): FilterExpr {
    let left = this.parseUnaryExpr()
    while (true) {
      this.skipWs()
      if (this.src.slice(this.pos, this.pos + 2) === '&&') {
        this.pos += 2
        this.skipWs()
        const right = this.parseUnaryExpr()
        left = { type: 'and', left, right }
      } else {
        break
      }
    }
    return left
  }

  private parseUnaryExpr(): FilterExpr {
    this.skipWs()
    if (this.src[this.pos] === '!' && this.src[this.pos + 1] !== '=') {
      this.pos += 1
      this.skipWs()
      return { type: 'not', expr: this.parseUnaryExpr() }
    }
    if (this.src[this.pos] === '(') {
      this.pos += 1
      this.skipWs()
      const expr = this.parseOrExpr()
      this.skipWs()
      if (this.src[this.pos] !== ')') {
        throw new JsonPathError('Expected ")" in filter expression', this.raw, this.pos)
      }
      this.pos += 1
      return expr
    }
    return this.parseComparisonOrExists()
  }

  private parseComparisonOrExists(): FilterExpr {
    const left = this.parseFilterOperand()
    this.skipWs()
    const op = this.tryParseComparisonOp()
    if (!op) {
      return { type: 'exists', operand: left }
    }
    this.skipWs()
    const right = this.parseFilterOperand()
    return { type: 'compare', op, left, right }
  }

  private tryParseComparisonOp(): FilterComparisonOp | undefined {
    const three = this.src.slice(this.pos, this.pos + 3)
    if (three === '===' || three === '!==') {
      this.pos += 3
      return three
    }
    const two = this.src.slice(this.pos, this.pos + 2)
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
      this.pos += 2
      return two
    }
    const one = this.src[this.pos]
    if (one === '<' || one === '>') {
      this.pos += 1
      return one
    }
    return undefined
  }

  private parseFilterOperand(): FilterOperand {
    this.skipWs()
    const ch = this.src[this.pos]
    if (ch === '@' || ch === '$') {
      this.pos += 1
      const segments = this.parseSegments(true)
      return { type: 'path', root: ch, segments }
    }
    if (ch === "'" || ch === '"') {
      return { type: 'literal', value: this.parseQuotedString() }
    }
    if (ch === '-' || isDigit(ch)) {
      return { type: 'literal', value: this.parseNumberLiteral() }
    }
    if (this.matchKeyword('true')) {
      return { type: 'literal', value: true }
    }
    if (this.matchKeyword('false')) {
      return { type: 'literal', value: false }
    }
    if (this.matchKeyword('null')) {
      return { type: 'literal', value: null }
    }
    throw new JsonPathError(
      `Unexpected token in filter expression`,
      this.raw,
      this.pos,
    )
  }

  private matchKeyword(keyword: string): boolean {
    if (!this.src.startsWith(keyword, this.pos)) return false
    const after = this.src[this.pos + keyword.length]
    if (after !== undefined && /[A-Za-z0-9_$]/.test(after)) return false
    this.pos += keyword.length
    return true
  }

  private parseNumberLiteral(): number {
    const start = this.pos
    if (this.src[this.pos] === '-') this.pos += 1
    const intStart = this.pos
    while (isDigit(this.src[this.pos])) this.pos += 1
    if (this.pos === intStart) {
      throw new JsonPathError('Invalid number literal in filter expression', this.raw, start)
    }
    if (this.src[this.pos] === '.' && isDigit(this.src[this.pos + 1])) {
      this.pos += 1
      while (isDigit(this.src[this.pos])) this.pos += 1
    }
    if (this.src[this.pos] === 'e' || this.src[this.pos] === 'E') {
      this.pos += 1
      if (this.src[this.pos] === '+' || this.src[this.pos] === '-') this.pos += 1
      const expStart = this.pos
      while (isDigit(this.src[this.pos])) this.pos += 1
      if (this.pos === expStart) {
        throw new JsonPathError('Invalid exponent in number literal', this.raw, start)
      }
    }
    const num = Number(this.src.slice(start, this.pos))
    if (!Number.isFinite(num)) {
      throw new JsonPathError('Non-finite number literal in filter expression', this.raw, start)
    }
    return num
  }

  private skipWs(): void {
    while (this.pos < this.src.length && isWhitespace(this.src[this.pos])) {
      this.pos += 1
    }
  }
}

/** Parse a JSONPath expression (accepts optional `json:` prefix). */
export function parseJsonPath(expr: string): ParsedJsonPath {
  const normalized = normalizeJsonPath(expr)
  const parser = new JsonPathParser(normalized, expr)
  const segments = parser.parseRoot()
  const isSingular = segments.every(
    (segment) =>
      !segment.recursive &&
      segment.selectors.length === 1 &&
      (segment.selectors[0].type === 'property' || segment.selectors[0].type === 'index'),
  )
  return {
    raw: expr,
    normalized,
    segments,
    isSingular,
  }
}

function collectDescendants(node: unknown, out: unknown[], ancestors: Set<object>): void {
  if (Array.isArray(node)) {
    if (ancestors.has(node)) return
    out.push(node)
    ancestors.add(node)
    for (let i = 0; i < node.length; i += 1) {
      collectDescendants(node[i], out, ancestors)
    }
    ancestors.delete(node)
    return
  }
  if (isPlainObject(node)) {
    if (ancestors.has(node)) return
    out.push(node)
    ancestors.add(node)
    const keys = Object.keys(node).sort(compareKeys)
    for (const key of keys) {
      collectDescendants(node[key], out, ancestors)
    }
    ancestors.delete(node)
    return
  }
  out.push(node)
}

function applySlice(arr: unknown[], sel: Extract<JsonPathSelector, { type: 'slice' }>): unknown[] {
  const len = arr.length
  const step = sel.step ?? 1
  if (step === 0 || len === 0) return []

  const out: unknown[] = []
  if (step > 0) {
    const rawStart = sel.start ?? 0
    const rawEnd = sel.end ?? len
    const start = rawStart < 0 ? Math.max(len + rawStart, 0) : Math.min(rawStart, len)
    const end = rawEnd < 0 ? Math.max(len + rawEnd, 0) : Math.min(rawEnd, len)
    for (let i = start; i < end; i += step) {
      out.push(arr[i])
    }
  } else {
    const rawStart = sel.start ?? len - 1
    const start = rawStart < 0 ? Math.max(len + rawStart, -1) : Math.min(rawStart, len - 1)
    const end =
      sel.end === undefined
        ? -1
        : sel.end < 0
          ? Math.max(len + sel.end, -1)
          : Math.min(sel.end, len - 1)
    for (let i = start; i > end; i += step) {
      out.push(arr[i])
    }
  }
  return out
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!deepEqualJson(a[key], b[key])) return false
  }
  return true
}

function evalFilterOperand(
  operand: FilterOperand,
  current: unknown,
  root: unknown,
): { found: boolean; value: unknown } {
  if (operand.type === 'literal') {
    return { found: true, value: operand.value }
  }
  const base = operand.root === '@' ? current : root
  const matches = evaluateSegments(base, operand.segments, root)
  if (matches.length === 0) return { found: false, value: undefined }
  if (matches.length === 1) return { found: true, value: matches[0] }
  return { found: true, value: matches }
}

function evalFilterExpr(expr: FilterExpr, current: unknown, root: unknown): boolean {
  switch (expr.type) {
    case 'not':
      return !evalFilterExpr(expr.expr, current, root)
    case 'and':
      return evalFilterExpr(expr.left, current, root) && evalFilterExpr(expr.right, current, root)
    case 'or':
      return evalFilterExpr(expr.left, current, root) || evalFilterExpr(expr.right, current, root)
    case 'exists': {
      if (expr.operand.type === 'literal') {
        return Boolean(expr.operand.value)
      }
      const base = expr.operand.root === '@' ? current : root
      const matches = evaluateSegments(base, expr.operand.segments, root)
      return matches.some((value) => Boolean(value))
    }
    case 'compare': {
      const left = evalFilterOperand(expr.left, current, root)
      const right = evalFilterOperand(expr.right, current, root)
      if (!left.found || !right.found) {
        if (expr.op === '==' || expr.op === '===') return !left.found && !right.found
        if (expr.op === '!=' || expr.op === '!==') return left.found !== right.found
        return false
      }
      switch (expr.op) {
        case '==':
        case '===':
          return deepEqualJson(left.value, right.value)
        case '!=':
        case '!==':
          return !deepEqualJson(left.value, right.value)
        case '<':
          return (
            (typeof left.value === 'number' && typeof right.value === 'number' && left.value < right.value) ||
            (typeof left.value === 'string' && typeof right.value === 'string' && left.value < right.value)
          )
        case '<=':
          return (
            (typeof left.value === 'number' && typeof right.value === 'number' && left.value <= right.value) ||
            (typeof left.value === 'string' && typeof right.value === 'string' && left.value <= right.value)
          )
        case '>':
          return (
            (typeof left.value === 'number' && typeof right.value === 'number' && left.value > right.value) ||
            (typeof left.value === 'string' && typeof right.value === 'string' && left.value > right.value)
          )
        case '>=':
          return (
            (typeof left.value === 'number' && typeof right.value === 'number' && left.value >= right.value) ||
            (typeof left.value === 'string' && typeof right.value === 'string' && left.value >= right.value)
          )
      }
    }
  }
}

function applySelector(node: unknown, sel: JsonPathSelector, root: unknown, out: unknown[]): void {
  switch (sel.type) {
    case 'property': {
      if (isPlainObject(node) && Object.prototype.hasOwnProperty.call(node, sel.name)) {
        out.push(node[sel.name])
      }
      return
    }
    case 'index': {
      if (!Array.isArray(node)) return
      const idx = sel.index < 0 ? node.length + sel.index : sel.index
      if (idx >= 0 && idx < node.length) {
        out.push(node[idx])
      }
      return
    }
    case 'wildcard': {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          out.push(node[i])
        }
      } else if (isPlainObject(node)) {
        const keys = Object.keys(node).sort(compareKeys)
        for (const key of keys) {
          out.push(node[key])
        }
      }
      return
    }
    case 'slice': {
      if (!Array.isArray(node)) return
      const sliced = applySlice(node, sel)
      for (const item of sliced) out.push(item)
      return
    }
    case 'filter': {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (evalFilterExpr(sel.expr, node[i], root)) {
            out.push(node[i])
          }
        }
      } else if (isPlainObject(node)) {
        const keys = Object.keys(node).sort(compareKeys)
        for (const key of keys) {
          if (evalFilterExpr(sel.expr, node[key], root)) {
            out.push(node[key])
          }
        }
      }
      return
    }
  }
}

function evaluateSegments(startNode: unknown, segments: JsonPathSegment[], root: unknown): unknown[] {
  let current: unknown[] = [startNode]
  for (const segment of segments) {
    const next: unknown[] = []
    for (const node of current) {
      if (segment.recursive) {
        const targets: unknown[] = []
        collectDescendants(node, targets, new Set<object>())
        for (const target of targets) {
          for (const sel of segment.selectors) {
            applySelector(target, sel, root, next)
          }
        }
      } else {
        for (const sel of segment.selectors) {
          applySelector(node, sel, root, next)
        }
      }
    }
    current = next
    if (current.length === 0) break
  }
  return current
}

/** Evaluate a JSONPath expression and return all matched values in deterministic order. */
export function evaluateJsonPath(data: unknown, expr: string | ParsedJsonPath): unknown[] {
  const parsed = typeof expr === 'string' ? parseJsonPath(expr) : expr
  return evaluateSegments(data, parsed.segments, data)
}

/**
 * Deterministic single-value vs array projection for a single JSONPath expression:
 * - Singular paths (`$.a.b[0]`, `$`): returns the matched value directly, or `undefined` if absent.
 * - Multi-match paths (wildcards, slices, unions, filters, recursive descent): always returns `unknown[]`.
 */
export function extractJsonPathValue(data: unknown, expr: string | ParsedJsonPath): unknown {
  const parsed = typeof expr === 'string' ? parseJsonPath(expr) : expr
  const matches = evaluateJsonPath(data, parsed)
  if (parsed.isSingular) {
    return matches.length > 0 ? matches[0] : undefined
  }
  return matches
}

/**
 * Project a JSON value onto one or more JSONPath expressions, returning a deterministic
 * key-sorted object mapping each normalized path to its extracted value.
 *
 * Absent singular paths are omitted so missing values remain distinguishable from `null`,
 * while mutations anywhere outside the selected paths are excluded entirely.
 */
export function projectByJsonPaths(
  data: unknown,
  paths: string | readonly string[],
): Record<string, unknown> {
  const list = typeof paths === 'string' ? [paths] : [...paths]
  const parsedByNormalized = new Map<string, ParsedJsonPath>()
  for (const rawPath of list) {
    const parsed = parseJsonPath(rawPath)
    if (!parsedByNormalized.has(parsed.normalized)) {
      parsedByNormalized.set(parsed.normalized, parsed)
    }
  }

  const sortedPaths = [...parsedByNormalized.keys()].sort(compareKeys)
  const projected: Record<string, unknown> = {}
  for (const norm of sortedPaths) {
    const parsed = parsedByNormalized.get(norm)!
    const matches = evaluateJsonPath(data, parsed)
    if (parsed.isSingular) {
      if (matches.length > 0 && matches[0] !== undefined) {
        projected[norm] = matches[0]
      }
    } else {
      projected[norm] = matches
    }
  }
  return projected
}
