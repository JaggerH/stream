/**
 * Built-in LLM semantic clustering, anti-over-merge guardrail, and batched relevance
 * scoring for Stream intelligence (`src/intelligence/llm-cluster.ts`).
 *
 * Design principles:
 * - Zero new external dependencies (uses standard Web `fetch` / injectable `fetchImpl`).
 * - Zero `process.env` reads (embeddable-engine D1 compliant): all client config is passed
 *   explicitly via `LlmClientConfig`.
 * - Graceful deterministic fallback when `llmConfig` / `apiKey` is omitted or on LLM
 *   transport/parse errors (`fallbackOnError !== false`).
 * - Defense-in-depth anti-over-merge: both prompt-level hard rules and a post-LLM
 *   deterministic guardrail (`validateMergeGroup` / `applyAntiOverMergeGuard`) that vetoes
 *   merging a focused controversy/policy/opinion/analysis piece into a broad release
 *   roundup/overview unless they share a canonical URL or near-identical factual title.
 */

import { performance } from 'node:perf_hooks'
import {
  attributePrimarySource,
  type AttributionOptions,
  type AttributionResult,
  type AttributionSignal,
} from './attribution.ts'
import {
  evaluateBridging,
  type BridgingEvaluation,
  type BridgingPolicy,
  type BridgingSignal,
} from './bridging.ts'

// ─── Public Types ────────────────────────────────────────────────────────────

export interface LlmClientConfig {
  baseUrl: string
  apiKey?: string
  model: string
  temperature?: number
  timeoutMs?: number
  concurrency?: number
  batchSize?: number
  fetchImpl?: typeof fetch
}

export type ExecutionMode = 'llm' | 'deterministic_fallback'

export interface LlmUsageStats {
  llmCalls: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  elapsedMs: number
}

export interface ClusterableSignal extends AttributionSignal, BridgingSignal {
  signalId: string
  sourceId: string
  title?: string
  bodyText?: string
  snippet?: string
  canonicalUrl?: string
  url?: string
  author?: string
  publishedAt?: string
  ingestedAt?: string
  firstSeenAt?: string
  campTag?: string
  credibilityTier?: 1 | 2 | 3 | 4
  rawPayload?: Record<string, unknown>
}

export type SignalAngle =
  | 'focused_policy_controversy'
  | 'focused_opinion_analysis'
  | 'discussion_thread'
  | 'broad_release_roundup'
  | 'general_release'

export interface VetoedMerge {
  signalIds: [string, string]
  reason: string
  leftTitle: string
  rightTitle: string
  leftAngles: SignalAngle[]
  rightAngles: SignalAngle[]
}

export interface MergeValidationResult<T extends ClusterableSignal = ClusterableSignal> {
  allowed: boolean
  subgroups: T[][]
  vetoedMerges: VetoedMerge[]
}

export interface AntiOverMergeGuardResult<T extends ClusterableSignal = ClusterableSignal> {
  groups: T[][]
  vetoedMerges: VetoedMerge[]
}

export interface EventCluster<T extends ClusterableSignal = ClusterableSignal> {
  clusterId: string
  clusterIndex: number
  primary: T
  signals: T[]
  sources: string[]
  attribution: AttributionResult<T>
  bridging: BridgingEvaluation
  mergeMethod: 'singleton' | 'canonical_url' | 'llm_semantic' | 'deterministic_title'
}

export interface ClusterSignalsOptions {
  llmConfig?: LlmClientConfig
  /** Fall back to deterministic clustering on missing key or LLM error. Default `true`. */
  fallbackOnError?: boolean
  /** Maximum completion tokens requested for semantic clustering. Default `1024`. */
  maxTokens?: number
  /** Custom L2 attribution options. */
  attributionOptions?: AttributionOptions
  /** Custom L4 bridging policy. Defaults to open-pool `{}` (neutral 1.0). */
  bridgingPolicy?: BridgingPolicy
  /** Optional override for the clustering system prompt. */
  systemPrompt?: string
}

export interface ClusterSignalsResult<T extends ClusterableSignal = ClusterableSignal> {
  mode: ExecutionMode
  fallbackReason: string | null
  clusters: EventCluster<T>[]
  vetoedMerges: VetoedMerge[]
  urlDedupedCount: number
  semanticMergedCount: number
  uniqueSignalsSentToLlm: number
  usage: LlmUsageStats
}

export interface ScoredEventCluster<T extends ClusterableSignal = ClusterableSignal>
  extends EventCluster<T> {
  llmScore: number
  finalScore: number
  isNoise: boolean
  category: string
  reason: string
  scoreSource: ExecutionMode
}

export interface ScoreClustersOptions {
  llmConfig?: LlmClientConfig
  /** Clusters per LLM request. Defaults to `llmConfig?.batchSize ?? 10`. */
  batchSize?: number
  /** Max concurrent LLM batch requests. Defaults to `llmConfig?.concurrency ?? 4`. */
  concurrency?: number
  /** Fall back to deterministic scoring on missing key or LLM error. Default `true`. */
  fallbackOnError?: boolean
  /** Maximum completion tokens per scoring batch. Default `2048`. */
  maxTokens?: number
  /** Score below which `isNoise` defaults to `true`. Default `6.0`. */
  noiseThreshold?: number
  /** Optional override for the scoring system prompt. */
  systemPrompt?: string
}

export interface ScoreClustersResult<T extends ClusterableSignal = ClusterableSignal> {
  mode: ExecutionMode
  fallbackReason: string | null
  clusters: ScoredEventCluster<T>[]
  usage: LlmUsageStats
}

export interface IntelligenceLlmPipelineOptions {
  llmConfig?: LlmClientConfig
  fallbackOnError?: boolean
  batchSize?: number
  concurrency?: number
  relevanceThreshold?: number
  noiseThreshold?: number
  clusterMaxTokens?: number
  scoreMaxTokens?: number
  attributionOptions?: AttributionOptions
  bridgingPolicy?: BridgingPolicy
  clusterSystemPrompt?: string
  scoreSystemPrompt?: string
}

export interface IntelligenceLlmPipelineStats {
  inputSignals: number
  uniqueSignalsForLlm: number
  urlDedupedCount: number
  semanticMergedCount: number
  vetoedMergeCount: number
  finalClusters: number
  selectedCount: number
  noiseCount: number
}

