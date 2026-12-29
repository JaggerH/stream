import type { LlmClientConfig } from '../intelligence/index.ts'
import type { Belief, KnowledgeMiddlewareStore } from '../knowledge/index.ts'
import { isPlainObject, nonEmptyString, slugify } from './internal.ts'

export interface ContradictionRecord {
  priorBeliefId: string
  priorClaim: string
  priorRecordedAt: string
  newBeliefId: string
  newClaim: string
  newRecordedAt: string
  entityName: string
  reason: string
  confidence: number
}

export interface DetectContradictionsOptions {
  llm?: LlmClientConfig
  /** Alias for `llm`. */
  llmConfig?: LlmClientConfig
  /** Maximum candidate pairs evaluated per call. Default `20`. */
  maxChecks?: number
  /** Minimum hours between prior belief and new belief. Default `6`. */
  minGapHours?: number
  /** Lookback horizon in days for prior beliefs. Default `14`. */
  lookbackDays?: number
  /** Minimum confidence required to supersede a prior belief. Default `0.75`. */
  minConfidence?: number
  /** Allow conservative deterministic heuristic when LLM is absent or fails. Default `true`. */
  allowHeuristicFallback?: boolean
  /** Timeout per LLM check in ms. Default `20000`. */
  timeoutMs?: number
}

export interface DetectContradictionsResult {
  contradictions: ContradictionRecord[]
  checkedPairs: number
  llmCalls: number
  mode: 'llm' | 'heuristic' | 'mixed' | 'skipped'
  warnings: string[]
}

const CONTRADICTION_SYSTEM_PROMPT = `You are a strict factual consistency auditor for a bi-temporal knowledge graph.
Determine whether the NEW claim directly contradicts, reverses, cancels, or invalidates the PRIOR claim about the same entity (e.g., policy reversal, pricing change, product launch cancellation, stance flip, leadership/acquisition reversal).
Do NOT flag ordinary follow-up news, unrelated updates, or complementary details as contradictions.

Return strict JSON ONLY:
{"contradicts": true|false, "confidence": 0.0-1.0, "reason": "<concise 1-sentence reason>"}`

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'it', 'its',
  'this', 'that', 'these', 'those', 'their', 'our', 'your', 'into', 'over', 'after', 'before',
  'about', 'new', 'now', 'all', 'more', 'most', 'says', 'said', 'report', 'reports', 'announces',
  'announced', 'update', 'updates', 'company', 'inc', 'corp', 'llc', 'ltd',
])

const POSITIVE_STANCE_RE =
  /\b(?:will|plans?\s+to|launches?|launched|launching|releases?|released|enables?|enabled|allows?|allowed|supports?|supported|keeps?|keeping|free|open[- ]source|open[- ]sourced|opens?|confirmed|confirms|proceeds?|proceeding|expands?|expanding|acquires?|acquiring|raises?|increases?|starts?|starting|rolls?\s+out|introduces?)\b|推出|发布|上线|开放|免费|开源|支持|启用|恢复|确认|收购|计划/i