export interface IntelligenceLlmPipelineResult<T extends ClusterableSignal = ClusterableSignal> {
  mode: ExecutionMode
  clusterMode: ExecutionMode
  scoreMode: ExecutionMode
  fallbackReason: string | null
  clusters: ScoredEventCluster<T>[]
  selected: ScoredEventCluster<T>[]
  mergedGroups: ScoredEventCluster<T>[]
  vetoedMerges: VetoedMerge[]
  stats: IntelligenceLlmPipelineStats
  usage: LlmUsageStats & {
    cluster: LlmUsageStats
    scoring: LlmUsageStats
  }
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

export const DEFAULT_CLUSTERING_SYSTEM_PROMPT = `You are a high-precision multilingual news & tech event deduplication engine.
Your job is to identify groups of items that report on the EXACT SAME underlying factual event, software release, security vulnerability fix, or official announcement — including cross-lingual duplicates (for example, an English report and a Chinese report covering the exact same software release and vulnerability fix such as OpenWrt 25.12.7).

STRICT ANTI-OVER-MERGE RULES (MUST OBEY):
1. Merge ONLY when two items report the EXACT SAME core factual event/release/fix/announcement. Cross-lingual reports of the exact same release or CVE fix MUST be merged.
2. STRICTLY FORBID merging a focused privacy, data-retention, policy, legal, or security-policy controversy/changelog (e.g. "Product X requires data retention by default") with a general product release roundup, overview, or digest post (e.g. "Product X Sonnet and Opus release overview"), even when both mention the exact same product and version number.
3. STRICTLY FORBID merging an independent deep-dive opinion, critique, review, audit, or benchmark-reaction post with a general release announcement or multi-model overview.
4. STRICTLY FORBID merging distinct stories merely because they concern the same company, model family, or product (e.g. a launch overview vs a data-retention policy change vs a benchmark quote vs a user discussion thread vs a separate safety/governance update).
5. When in doubt, DO NOT merge. False negatives are strongly preferred over over-merges.

Return strict JSON ONLY with no prose outside JSON:
{"groups": [[idx1, idx2, ...], ...]}
List ONLY duplicate groups of size >= 2. If there are no exact-event duplicates, return {"groups": []}.`

export const DEFAULT_SCORING_SYSTEM_PROMPT = `You are a senior tech & finance intelligence editor evaluating deduplicated news events for a high-signal daily digest.
Score each event from 0.0 to 10.0:
- 8.5–10.0: Major frontier AI release, critical security vulnerability (CVSS >= 9 or unauthenticated RCE), major M&A/industry shift, landmark policy/infrastructure milestone.
- 7.0–8.4: High-signal technical/engineering release, important AI/market/infrastructure analysis, substantive privacy/policy shift or industry event.
- 4.0–6.9: Moderate news, routine updates, discussion threads, niche promos.
- 0.0–3.9: Noise, low-signal chatter, off-topic/lifestyle/promotional fluff, or routine git push with no release context.
Also set is_noise=true if score < 6.0 (routine/fluff/off-topic/low-signal).

Return strict JSON ONLY with no prose outside JSON:
{"items": [{"idx": <int>, "score": <float>, "is_noise": <bool>, "category": "<tech-news|finance-news|tech-blog|other>", "reason": "<short reason>"}]}`

// ─── Internal Helpers: Text, URLs, & Telemetry ───────────────────────────────

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'source',
])

const TITLE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'with',
  'from', 'is', 'are', 'was', 'were', 'be', 'been', 'will', 'let', 'them', 'it',
  'its', 'this', 'that', 'as', 'into', 'new', 'now', 'after', 'about', 'over',
])

function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10
}

function roundScore(score: number): number {
  const clamped = Math.min(10, Math.max(0, Number.isFinite(score) ? score : 5))
  return Math.round(clamped * 100) / 100
}

function zeroUsage(elapsedMs = 0): LlmUsageStats {
  return {
    llmCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    elapsedMs: roundMs(elapsedMs),
  }
}

function signalTitle(sig: ClusterableSignal): string {
  const raw = typeof sig.title === 'string' && sig.title.trim() ? sig.title.trim() : ''
  if (raw) return raw
  const body = signalPlainText(sig)
  return body.slice(0, 120) || sig.signalId
}

function stripHtml(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function signalPlainText(sig: ClusterableSignal): string {
  const raw =
    typeof sig.bodyText === 'string' && sig.bodyText.trim()
      ? sig.bodyText
      : typeof sig.snippet === 'string' && sig.snippet.trim()
        ? sig.snippet
        : ''
  return raw ? stripHtml(raw) : ''
}

function signalRawUrl(sig: ClusterableSignal): string {
  const raw = sig.canonicalUrl ?? sig.url
  return typeof raw === 'string' ? raw.trim() : ''
}

/** Normalize a URL for exact-canonical-URL deduplication and guard checks. */
export function normalizeCanonicalUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
    if (!host) return null
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/'
    const keptParams: Array<[string, string]> = []
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase()
      if (TRACKING_QUERY_PARAMS.has(lower) || lower.startsWith('utm_')) continue
      keptParams.push([k, v])
    }
    keptParams.sort(([a], [b]) => a.localeCompare(b))
    const query = keptParams.length > 0 ? `?${new URLSearchParams(keptParams).toString()}` : ''
    return `${host}${pathname === '/' ? '' : pathname}${query}`
  } catch {
    return trimmed.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '') || null
  }
}

function normalizeTitleForExactMatch(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s.+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenizeTitle(title: string): Set<string> {
  const norm = normalizeTitleForExactMatch(title)
  const tokens = new Set<string>()
  for (const part of norm.split(/\s+/)) {
    if (!part) continue
    if (TITLE_STOPWORDS.has(part)) continue
    if (part.length === 1 && !/[\p{Script=Han}\d]/u.test(part)) continue
    tokens.add(part)
  }
  return tokens
}

function titleTokenJaccard(a: string, b: string): number {
  const ta = tokenizeTitle(a)
  const tb = tokenizeTitle(b)
  if (ta.size === 0 || tb.size === 0) return 0
  let intersection = 0
  for (const tok of ta) {
    if (tb.has(tok)) intersection += 1
  }
  const union = ta.size + tb.size - intersection
  return union > 0 ? intersection / union : 0
}

// ─── Anti-Over-Merge Guardrail ───────────────────────────────────────────────

const FOCUSED_POLICY_CONTROVERSY_PATTERNS: readonly RegExp[] = [
  /\bdata[-_\s]+retention\b/i,
  /\bprivacy\b/i,
  /\btelemetry\b/i,
  /\bopt[-_\s]?(?:out|in)\b/i,
  /\brequires?\b[^.!?]{0,40}\bby\s+default\b/i,
  /\bdefault\s+data\b/i,
  /\bterms\s+of\s+service\b/i,
  /\bpolicy\s+(?:change|update|controversy|backlash)\b/i,
  /\bcontroversy\b/i,
  /\bbacklash\b/i,
  /\boutcry\b/i,
  /\blawsuit\b/i,
  /\bsued?\b|\bsues\b/i,
  /\bantitrust\b/i,
  /\bauto[-_\s]?refunds?\b/i,
  /\bdefense\s+access\b/i,
  /数据保留|隐私争议|隐私政策|默认开启.{0,12}数据|反垄断|诉讼|抵制|自动退款|用户争议/i,
]

const FOCUSED_OPINION_ANALYSIS_PATTERNS: readonly RegExp[] = [
  /\bopinion\b/i,
  /\bdeep[-_\s]?dive\b/i,
  /\bcritique\b/i,
  /\blineage[-_\s]?audit\b/i,
  /\bpost[-_\s]?mortem\b/i,
  /\breview\b/i,
  /\bhands[-_\s]?on\b/i,
  /\bfirst\s+impressions?\b/i,
  /\bquoting\b/i,
  /\bbenchmark\s+(?:critique|analysis|comparison|reaction)\b/i,
  /\bwhy\s+(?:i|we|you)\b/i,
  /\bhow\s+(?:i|we)\b/i,
  /\bnet[-_\s]?new\s+code\b/i,
  /\bvs\.?\b|\bversus\b/i,
  /深度解析|深度评测|实测体验|观点|评论|吐槽|基准对比/i,
]

const DISCUSSION_THREAD_PATTERNS: readonly RegExp[] = [
  /^ask\s+hn\s*:/i,
  /^show\s+hn\s*:/i,
  /^tell\s+hn\s*:/i,
  /\bare\s+you\s+going\s+to\b/i,
  /\bwhere\s+did\s+you\s+move\b/i,
  /\bdiscussion\s+thread\b/i,
  /网友反馈|大家怎么看/i,
]

const BROAD_ROUNDUP_TITLE_PATTERNS: readonly RegExp[] = [
  /\broundup\b/i,
  /\boverview\b/i,
  /\bdigest\b/i,
  /\bwrap[-_\s]?up\b/i,
  /\brecap\b/i,
  /\bhighlights\s+from\b/i,
  /\beverything\s+(?:new|announced)\b/i,
  /\b(?:sonnet|opus|haiku|pro|flash|ultra|mini|nano|max|plus)\s+and\s+(?:sonnet|opus|haiku|pro|flash|ultra|mini|nano|max|plus)\b/i,
  /\bprovided\s+\w+\s+will\s+let\b/i,
  /汇总|综述|盘点|一览/i,
]

const BROAD_ROUNDUP_SNIPPET_PATTERNS: readonly RegExp[] = [
  /\breleased\s+(?:two|three|four|multiple|several|\d+)\s+(?:new\s+)?(?:models?|products?|tools?|versions?)\b/i,
  /\blaunched\s+(?:two|three|four|multiple|several|\d+)\s+(?:new\s+)?(?:models?|products?|tools?)\b/i,
  /\broundup\b|\boverview\b|\bdigest\b/i,
]

const GENERAL_RELEASE_PATTERNS: readonly RegExp[] = [
  /\breleased?\b/i,
  /\blaunch(?:es|ed)?\b/i,
  /\bannounc(?:es|ed|ement)\b/i,
  /\bintroducing\b/i,
  /\bnew\s+models?\b/i,
  /发布|推出|正式上线/i,
]

/**
 * Deterministically classify the framing/angle of a signal using its title, URL path,
 * and cleaned snippet so the anti-over-merge guardrail can reject incompatible merges.
 */
export function classifySignalAngles(signal: ClusterableSignal): SignalAngle[] {
  const title = signalTitle(signal)
  const url = signalRawUrl(signal)
  const snippet = signalPlainText(signal).slice(0, 400)
  const titleAndUrl = `${title} ${url}`
  const titleAndSnippet = `${title} ${snippet}`

  const angles: SignalAngle[] = []

  if (FOCUSED_POLICY_CONTROVERSY_PATTERNS.some((re) => re.test(titleAndUrl))) {
    angles.push('focused_policy_controversy')
  }
  if (DISCUSSION_THREAD_PATTERNS.some((re) => re.test(title))) {
    angles.push('discussion_thread')
  }
  if (FOCUSED_OPINION_ANALYSIS_PATTERNS.some((re) => re.test(titleAndUrl))) {
    angles.push('focused_opinion_analysis')
  }
  if (
    BROAD_ROUNDUP_TITLE_PATTERNS.some((re) => re.test(title)) ||
    BROAD_ROUNDUP_SNIPPET_PATTERNS.some((re) => re.test(snippet))
  ) {
    angles.push('broad_release_roundup')
  }
  if (
    angles.length === 0 &&
    GENERAL_RELEASE_PATTERNS.some((re) => re.test(titleAndSnippet))
  ) {
    angles.push('general_release')
  }

  return angles
}

function checkPairMergeAllowed(
  left: ClusterableSignal,
  right: ClusterableSignal,
): { allowed: true } | { allowed: false; veto: VetoedMerge } {
  // Exception 1: exact same normalized canonical URL is always a genuine duplicate.
  const leftUrl = normalizeCanonicalUrl(signalRawUrl(left))
  const rightUrl = normalizeCanonicalUrl(signalRawUrl(right))
  if (leftUrl && rightUrl && leftUrl === rightUrl) {
    return { allowed: true }
  }

  const leftTitle = signalTitle(left)
  const rightTitle = signalTitle(right)

  // Exception 2: near-identical factual title (high token overlap).
  const normLeft = normalizeTitleForExactMatch(leftTitle)
  const normRight = normalizeTitleForExactMatch(rightTitle)
  if (
    (normLeft.length >= 8 && normLeft === normRight) ||
    titleTokenJaccard(leftTitle, rightTitle) >= 0.72
  ) {
    return { allowed: true }
  }

  const leftAngles = classifySignalAngles(left)
  const rightAngles = classifySignalAngles(right)
  const leftSet = new Set(leftAngles)
  const rightSet = new Set(rightAngles)

  const makeVeto = (reason: string): { allowed: false; veto: VetoedMerge } => ({
    allowed: false,
    veto: {
      signalIds: [left.signalId, right.signalId],
      reason,
      leftTitle,
      rightTitle,
      leftAngles,
      rightAngles,
    },
  })

  // Rule 1: focused privacy/data-retention/policy/controversy piece MUST NOT merge with
  // a non-controversy item (especially a broad release roundup or general release post).
  const leftPolicy = leftSet.has('focused_policy_controversy')
  const rightPolicy = rightSet.has('focused_policy_controversy')
  if (leftPolicy !== rightPolicy) {
    const otherSet = leftPolicy ? rightSet : leftSet
    if (otherSet.has('broad_release_roundup')) {
      return makeVeto('focused_policy_vs_release_roundup')
    }
    return makeVeto('focused_policy_vs_general_story')
  }

  // Rule 2: discussion thread (Ask HN / Show HN / poll) MUST NOT merge with a non-discussion item.
  const leftDiscussion = leftSet.has('discussion_thread')
  const rightDiscussion = rightSet.has('discussion_thread')
  if (leftDiscussion !== rightDiscussion) {
    return makeVeto('discussion_thread_vs_news')
  }

  // Rule 3: focused opinion / deep-dive / review / critique / quote MUST NOT merge with
  // a broad release roundup or general release announcement.
  const leftOpinion = leftSet.has('focused_opinion_analysis')
  const rightOpinion = rightSet.has('focused_opinion_analysis')
  if (leftOpinion !== rightOpinion) {
    const otherSet = leftOpinion ? rightSet : leftSet
    if (otherSet.has('broad_release_roundup') || otherSet.has('general_release')) {
      return makeVeto('focused_opinion_vs_release_roundup')
    }
  }

  // Rule 4: broad release roundup / multi-model digest MUST NOT merge with a different
  // single-aspect story unless they share URL or near-identical title (checked above).
  const leftRoundup = leftSet.has('broad_release_roundup')
  const rightRoundup = rightSet.has('broad_release_roundup')
  if (leftRoundup !== rightRoundup) {
    return makeVeto('broad_roundup_vs_single_aspect')
  }

  return { allowed: true }
}

/**
 * Validate a single proposed merge group against deterministic anti-over-merge rules.
 * Any incompatible pairs are split into maximal pairwise-compatible subgroups and
 * recorded transparently in `vetoedMerges`.
 */
export function validateMergeGroup<T extends ClusterableSignal>(
  group: readonly T[],
): MergeValidationResult<T> {
  if (group.length <= 1) {
    return {
      allowed: true,
      subgroups: group.length === 1 ? [[group[0]]] : [],
      vetoedMerges: [],
    }
  }

  const vetoedMerges: VetoedMerge[] = []
  const vetoedPairs = new Set<string>()

  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      const check = checkPairMergeAllowed(group[i], group[j])
      if (!check.allowed) {
        vetoedMerges.push(check.veto)
        vetoedPairs.add(`${i}:${j}`)
      }
    }
  }

  if (vetoedMerges.length === 0) {
    return {
      allowed: true,
      subgroups: [[...group]],
      vetoedMerges: [],
    }
  }

  // Partition into maximal pairwise-compatible subgroups deterministically.
  const subgroupsIdx: number[][] = []
  for (let i = 0; i < group.length; i++) {
    let placed = false
    for (const sub of subgroupsIdx) {
      const compatible = sub.every((existing) => !vetoedPairs.has(`${Math.min(existing, i)}:${Math.max(existing, i)}`))
      if (compatible) {
        sub.push(i)
        placed = true
        break
      }
    }
    if (!placed) {
      subgroupsIdx.push([i])
    }
  }

  return {
    allowed: false,
    subgroups: subgroupsIdx.map((indices) => indices.map((idx) => group[idx])),
    vetoedMerges,
  }
}