const NEGATIVE_STANCE_RE =
  /\b(?:cancels?|canceled|cancelled|cancelling|halts?|halted|stops?|stopped|disables?|disabled|bans?|banned|blocks?|blocked|removes?|removed|drops?|dropped|discontinues?|discontinued|delays?|delayed|postpones?|postponed|suspends?|suspended|abandons?|abandoned|reverses?|reversed|revokes?|revoked|closes?|closed|shuts?\s+down|shut\s+down|proprietary|closed[- ]source|paid[- ]only|paywall(?:ed)?|won't|will\s+not|no\s+longer|denies?|denied|rejects?|rejected|scraps?|scrapped|pulls?\s+back|walks?\s+back|backtracks?|kills?|killed)\b|取消|停止|暂停|下线|禁用|封禁|移除|放弃|推迟|延期|撤回|逆转|关闭|闭源|收费|不再|否认|拒绝/i

const PRICING_CONTEXT_RE =
  /\b(?:price|prices|pricing|cost|costs|fee|fees|subscription|tier|plan|rate|per\s+million|per\s+month|\/mo|\/month|\/year|billing|tariff)\b|价格|定价|资费|收费|月费|年费|涨价|降价/i

const PRICE_TOKEN_RE = /(?:\$\s?\d+(?:,\d{3})*(?:\.\d+)?(?:\s?[kmb])?|\d+(?:\.\d+)?\s?%|\b\d+(?:\.\d+)?\s?(?:usd|eur|cny|rmb)\b)/gi

const POLARITY_NOISE_WORDS = new Set([
  'will', 'not', 'no', 'longer', 'plan', 'plans', 'launch', 'launched', 'cancel', 'canceled',
  'cancelled', 'halt', 'halted', 'stop', 'stopped', 'enable', 'enabled', 'disable', 'disabled',
  'allow', 'allowed', 'ban', 'banned', 'block', 'blocked', 'remove', 'removed', 'drop', 'dropped',
  'discontinue', 'discontinued', 'delay', 'delayed', 'suspend', 'suspended', 'abandon', 'abandoned',
  'reverse', 'reversed', 'revoke', 'revoked', 'close', 'closed', 'open', 'free', 'paid', 'shut',
  'down', 'confirmed', 'denied', 'reject', 'rejected', 'scrap', 'scrapped', 'keep', 'keeps',
  'increase', 'increases', 'increased', 'raise', 'raises', 'raised', 'cut', 'cuts', 'lower', 'lowers',
])

function extractContentTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '')
    if (tok.length >= 2 && !STOPWORDS.has(tok)) tokens.add(tok)
  }
  // CJK 2-grams for Chinese claims
  const cjkChunks = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const chunk of cjkChunks) {
    if (chunk.length <= 4) tokens.add(chunk)
    for (let i = 0; i < chunk.length - 1; i += 1) {
      tokens.add(chunk.slice(i, i + 2))
    }
  }
  return tokens
}

function subjectTokens(text: string, entityName?: string): Set<string> {
  const all = extractContentTokens(text)
  const entityToks = entityName ? extractContentTokens(entityName.replace(/\.[a-z]{2,}$/i, '').replace(/[._-]+/g, ' ')) : new Set<string>()
  const out = new Set<string>()
  for (const t of all) {
    if (!POLARITY_NOISE_WORDS.has(t) && !entityToks.has(t)) out.add(t)
  }
  return out
}

function tokenOverlapMetrics(a: string, b: string, entityName?: string): { sharedCount: number; jaccard: number } {
  const ta = subjectTokens(a, entityName)
  const tb = subjectTokens(b, entityName)
  if (ta.size === 0 || tb.size === 0) return { sharedCount: 0, jaccard: 0 }
  let shared = 0
  for (const t of ta) {
    if (tb.has(t)) shared += 1
  }
  const union = ta.size + tb.size - shared
  return { sharedCount: shared, jaccard: union > 0 ? shared / union : 0 }
}