/**
 * Run the deterministic anti-over-merge guardrail over a list of candidate signal groups.
 */
export function applyAntiOverMergeGuard<T extends ClusterableSignal>(
  proposedGroups: readonly (readonly T[])[],
): AntiOverMergeGuardResult<T> {
  const groups: T[][] = []
  const vetoedMerges: VetoedMerge[] = []

  for (const proposed of proposedGroups) {
    if (!proposed || proposed.length === 0) continue
    const validation = validateMergeGroup(proposed)
    groups.push(...validation.subgroups)
    vetoedMerges.push(...validation.vetoedMerges)
  }

  return { groups, vetoedMerges }
}

// ─── OpenAI-Compatible JSON Client ───────────────────────────────────────────

interface ValidatedLlmConfig {
  endpoint: string
  apiKey: string
  model: string
  temperature: number
  timeoutMs: number
  concurrency: number
  batchSize: number
  fetchImpl: typeof fetch
}

function validateLlmConfig(
  config: LlmClientConfig | undefined,
): { ok: true; value: ValidatedLlmConfig } | { ok: false; reason: string } {
  if (!config) return { ok: false, reason: 'missing_llm_config' }
  const baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : ''
  if (!baseUrl) return { ok: false, reason: 'missing_base_url' }
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!model) return { ok: false, reason: 'missing_model' }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
  if (!apiKey) return { ok: false, reason: 'missing_api_key' }

  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const endpoint = trimmedBase.endsWith('/chat/completions')
    ? trimmedBase
    : `${trimmedBase}/chat/completions`

  const fetchImpl = config.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'missing_fetch_impl' }
  }

  return {
    ok: true,
    value: {
      endpoint,
      apiKey,
      model,
      temperature: typeof config.temperature === 'number' && Number.isFinite(config.temperature) ? config.temperature : 0,
      timeoutMs: typeof config.timeoutMs === 'number' && config.timeoutMs > 0 ? config.timeoutMs : 30_000,
      concurrency: typeof config.concurrency === 'number' && config.concurrency >= 1 ? Math.floor(config.concurrency) : 4,
      batchSize: typeof config.batchSize === 'number' && config.batchSize >= 1 ? Math.floor(config.batchSize) : 10,
      fetchImpl,
    },
  }
}

class LlmRequestError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'LlmRequestError'
    this.code = code
  }
}

function extractJsonObject(rawContent: string): unknown {
  const cleaned = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
  try {
    return JSON.parse(candidate)
  } catch (err) {
    throw new LlmRequestError(
      'llm_json_parse_error',
      `Failed to parse JSON from LLM response: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function callOpenAiJson(
  cfg: ValidatedLlmConfig,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
): Promise<{ parsed: unknown; promptTokens: number; completionTokens: number; totalTokens: number }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)

  let res: Response
  try {
    res = await cfg.fetchImpl(cfg.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: cfg.temperature,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    })
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message))
    throw new LlmRequestError(
      isAbort ? 'llm_timeout' : 'llm_network_error',
      err instanceof Error ? err.message : String(err),
    )
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    throw new LlmRequestError(`llm_http_${res.status}`, `LLM endpoint returned HTTP ${res.status}`)
  }

  let payload: unknown
  try {
    payload = await res.json()
  } catch (err) {
    throw new LlmRequestError(
      'llm_response_json_error',
      `Failed to decode LLM HTTP response JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  const choices = Array.isArray(record?.choices) ? record.choices : []
  const firstChoice = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : null
  const message =
    firstChoice?.message && typeof firstChoice.message === 'object'
      ? (firstChoice.message as Record<string, unknown>)
      : null
  const content = typeof message?.content === 'string' ? message.content : ''
  if (!content.trim()) {
    throw new LlmRequestError('llm_empty_content', 'LLM response contained empty message content')
  }

  const usageObj =
    record?.usage && typeof record.usage === 'object' ? (record.usage as Record<string, unknown>) : null
  const promptTokens = typeof usageObj?.prompt_tokens === 'number' && Number.isFinite(usageObj.prompt_tokens)
    ? usageObj.prompt_tokens
    : 0
  const completionTokens =
    typeof usageObj?.completion_tokens === 'number' && Number.isFinite(usageObj.completion_tokens)
      ? usageObj.completion_tokens
      : 0
  const totalTokens =
    typeof usageObj?.total_tokens === 'number' && Number.isFinite(usageObj.total_tokens)
      ? usageObj.total_tokens
      : promptTokens + completionTokens

  const parsed = extractJsonObject(content)
  return { parsed, promptTokens, completionTokens, totalTokens }
}

// ─── Stage 1: Semantic Clustering (`clusterSignalsWithLlm`) ──────────────────

function buildCanonicalUrlGroups<T extends ClusterableSignal>(
  signals: readonly T[],
): { uniqueReps: T[]; memberBuckets: T[][]; urlDedupedCount: number } {
  const byUrl = new Map<string, number>()
  const uniqueReps: T[] = []
  const memberBuckets: T[][] = []
  let urlDedupedCount = 0

  for (const sig of signals) {
    const normUrl = normalizeCanonicalUrl(signalRawUrl(sig))
    if (normUrl && byUrl.has(normUrl)) {
      const idx = byUrl.get(normUrl)!
      memberBuckets[idx].push(sig)
      urlDedupedCount += 1
    } else {
      const idx = uniqueReps.length
      if (normUrl) byUrl.set(normUrl, idx)
      uniqueReps.push(sig)
      memberBuckets.push([sig])
    }
  }

  return { uniqueReps, memberBuckets, urlDedupedCount }
}

function buildDeterministicTitleGroups<T extends ClusterableSignal>(
  uniqueReps: readonly T[],
  memberBuckets: readonly (readonly T[])[],
): { groups: T[][]; semanticMergedCount: number } {
  const byTitle = new Map<string, number>()
  const groupIndices: number[][] = []
  let semanticMergedCount = 0

  for (let i = 0; i < uniqueReps.length; i++) {
    const normTitle = normalizeTitleForExactMatch(signalTitle(uniqueReps[i]))
    if (normTitle.length >= 8 && byTitle.has(normTitle)) {
      groupIndices[byTitle.get(normTitle)!].push(i)
      semanticMergedCount += 1
    } else {
      const gIdx = groupIndices.length
      if (normTitle.length >= 8) byTitle.set(normTitle, gIdx)
      groupIndices.push([i])
    }
  }

  const groups = groupIndices.map((indices) => indices.flatMap((idx) => [...memberBuckets[idx]]))
  return { groups, semanticMergedCount }
}

function materializeClusters<T extends ClusterableSignal>(
  groups: readonly (readonly T[])[],
  mergeMode: 'llm' | 'deterministic',
  options: ClusterSignalsOptions,
): EventCluster<T>[] {
  return groups.map((groupSignals, clusterIndex) => {
    const signals = [...groupSignals]
    const attribution = attributePrimarySource(signals, options.attributionOptions)
    const primary = attribution.primary ?? signals[0]
    const bridging = evaluateBridging(signals, options.bridgingPolicy ?? {})
    const sources = [...new Set(signals.map((s) => s.sourceId))]

    let mergeMethod: EventCluster<T>['mergeMethod'] = 'singleton'
    if (signals.length > 1) {
      const distinctUrls = new Set(signals.map((s) => normalizeCanonicalUrl(signalRawUrl(s))).filter(Boolean))
      if (distinctUrls.size <= 1 && distinctUrls.size > 0) {
        mergeMethod = 'canonical_url'
      } else {
        mergeMethod = mergeMode === 'llm' ? 'llm_semantic' : 'deterministic_title'
      }
    }

    return {
      clusterId: `cluster:${primary.signalId}`,
      clusterIndex,
      primary,
      signals,
      sources,
      attribution,
      bridging,
      mergeMethod,
    }
  })
}

/**
 * Cluster signals into deduplicated events using an OpenAI-compatible LLM (including
 * cross-lingual duplicates) followed by the deterministic anti-over-merge guardrail.
 *
 * Automatically falls back to deterministic URL + exact-title clustering when
 * `llmConfig` / `apiKey` is omitted or on LLM failure (unless `fallbackOnError: false`).
 */
export async function clusterSignalsWithLlm<T extends ClusterableSignal>(
  signals: readonly T[],
  options: ClusterSignalsOptions = {},
): Promise<ClusterSignalsResult<T>> {
  const t0 = performance.now()
  const fallbackOnError = options.fallbackOnError !== false

  if (signals.length === 0) {
    const cfgCheck = validateLlmConfig(options.llmConfig)
    return {
      mode: cfgCheck.ok ? 'llm' : 'deterministic_fallback',
      fallbackReason: cfgCheck.ok ? null : cfgCheck.reason,
      clusters: [],
      vetoedMerges: [],
      urlDedupedCount: 0,
      semanticMergedCount: 0,
      uniqueSignalsSentToLlm: 0,
      usage: zeroUsage(performance.now() - t0),
    }
  }

  const { uniqueReps, memberBuckets, urlDedupedCount } = buildCanonicalUrlGroups(signals)

  const runDeterministicFallback = (reason: string): ClusterSignalsResult<T> => {
    const { groups: rawGroups } = buildDeterministicTitleGroups(uniqueReps, memberBuckets)
    const guarded = applyAntiOverMergeGuard(rawGroups)
    const clusters = materializeClusters(guarded.groups, 'deterministic', options)
    return {
      mode: 'deterministic_fallback',
      fallbackReason: reason,
      clusters,
      vetoedMerges: guarded.vetoedMerges,
      urlDedupedCount,
      semanticMergedCount: Math.max(0, uniqueReps.length - clusters.length),
      uniqueSignalsSentToLlm: 0,
      usage: zeroUsage(performance.now() - t0),
    }
  }

  const cfgCheck = validateLlmConfig(options.llmConfig)
  if (!cfgCheck.ok) {
    if (!fallbackOnError) {
      throw new LlmRequestError(cfgCheck.reason, `Invalid LLM configuration: ${cfgCheck.reason}`)
    }
    return runDeterministicFallback(cfgCheck.reason)
  }

  // Nothing to semantically merge if <= 1 unique representative remains after URL dedup.
  if (uniqueReps.length <= 1) {
    const guarded = applyAntiOverMergeGuard(memberBuckets)
    const clusters = materializeClusters(guarded.groups, 'llm', options)
    return {
      mode: 'llm',
      fallbackReason: null,
      clusters,
      vetoedMerges: guarded.vetoedMerges,
      urlDedupedCount,
      semanticMergedCount: 0,
      uniqueSignalsSentToLlm: 0,
      usage: zeroUsage(performance.now() - t0),
    }
  }

  const listing = uniqueReps
    .map((sig, idx) => {
      const title = signalTitle(sig)
      const url = signalRawUrl(sig)
      const snippet = signalPlainText(sig).slice(0, 200)
      const snippetLine = snippet ? `\n    Snippet: ${snippet}` : ''
      const urlLine = url ? `\n    URL: ${url}` : ''
      return `[${idx}] (${sig.sourceId}) ${title}${urlLine}${snippetLine}`
    })
    .join('\n')

  try {
    const llmRes = await callOpenAiJson(
      cfgCheck.value,
      options.systemPrompt ?? DEFAULT_CLUSTERING_SYSTEM_PROMPT,
      `Items (${uniqueReps.length} total):\n${listing}`,
      options.maxTokens ?? 1024,
    )

    const parsedObj =
      llmRes.parsed && typeof llmRes.parsed === 'object'
        ? (llmRes.parsed as Record<string, unknown>)
        : null
    if (!parsedObj || !Array.isArray(parsedObj.groups)) {
      throw new LlmRequestError('llm_invalid_cluster_schema', 'LLM clustering response missing "groups" array')
    }

    // Union-find over representative indices
    const parent = uniqueReps.map((_, i) => i)
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
    for (const grp of parsedObj.groups) {
      if (!Array.isArray(grp)) continue
      const valid = [
        ...new Set(
          grp.filter(
            (x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < uniqueReps.length,
          ),
        ),
      ]
      if (valid.length < 2) continue
      for (let k = 1; k < valid.length; k++) {
        parent[find(valid[k])] = find(valid[0])
      }
    }

    const groupedByRoot = new Map<number, number[]>()
    for (let i = 0; i < uniqueReps.length; i++) {
      const root = find(i)
      const arr = groupedByRoot.get(root) ?? []
      arr.push(i)
      groupedByRoot.set(root, arr)
    }

    const proposedGroups: T[][] = [...groupedByRoot.values()].map((repIndices) =>
      repIndices.flatMap((idx) => memberBuckets[idx]),
    )

    // Defense-in-depth: apply deterministic anti-over-merge guardrail on all proposed groups.
    const guarded = applyAntiOverMergeGuard(proposedGroups)
    const clusters = materializeClusters(guarded.groups, 'llm', options)

    return {
      mode: 'llm',
      fallbackReason: null,
      clusters,
      vetoedMerges: guarded.vetoedMerges,
      urlDedupedCount,
      semanticMergedCount: Math.max(0, uniqueReps.length - clusters.length),
      uniqueSignalsSentToLlm: uniqueReps.length,
      usage: {
        llmCalls: 1,
        promptTokens: llmRes.promptTokens,
        completionTokens: llmRes.completionTokens,
        totalTokens: llmRes.totalTokens,
        elapsedMs: roundMs(performance.now() - t0),
      },
    }
  } catch (err) {
    if (!fallbackOnError) throw err
    const reason = err instanceof LlmRequestError ? err.code : 'llm_unexpected_error'
    return runDeterministicFallback(reason)
  }
}

// ─── Stage 2: Batched Relevance Scoring (`scoreClustersWithLlm`) ─────────────

const HIGH_SIGNAL_KEYWORDS = /\b(?:cve-\d{4}-\d+|cvss|rce|zero[- ]?day|critical\s+vulnerability|frontier|gpt-\d|claude\s+\d|gemini\s+\d|acquisition|acquire|billion|emergency|cyberattack|state\s+of\s+emergency)\b|漏洞|未登录|命令执行|紧急状态|重大|发布|注资|芯片/i
const MEDIUM_SIGNAL_KEYWORDS = /\b(?:release|releases|launches|launched|announces|announced|data\s+retention|constitution|audit|benchmark|api|kernel|linux|security|model|ai)\b|开源|模型|草案|数据中心|合作/i
const NOISE_KEYWORDS = /\b(?:pushed\s+to|christmas\s+tree|wrapup|great\s+year\s+for\s+this\s+blog|advent\s+day|ask\s+hn|holiday\s+usage\s+promotion)\b|假期用量|领一年会员|约饭|众筹/i
const FINANCE_KEYWORDS = /\b(?:insurers?|spending|acquisition|market|stocks?|earnings|sec\.gov|cnbc|prediction\s+market|billion|million|economy|fed)\b|注资|金融|股票|法案|预测市场/i

function deterministicScoreCluster<T extends ClusterableSignal>(
  cluster: EventCluster<T>,
  noiseThreshold: number,
): ScoredEventCluster<T> {
  const title = signalTitle(cluster.primary)
  const text = `${title} ${signalPlainText(cluster.primary).slice(0, 300)}`

  let score = 5.5
  const reasons: string[] = []

  if (HIGH_SIGNAL_KEYWORDS.test(text)) {
    score += 2.2
    reasons.push('high_signal_keywords')
  } else if (MEDIUM_SIGNAL_KEYWORDS.test(text)) {
    score += 1.0
    reasons.push('technical_signal_keywords')
  }

  if (NOISE_KEYWORDS.test(text)) {
    score -= 2.5
    reasons.push('routine_or_chatter')
  }

  if (cluster.attribution.reason === 'official_domain') {
    score += 0.5
    reasons.push(`official_domain:${cluster.attribution.matchedDomain}`)
  }

  if (cluster.attribution.echoCount > 0 && !NOISE_KEYWORDS.test(text)) {
    score += Math.min(1.0, cluster.attribution.echoCount * 0.5)
    reasons.push(`echoes:${cluster.attribution.echoCount}`)
  }

  const llmScore = roundScore(score)
  const finalScore = roundScore(llmScore * cluster.bridging.multiplier)
  const isNoise = llmScore < noiseThreshold
  const category = FINANCE_KEYWORDS.test(text) ? 'finance-news' : 'tech-news'

  return {
    ...cluster,
    llmScore,
    finalScore,
    isNoise,
    category,
    reason: `deterministic_fallback(${reasons.join(', ') || 'baseline'})`,
    scoreSource: 'deterministic_fallback',
  }
}

async function runWithConcurrency<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem, index: number) => Promise<TResult>,
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length)
  let nextIndex = 0
  const limit = Math.max(1, Math.min(concurrency, items.length))

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx], idx)
    }
  })

  await Promise.all(runners)
  return results
}