function extractNormalizedPrices(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of text.matchAll(PRICE_TOKEN_RE)) {
    const norm = m[0].toLowerCase().replace(/[\s,]+/g, '')
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

export function isPotentialContradictionPair(priorText: string, newText: string): boolean {
  const priorNeg = NEGATIVE_STANCE_RE.test(priorText)
  const priorPos = POSITIVE_STANCE_RE.test(priorText)
  const newNeg = NEGATIVE_STANCE_RE.test(newText)
  const newPos = POSITIVE_STANCE_RE.test(newText)
  if ((priorPos && !priorNeg && newNeg) || (priorNeg && !priorPos && newPos && !newNeg)) {
    return true
  }
  if (PRICING_CONTEXT_RE.test(priorText) && PRICING_CONTEXT_RE.test(newText)) {
    const p1 = extractNormalizedPrices(priorText)
    const p2 = extractNormalizedPrices(newText)
    if (p1.length > 0 && p2.length > 0) {
      const s1 = new Set(p1)
      if (p2.some((p) => !s1.has(p))) return true
    }
  }
  return false
}

function evaluateHeuristicContradiction(
  priorClaim: string,
  newClaim: string,
  entityName?: string,
): { contradicts: boolean; confidence: number; reason: string } {
  const { sharedCount, jaccard } = tokenOverlapMetrics(priorClaim, newClaim, entityName)
  if (sharedCount < 2 && jaccard < 0.25) {
    return { contradicts: false, confidence: 0, reason: 'insufficient topical overlap' }
  }

  // Case 1: Explicit pricing/rate revision on overlapping pricing claims
  if (PRICING_CONTEXT_RE.test(priorClaim) && PRICING_CONTEXT_RE.test(newClaim)) {
    const priorPrices = extractNormalizedPrices(priorClaim)
    const newPrices = extractNormalizedPrices(newClaim)
    if (priorPrices.length > 0 && newPrices.length > 0) {
      const priorSet = new Set(priorPrices)
      const changed = newPrices.some((p) => !priorSet.has(p))
      if (changed) {
        return {
          contradicts: true,
          confidence: 0.85,
          reason: `Pricing or rate value changed (${priorPrices.join(', ')} -> ${newPrices.join(', ')})`,
        }
      }
    }
  }

  // Case 2: Clear polarity/stance reversal on overlapping subject tokens
  const priorNeg = NEGATIVE_STANCE_RE.test(priorClaim)
  const priorPos = POSITIVE_STANCE_RE.test(priorClaim)
  const newNeg = NEGATIVE_STANCE_RE.test(newClaim)
  const newPos = POSITIVE_STANCE_RE.test(newClaim)

  const flippedPosToNeg = priorPos && !priorNeg && newNeg
  const flippedNegToPos = priorNeg && !priorPos && newPos && !newNeg
  if ((flippedPosToNeg || flippedNegToPos) && (sharedCount >= 2 || jaccard >= 0.3)) {
    return {
      contradicts: true,
      confidence: 0.82,
      reason: flippedPosToNeg
        ? 'Newer claim reverses or cancels the earlier positive commitment/policy'
        : 'Newer claim reverses an earlier restriction, halt, or cancellation',
    }
  }

  return { contradicts: false, confidence: 0.1, reason: 'no direct reversal detected' }
}

function parseJsonObjectLenient(rawContent: string): unknown {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
  return JSON.parse(candidate)
}

async function callContradictionLlm(
  llm: LlmClientConfig,
  entityName: string,
  priorBelief: Belief,
  newBelief: Belief,
  timeoutMs: number,
): Promise<{ contradicts: boolean; confidence: number; reason: string }> {
  const baseUrl = nonEmptyString(llm.baseUrl)
  const model = nonEmptyString(llm.model)
  const apiKey = nonEmptyString(llm.apiKey)
  if (!baseUrl || !model || !apiKey) {
    throw new Error('Incomplete LLM configuration for contradiction detection')
  }

  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const endpoint = trimmedBase.endsWith('/chat/completions')
    ? trimmedBase
    : `${trimmedBase}/chat/completions`
  const fetchImpl = llm.fetchImpl ?? globalThis.fetch
  const effectiveTimeoutMs =
    typeof llm.timeoutMs === 'number' && llm.timeoutMs > 0 ? Math.min(llm.timeoutMs, timeoutMs) : timeoutMs

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
  timer.unref?.()

  let res: Response
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 300,
        messages: [
          { role: 'system', content: CONTRADICTION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              entity: entityName,
              priorClaim: priorBelief.claimText,
              priorRecordedAt: priorBelief.recordedAt,
              newClaim: newBelief.claimText,
              newRecordedAt: newBelief.recordedAt,
            }),
          },
        ],
      }),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    throw new Error(`Contradiction LLM endpoint returned HTTP ${res.status}`)
  }

  const payload = (await res.json()) as Record<string, unknown>
  const choices = Array.isArray(payload?.choices) ? payload.choices : []
  const firstChoice = isPlainObject(choices[0]) ? choices[0] : null
  const message = firstChoice && isPlainObject(firstChoice.message) ? firstChoice.message : null
  const content = typeof message?.content === 'string' ? message.content : ''
  if (!content.trim()) {
    throw new Error('Contradiction LLM returned empty content')
  }

  const parsed = parseJsonObjectLenient(content)
  if (!isPlainObject(parsed)) {
    throw new Error('Contradiction LLM returned non-object JSON')
  }
  const contradicts = parsed.contradicts === true
  const rawConf = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
    ? parsed.confidence
    : contradicts
      ? 0.8
      : 0
  const confidence = Math.min(1, Math.max(0, rawConf))
  const reason = nonEmptyString(parsed.reason) ?? (contradicts ? 'Direct contradiction detected' : 'No contradiction')
  return { contradicts, confidence, reason }
}