/**
 * Score deduplicated event clusters in parallel batches using an OpenAI-compatible LLM
 * (`temperature: 0` by default), tracking exact LLM calls, token usage, and latency.
 *
 * Gracefully falls back to deterministic heuristic scoring when `llmConfig` / `apiKey`
 * is missing or on batch error (unless `fallbackOnError: false`).
 */
export async function scoreClustersWithLlm<T extends ClusterableSignal>(
  clusters: readonly EventCluster<T>[],
  options: ScoreClustersOptions = {},
): Promise<ScoreClustersResult<T>> {
  const t0 = performance.now()
  const fallbackOnError = options.fallbackOnError !== false
  const noiseThreshold = options.noiseThreshold ?? 6.0

  if (clusters.length === 0) {
    const cfgCheck = validateLlmConfig(options.llmConfig)
    return {
      mode: cfgCheck.ok ? 'llm' : 'deterministic_fallback',
      fallbackReason: cfgCheck.ok ? null : cfgCheck.reason,
      clusters: [],
      usage: zeroUsage(performance.now() - t0),
    }
  }

  const cfgCheck = validateLlmConfig(options.llmConfig)
  if (!cfgCheck.ok) {
    if (!fallbackOnError) {
      throw new LlmRequestError(cfgCheck.reason, `Invalid LLM configuration: ${cfgCheck.reason}`)
    }
    return {
      mode: 'deterministic_fallback',
      fallbackReason: cfgCheck.reason,
      clusters: clusters.map((c) => deterministicScoreCluster(c, noiseThreshold)),
      usage: zeroUsage(performance.now() - t0),
    }
  }

  const batchSize =
    typeof options.batchSize === 'number' && options.batchSize >= 1
      ? Math.floor(options.batchSize)
      : cfgCheck.value.batchSize
  const concurrency =
    typeof options.concurrency === 'number' && options.concurrency >= 1
      ? Math.floor(options.concurrency)
      : cfgCheck.value.concurrency
  const maxTokens = options.maxTokens ?? 2048
  const systemPrompt = options.systemPrompt ?? DEFAULT_SCORING_SYSTEM_PROMPT

  const batches: Array<Array<{ cluster: EventCluster<T>; position: number }>> = []
  for (let i = 0; i < clusters.length; i += batchSize) {
    batches.push(
      clusters.slice(i, i + batchSize).map((cluster, offset) => ({
        cluster,
        position: i + offset,
      })),
    )
  }

  const usage: LlmUsageStats = {
    llmCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    elapsedMs: 0,
  }
  const scoredByPosition = new Map<number, ScoredEventCluster<T>>()
  let firstFallbackReason: string | null = null

  await runWithConcurrency(batches, concurrency, async (batch) => {
    const listing = batch
      .map(({ cluster, position }) => {
        const sources = cluster.sources.join(', ')
        const primaryTitle = signalTitle(cluster.primary)
        const altTitles =
          cluster.signals.length > 1
            ? ` | Also reported as: ${cluster.signals
                .filter((s) => s.signalId !== cluster.primary.signalId)
                .map((s) => signalTitle(s))
                .join(' ; ')}`
            : ''
        const snippet = signalPlainText(cluster.primary).slice(0, 220)
        const snippetLine = snippet ? `\n    Snippet: ${snippet}` : ''
        return `[${position}] (${sources}; echoCount=${cluster.attribution.echoCount}; primaryReason=${cluster.attribution.reason}) ${primaryTitle}${altTitles}${snippetLine}`
      })
      .join('\n')

    try {
      const llmRes = await callOpenAiJson(
        cfgCheck.value,
        systemPrompt,
        `Evaluate these ${batch.length} events:\n${listing}`,
        maxTokens,
      )
      usage.llmCalls += 1
      usage.promptTokens += llmRes.promptTokens
      usage.completionTokens += llmRes.completionTokens
      usage.totalTokens += llmRes.totalTokens

      const parsedObj =
        llmRes.parsed && typeof llmRes.parsed === 'object'
          ? (llmRes.parsed as Record<string, unknown>)
          : null
      if (!parsedObj || !Array.isArray(parsedObj.items)) {
        throw new LlmRequestError('llm_invalid_score_schema', 'LLM scoring response missing "items" array')
      }

      const returnedByPos = new Map<
        number,
        { score: number; isNoise: boolean; category: string; reason: string }
      >()
      for (const rawItem of parsedObj.items) {
        if (!rawItem || typeof rawItem !== 'object') continue
        const item = rawItem as Record<string, unknown>
        if (typeof item.idx !== 'number' || !Number.isInteger(item.idx)) continue
        const score = roundScore(Number(item.score ?? 5))
        const isNoise = typeof item.is_noise === 'boolean' ? item.is_noise : score < noiseThreshold
        const category = typeof item.category === 'string' && item.category.trim() ? item.category.trim() : 'tech-news'
        const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
        returnedByPos.set(item.idx, { score, isNoise, category, reason })
      }

      for (const { cluster, position } of batch) {
        const hit = returnedByPos.get(position)
        if (hit) {
          scoredByPosition.set(position, {
            ...cluster,
            llmScore: hit.score,
            finalScore: roundScore(hit.score * cluster.bridging.multiplier),
            isNoise: hit.isNoise,
            category: hit.category,
            reason: hit.reason,
            scoreSource: 'llm',
          })
        } else {
          scoredByPosition.set(position, deterministicScoreCluster(cluster, noiseThreshold))
          if (!firstFallbackReason) firstFallbackReason = 'llm_missing_scored_item'
        }
      }
    } catch (err) {
      if (!fallbackOnError) throw err
      const reason = err instanceof LlmRequestError ? err.code : 'llm_unexpected_error'
      if (!firstFallbackReason) firstFallbackReason = reason
      for (const { cluster, position } of batch) {
        scoredByPosition.set(position, deterministicScoreCluster(cluster, noiseThreshold))
      }
    }
  })

  usage.elapsedMs = roundMs(performance.now() - t0)

  const scoredClusters = clusters.map((cluster, idx) =>
    scoredByPosition.get(idx) ?? deterministicScoreCluster(cluster, noiseThreshold),
  )

  const mode: ExecutionMode = firstFallbackReason ? 'deterministic_fallback' : 'llm'

  return {
    mode,
    fallbackReason: firstFallbackReason,
    clusters: scoredClusters,
    usage,
  }
}