const GENERIC_NON_ENTITY_LEADS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'new', 'latest', 'breaking', 'exclusive',
  'report', 'reports', 'coverage', 'update', 'updates', 'updated', 'analysis', 'opinion', 'review',
  'how', 'why', 'what', 'when', 'where', 'who', 'which', 'watch', 'live', 'today', 'here', 'there',
  'after', 'before', 'during', 'under', 'over', 'into', 'from', 'with', 'without', 'inside',
  'first', 'second', 'third', 'major', 'top', 'best', 'more', 'most', 'some', 'many', 'all',
  'quarterly', 'annual', 'daily', 'weekly', 'monthly', 'global', 'local', 'official', 'internal',
  'companion', 'note', 'notes', 'summary', 'digest', 'roundup', 'brief', 'alert', 'notice',
])

const EDITORIAL_PREFIX_RE =
  /^(?:\[[^\]]+\]\s*|(?:breaking|exclusive|report|coverage|update|updated|analysis|opinion|review|live|watch|alert)\s*[:—–-]\s*)+/i

const ENGLISH_SUBJECT_VERB_RE =
  /^([A-Z][A-Za-z0-9&'.-]*(?:\s+(?:[A-Z][A-Za-z0-9&'.-]*|of|&)){0,3})\s+(?:announces?|announced|launches?|launched|releases?|released|cancels?|canceled|cancelled|halts?|halted|stops?|stopped|delays?|delayed|postpones?|postponed|reverses?|reversed|revokes?|revoked|plans?|planned|confirms?|confirmed|denies?|denied|rejects?|rejected|raises?|raised|cuts?|cut|lowers?|lowered|drops?|dropped|increases?|increased|acquires?|acquired|files?|filed|opens?|opened|closes?|closed|shuts?|shut|suspends?|suspended|abandons?|abandoned|enables?|enabled|disables?|disabled|bans?|banned|blocks?|blocked|removes?|removed|keeps?|kept|moves?|moved|shifts?|shifted|rolls?|rolled|introduces?|introduced|unveils?|unveiled|publishes?|published|reports?|reported|says?|said|scraps?|scrapped|pulls?|pulled|walks?|walked|kills?|killed|discontinues?|discontinued|expands?|expanded|starts?|started|ends?|ended|hires?|hired|names?|named|taps?|tapped|backs?|backed|leads?|led|invests?|invested|partners?|partnered|sues?|sued|faces?|faced|wins?|won|loses?|lost|sets?|set|prices?|priced|charges?|charged|requires?|required|mandates?|mandated|is|are|was|were|will|has|have|to)\b/

const ENGLISH_POSSESSIVE_LEAD_RE =
  /^([A-Z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*){0,2})['’]s\b/

const COLON_OR_DASH_LEAD_RE =
  /^([A-Z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*){0,2})\s*(?::|—|–|\s-\s)/

const CJK_SUBJECT_VERB_RE =
  /^([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff·.-]{1,14}?)(?:宣布|发布|推出|取消|停止|暂停|下线|放弃|推迟|延期|涨价|降价|开源|闭源|收购|融资|确认|否认|上线|关闭|回应|撤回|启用|禁用|封禁|移除|计划|正式|开启|结束)/

function cleanExtractedEntity(raw: string): string | null {
  const trimmed = raw
    .replace(/^['"“”‘’(\[]+|['"“”‘’)\],.;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!trimmed || trimmed.length < 2 || trimmed.length > 64) return null
  const words = trimmed.split(' ')
  if (words.every((w) => GENERIC_NON_ENTITY_LEADS.has(w.toLowerCase()))) return null
  if (GENERIC_NON_ENTITY_LEADS.has(words[0]!.toLowerCase())) {
    const rest = words.slice(1).join(' ').trim()
    if (rest.length >= 2 && /^[A-Z\u4e00-\u9fff]/.test(rest)) {
      return cleanExtractedEntity(rest)
    }
    return null
  }
  return trimmed
}

function tryExtractEntityFromSentence(rawText: string): string | null {
  const cleaned = rawText.replace(/\s+/g, ' ').trim().replace(EDITORIAL_PREFIX_RE, '').trim()
  if (!cleaned) return null

  for (const re of [ENGLISH_SUBJECT_VERB_RE, ENGLISH_POSSESSIVE_LEAD_RE, COLON_OR_DASH_LEAD_RE, CJK_SUBJECT_VERB_RE]) {
    const m = re.exec(cleaned)
    if (m && m[1]) {
      const candidate = cleanExtractedEntity(m[1])
      if (candidate) return candidate
    }
  }
  return null
}

/**
 * Extract a canonical subject entity from an event title/summary using generic
 * grammatical and structural proper-noun rules (zero hardcoded entity/site lists),
 * falling back to the cleaned `primaryDomain` when no proper-noun subject is found.
 */
export function extractSubjectEntity(
  title: string,
  summary?: string,
  primaryDomain?: string,
): string {
  const fromTitle = nonEmptyString(title) ? tryExtractEntityFromSentence(title) : null
  if (fromTitle) return fromTitle

  const cleanSummary = nonEmptyString(summary)
  const fromSummary = cleanSummary
    ? tryExtractEntityFromSentence(cleanSummary.split(/[.!?\n。！？]/)[0] ?? cleanSummary)
    : null
  if (fromSummary) return fromSummary

  const domain = nonEmptyString(primaryDomain)?.toLowerCase().replace(/^www\./, '')
  return domain ?? 'unknown'
}

function findPriorActiveBeliefs(
  store: KnowledgeMiddlewareStore,
  newBelief: Belief,
  minGapMs: number,
  lookbackMs: number,
): Belief[] {
  const newMs = Date.parse(newBelief.recordedAt)
  if (!Number.isFinite(newMs)) return []

  const earliestIso = new Date(newMs - lookbackMs).toISOString()
  const latestIso = new Date(newMs - minGapMs).toISOString()

  const metaDomain = nonEmptyString(newBelief.metadata?.primaryDomain)?.toLowerCase().replace(/^www\./, '')
  const metaDomainSlugId = metaDomain ? `entity:${slugify(metaDomain, 'source')}` : null
  const entityTokenLower = newBelief.entityName.trim().toLowerCase()
  const entityDomainPrefix =
    entityTokenLower.length >= 3 && !entityTokenLower.includes('.') && !entityTokenLower.includes(' ')
      ? `${entityTokenLower}.%`
      : null

  const matchClauses: string[] = [
    'LOWER(entity_id) = LOWER(?)',
    'LOWER(entity_name) = LOWER(?)',
  ]
  const matchParams: unknown[] = [newBelief.entityId, newBelief.entityName]

  if (metaDomain && metaDomainSlugId) {
    matchClauses.push('LOWER(entity_id) = LOWER(?)', 'LOWER(entity_name) = LOWER(?)')
    matchParams.push(metaDomainSlugId, metaDomain)
  }
  if (entityDomainPrefix) {
    matchClauses.push('LOWER(entity_name) LIKE ?')
    matchParams.push(entityDomainPrefix)
  }

  const rows = store.db
    .prepare(
      `SELECT id FROM knowledge_beliefs
        WHERE namespace = ?
          AND id != ?
          AND superseded_by IS NULL
          AND lifecycle IN ('active', 'stale')
          AND (${matchClauses.join(' OR ')})
          AND recorded_at >= ?
          AND recorded_at <= ?
        ORDER BY recorded_at DESC
        LIMIT 12`,
    )
    .all(
      newBelief.namespace,
      newBelief.id,
      ...matchParams,
      earliestIso,
      latestIso,
    ) as Array<{ id: string }>

  const priors: Belief[] = []
  for (const row of rows) {
    const b = store.beliefs.get(row.id)
    if (b) priors.push(b)
  }
  return priors
}

/**
 * Detect genuine cross-day contradictions between newly written beliefs and active prior
 * beliefs for the same entity. When confirmed (`contradicts === true && confidence >= minConfidence`),
 * marks the prior belief `superseded_by = newBelief.id`, `valid_to = newBelief.recordedAt`,
 * and records structured contradiction evidence inside `newBelief.metadata`.
 */
export async function detectCrossDayContradictions(
  store: KnowledgeMiddlewareStore,
  newBeliefs: ReadonlyArray<Belief>,
  opts: DetectContradictionsOptions = {},
): Promise<DetectContradictionsResult> {
  if (!Array.isArray(newBeliefs) || newBeliefs.length === 0) {
    return {
      contradictions: [],
      checkedPairs: 0,
      llmCalls: 0,
      mode: 'skipped',
      warnings: [],
    }
  }

  const maxChecks =
    typeof opts.maxChecks === 'number' && Number.isFinite(opts.maxChecks) && opts.maxChecks >= 0
      ? Math.floor(opts.maxChecks)
      : 20
  const minGapHours =
    typeof opts.minGapHours === 'number' && Number.isFinite(opts.minGapHours) && opts.minGapHours >= 0
      ? opts.minGapHours
      : 6
  const lookbackDays =
    typeof opts.lookbackDays === 'number' && Number.isFinite(opts.lookbackDays) && opts.lookbackDays > 0
      ? opts.lookbackDays
      : 14
  const minConfidence =
    typeof opts.minConfidence === 'number' && Number.isFinite(opts.minConfidence)
      ? opts.minConfidence
      : 0.75
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 20_000

  const llm = opts.llm ?? opts.llmConfig
  const hasLlm = Boolean(
    llm && nonEmptyString(llm.baseUrl) && nonEmptyString(llm.model) && nonEmptyString(llm.apiKey),
  )
  const allowHeuristicFallback = opts.allowHeuristicFallback !== false

  if (!hasLlm && !allowHeuristicFallback) {
    return {
      contradictions: [],
      checkedPairs: 0,
      llmCalls: 0,
      mode: 'skipped',
      warnings: [],
    }
  }

  const minGapMs = minGapHours * 3_600_000
  const lookbackMs = lookbackDays * 86_400_000
  const contradictions: ContradictionRecord[] = []
  const warnings: string[] = []
  const supersededIds = new Set<string>()
  let checkedPairs = 0
  let llmCalls = 0
  let llmUsedCount = 0
  let heuristicUsedCount = 0

  for (const newBelief of newBeliefs) {
    if (checkedPairs >= maxChecks) break
    const priors = findPriorActiveBeliefs(store, newBelief, minGapMs, lookbackMs)
    if (priors.length === 0) continue

    const newEvidenceList: ContradictionRecord[] = Array.isArray(newBelief.metadata?.contradictions)
      ? ([...(newBelief.metadata.contradictions as ContradictionRecord[])])
      : []

    for (const prior of priors) {
      if (checkedPairs >= maxChecks) break
      if (supersededIds.has(prior.id)) continue
      if (prior.claimText.trim().toLowerCase() === newBelief.claimText.trim().toLowerCase()) continue

      // Pre-filter for topical overlap (excluding entity name tokens) to skip unrelated news about the same entity
      const overlap = tokenOverlapMetrics(prior.claimText, newBelief.claimText, newBelief.entityName)
      if (overlap.sharedCount < 2 && overlap.jaccard < 0.2) continue

      checkedPairs += 1
      let verdict: { contradicts: boolean; confidence: number; reason: string } | null = null

      if (hasLlm && llm) {
        llmCalls += 1
        try {
          verdict = await callContradictionLlm(llm, newBelief.entityName, prior, newBelief, timeoutMs)
          llmUsedCount += 1
        } catch (err) {
          warnings.push(
            `detectCrossDayContradictions LLM failed for (${prior.id} -> ${newBelief.id}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          if (allowHeuristicFallback) {
            verdict = evaluateHeuristicContradiction(prior.claimText, newBelief.claimText, newBelief.entityName)
            heuristicUsedCount += 1
          }
        }
      } else if (allowHeuristicFallback) {
        verdict = evaluateHeuristicContradiction(prior.claimText, newBelief.claimText, newBelief.entityName)
        heuristicUsedCount += 1
      }

      if (!verdict || !verdict.contradicts || verdict.confidence < minConfidence) continue

      store.beliefs.markSuperseded(prior.id, newBelief.id, newBelief.recordedAt)
      supersededIds.add(prior.id)

      const record: ContradictionRecord = {
        priorBeliefId: prior.id,
        priorClaim: prior.claimText,
        priorRecordedAt: prior.recordedAt,
        newBeliefId: newBelief.id,
        newClaim: newBelief.claimText,
        newRecordedAt: newBelief.recordedAt,
        entityName: newBelief.entityName,
        reason: verdict.reason,
        confidence: Math.round(verdict.confidence * 1000) / 1000,
      }
      contradictions.push(record)
      newEvidenceList.push(record)
    }

    if (newEvidenceList.length > 0) {
      const latest = newEvidenceList[newEvidenceList.length - 1]!
      store.beliefs.updateMetadata(newBelief.id, {
        contradiction: latest,
        contradictions: newEvidenceList,
      })
    }
  }

  const mode: DetectContradictionsResult['mode'] =
    llmUsedCount === 0 && heuristicUsedCount === 0
      ? 'skipped'
      : llmUsedCount > 0 && heuristicUsedCount > 0
        ? 'mixed'
        : llmUsedCount > 0
          ? 'llm'
          : 'heuristic'

  return {
    contradictions,
    checkedPairs,
    llmCalls,
    mode,
    warnings,
  }
}