// ─── Unified Pipeline (`runIntelligenceLlmPipeline`) ─────────────────────────

/**
 * End-to-end intelligence LLM pipeline:
 * 1. Semantic & cross-lingual clustering (`clusterSignalsWithLlm`) + deterministic
 *    anti-over-merge guardrail + L2 attribution + L4 open-pool/declared bridging.
 * 2. Parallel batched relevance & noise scoring (`scoreClustersWithLlm`).
 * 3. Ranking by `finalScore` descending with complete token, latency, and guardrail telemetry.
 */
export async function runIntelligenceLlmPipeline<T extends ClusterableSignal>(
  signals: readonly T[],
  options: IntelligenceLlmPipelineOptions = {},
): Promise<IntelligenceLlmPipelineResult<T>> {
  const t0 = performance.now()
  const relevanceThreshold = options.relevanceThreshold ?? 7.0

  const clusterResult = await clusterSignalsWithLlm(signals, {
    llmConfig: options.llmConfig,
    fallbackOnError: options.fallbackOnError,
    maxTokens: options.clusterMaxTokens,
    attributionOptions: options.attributionOptions,
    bridgingPolicy: options.bridgingPolicy,
    systemPrompt: options.clusterSystemPrompt,
  })

  const scoreResult = await scoreClustersWithLlm(clusterResult.clusters, {
    llmConfig: options.llmConfig,
    batchSize: options.batchSize,
    concurrency: options.concurrency,
    fallbackOnError: options.fallbackOnError,
    maxTokens: options.scoreMaxTokens,
    noiseThreshold: options.noiseThreshold,
    systemPrompt: options.scoreSystemPrompt,
  })

  const sortedClusters = [...scoreResult.clusters].sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore
    return a.clusterIndex - b.clusterIndex
  })

  const selected = sortedClusters.filter((c) => c.finalScore >= relevanceThreshold)
  const mergedGroups = sortedClusters.filter((c) => c.signals.length > 1)
  const noiseCount = sortedClusters.filter((c) => c.isNoise).length

  const mode: ExecutionMode =
    clusterResult.mode === 'llm' && scoreResult.mode === 'llm' ? 'llm' : 'deterministic_fallback'
  const fallbackReason = clusterResult.fallbackReason ?? scoreResult.fallbackReason ?? null

  return {
    mode,
    clusterMode: clusterResult.mode,
    scoreMode: scoreResult.mode,
    fallbackReason,
    clusters: sortedClusters,
    selected,
    mergedGroups,
    vetoedMerges: clusterResult.vetoedMerges,
    stats: {
      inputSignals: signals.length,
      uniqueSignalsForLlm: clusterResult.uniqueSignalsSentToLlm,
      urlDedupedCount: clusterResult.urlDedupedCount,
      semanticMergedCount: clusterResult.semanticMergedCount,
      vetoedMergeCount: clusterResult.vetoedMerges.length,
      finalClusters: sortedClusters.length,
      selectedCount: selected.length,
      noiseCount,
    },
    usage: {
      llmCalls: clusterResult.usage.llmCalls + scoreResult.usage.llmCalls,
      promptTokens: clusterResult.usage.promptTokens + scoreResult.usage.promptTokens,
      completionTokens: clusterResult.usage.completionTokens + scoreResult.usage.completionTokens,
      totalTokens: clusterResult.usage.totalTokens + scoreResult.usage.totalTokens,
      elapsedMs: roundMs(performance.now() - t0),
      cluster: clusterResult.usage,
      scoring: scoreResult.usage,
    },
  }
}
