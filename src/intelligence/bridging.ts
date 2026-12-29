/**
 * Guarded L4 cross-camp bridging & echo-chamber scoring (Stream M3-A).
 *
 * Fixes exposed by the 5-arena OSS away-game benchmarks:
 *   - Community Notes Arena 5: low-sample brigades and mild 12/20 approval must not
 *     receive a 1.35x bridging boost. Requires `minTotalSamples` (5), `minPerCampSamples`
 *     (2) and `minNetApprovalRatio` (0.65) before a camp counts as qualified.
 *   - Horizon Arena 2: an undeclared pool (`declaredCamps.length < 2`) has no camp
 *     topology, so the multiplier stays neutral at 1.0 (`neutral_undeclared`) instead of
 *     applying the 0.65 echo-chamber penalty to every event.
 */

export type BridgingStatus =
  | 'neutral_undeclared'
  | 'insufficient_samples'
  | 'below_consensus_threshold'
  | 'echo_chamber'
  | 'cross_camp_consensus'
  | 'bridging_pair_consensus'

export interface BridgingSignal {
  signalId?: string
  sourceId?: string
  camp?: string | null
  campTag?: string | null
  camp_tag?: string | null
  /** Explicit approval ratio in [0, 1] (Community Notes helpful / rated ratio). */
  approvalRatio?: number
  netApprovalRatio?: number
  helpfulRatio?: number
  /** Raw rating counts; ratio is computed as helpful / (helpful + notHelpful). */
  helpful?: number
  notHelpful?: number
  upvotes?: number
  downvotes?: number
  positive?: number
  negative?: number
  /** Boolean stance shortcuts. */
  approved?: boolean
  helpfulVote?: boolean
  /** Stance token (`support` / `oppose` / `neutral` / `mixed` ...). */
  stance?: string | null
  [key: string]: unknown
}

export type BridgingMode = 'community_notes' | 'news_cluster'

export interface BridgingPolicy {
  /** Declared camp topology. `[]` (default) means an undeclared open pool. */
  declaredCamps?: string[]
  /** High-value opposing pairs, e.g. `[["primary_vc", "wallstreet_credit"]]`. */
  bridgingPairs?: Array<[string, string]>
  /**
   * Optional preset mode:
   * - `'community_notes'` (default): `minTotalSamples = 5`, `minPerCampSamples = 2`
   * - `'news_cluster'`: `minTotalSamples = 2`, `minPerCampSamples = 1`, `requireDistinctSources = true`
   */
  mode?: BridgingMode
  /** Minimum total declared-camp samples required before any multiplier is applied. */
  minTotalSamples?: number
  /** Minimum independent signals/raters per camp to count as real coverage. */
  minPerCampSamples?: number
  /** Minimum net helpful/positive ratio for a rated/stance camp to qualify. */
  minNetApprovalRatio?: number
  /** Require >= 2 distinct `sourceId`s across qualifying camps before granting a bridging boost. */
  requireDistinctSources?: boolean
  echoPenalty?: number
  crossCampBoost?: number
  bridgingPairBoost?: number
}

export interface ResolvedBridgingPolicy {
  declaredCamps: string[]
  bridgingPairs: Array<[string, string]>
  mode: BridgingMode
  minTotalSamples: number
  minPerCampSamples: number
  minNetApprovalRatio: number
  requireDistinctSources: boolean
  echoPenalty: number
  crossCampBoost: number
  bridgingPairBoost: number
}

export const DEFAULT_BRIDGING_POLICY: ResolvedBridgingPolicy = {
  declaredCamps: [],
  bridgingPairs: [],
  mode: 'community_notes',
  minTotalSamples: 5,
  minPerCampSamples: 2,
  minNetApprovalRatio: 0.65,
  requireDistinctSources: false,
  echoPenalty: 0.65,
  crossCampBoost: 1.15,
  bridgingPairBoost: 1.35,
}

export const NEWS_CLUSTER_BRIDGING_DEFAULTS = {
  mode: 'news_cluster' as const,
  minTotalSamples: 2,
  minPerCampSamples: 1,
  requireDistinctSources: true,
}

export interface CampCoverage {
  camp: string
  samples: number
  netApprovalRatio: number
  qualified: boolean
}

export interface BridgingEvaluation {
  multiplier: number
  status: BridgingStatus
  isEchoChamber: boolean
  reason: string
  /** Samples attributed to declared camps (deduped by signalId when present). */
  totalSamples: number
  /** Raw input signal count. */
  totalSignals: number
  declaredCamps: string[]
  qualifiedCamps: string[]
  camps: CampCoverage[]
  bridgingPair: [string, string] | null
  policy: ResolvedBridgingPolicy
}

function normalizeCamps(camps: readonly string[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of camps ?? []) {
    if (typeof raw !== 'string') continue
    const camp = raw.trim()
    if (camp && !seen.has(camp)) {
      seen.add(camp)
      out.push(camp)
    }
  }
  return out
}

function normalizePairs(pairs: ReadonlyArray<Readonly<[string, string]>>): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const seen = new Set<string>()
  for (const pair of pairs ?? []) {
    if (!Array.isArray(pair) || pair.length !== 2) continue
    const a = typeof pair[0] === 'string' ? pair[0].trim() : ''
    const b = typeof pair[1] === 'string' ? pair[1].trim() : ''
    if (!a || !b || a === b) continue
    const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`
    if (seen.has(key)) continue
    // Pairs referencing undeclared camps cannot both qualify, but keep them for diagnostics.
    seen.add(key)
    out.push([a, b])
  }
  return out
}

export function resolveBridgingPolicy(policy: BridgingPolicy = {}): ResolvedBridgingPolicy {
  const declaredCamps = normalizeCamps(policy.declaredCamps ?? DEFAULT_BRIDGING_POLICY.declaredCamps)
  const mode: BridgingMode = policy.mode ?? DEFAULT_BRIDGING_POLICY.mode
  const isNewsCluster = mode === 'news_cluster'
  return {
    declaredCamps,
    bridgingPairs: normalizePairs(policy.bridgingPairs ?? DEFAULT_BRIDGING_POLICY.bridgingPairs),
    mode,
    minTotalSamples:
      policy.minTotalSamples ??
      (isNewsCluster ? NEWS_CLUSTER_BRIDGING_DEFAULTS.minTotalSamples : DEFAULT_BRIDGING_POLICY.minTotalSamples),
    minPerCampSamples:
      policy.minPerCampSamples ??
      (isNewsCluster ? NEWS_CLUSTER_BRIDGING_DEFAULTS.minPerCampSamples : DEFAULT_BRIDGING_POLICY.minPerCampSamples),
    minNetApprovalRatio: policy.minNetApprovalRatio ?? DEFAULT_BRIDGING_POLICY.minNetApprovalRatio,
    requireDistinctSources:
      policy.requireDistinctSources ??
      (isNewsCluster ? NEWS_CLUSTER_BRIDGING_DEFAULTS.requireDistinctSources : DEFAULT_BRIDGING_POLICY.requireDistinctSources),
    echoPenalty: policy.echoPenalty ?? DEFAULT_BRIDGING_POLICY.echoPenalty,
    crossCampBoost: policy.crossCampBoost ?? DEFAULT_BRIDGING_POLICY.crossCampBoost,
    bridgingPairBoost: policy.bridgingPairBoost ?? DEFAULT_BRIDGING_POLICY.bridgingPairBoost,
  }
}

const GENERIC_BRIDGING_SOURCE_ID_RE =
  /^(?:(?:@[\w-]+\/)?(?:feed|rss|rsshub|stream)(?:[:/](?:feed-url|catalog-diff|generic-feed|rss|rsshub|unknown))?|feed-url|catalog-diff|generic-feed|rss|rsshub|unknown|prior)$/i

/** Returns true when a sourceId is a shared generic adapter/plugin identifier rather than a specific publisher/stream. */
export function isGenericBridgingSourceId(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  if (!trimmed) return true
  return GENERIC_BRIDGING_SOURCE_ID_RE.test(trimmed)
}

function extractBridgingHost(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
      return host || null
    }
  } catch {
    // ignore invalid URLs
  }
  return null
}

function resolveDistinctSourceKey(signal: BridgingSignal, index: number): string {
  const rawSourceId = typeof signal.sourceId === 'string' ? signal.sourceId.trim() : ''
  if (rawSourceId && !isGenericBridgingSourceId(rawSourceId)) {
    return rawSourceId.toLowerCase()
  }

  const extra = signal as Record<string, unknown>
  const rawPayload =
    extra.rawPayload && typeof extra.rawPayload === 'object'
      ? (extra.rawPayload as Record<string, unknown>)
      : null
  const streamId =
    (typeof extra.streamId === 'string' && extra.streamId.trim()) ||
    (typeof rawPayload?.streamId === 'string' && rawPayload.streamId.trim()) ||
    ''
  if (streamId && !isGenericBridgingSourceId(streamId)) {
    return streamId.toLowerCase()
  }

  const rawPrimaryDomain =
    typeof extra.primaryDomain === 'string'
      ? extra.primaryDomain.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
      : ''
  const domain =
    rawPrimaryDomain ||
    extractBridgingHost(extra.canonicalUrl) ||
    extractBridgingHost(extra.url) ||
    ''
  if (domain) {
    return `domain:${domain}`
  }

  if (rawSourceId) {
    return rawSourceId.toLowerCase()
  }
  if (typeof signal.signalId === 'string' && signal.signalId.trim()) {
    return `sig:${signal.signalId.trim()}`
  }
  return `idx:${index}`
}

/** Extract the declared-camp token from a signal, accepting `camp`, `campTag`, `camp_tag`. */
export function extractSignalCamp(signal: BridgingSignal): string | null {
  const raw = signal.camp ?? signal.campTag ?? signal.camp_tag
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed || null
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(1, Math.max(0, value))
}

const POSITIVE_STANCES = new Set(['support', 'supports', 'supportive', 'agree', 'positive', 'helpful', 'endorse', 'approve', 'approved', 'true'])
const NEGATIVE_STANCES = new Set(['oppose', 'opposes', 'opposed', 'disagree', 'negative', 'not_helpful', 'unhelpful', 'reject', 'rejected', 'false'])
const NEUTRAL_STANCES = new Set(['neutral', 'mixed', 'uncertain', 'partial', 'unclear'])

/**
 * Compute a single signal's helpful/positive ratio. Unrated coverage events default to
 * 1.0 so plain coverage still counts as approval; returns `{ ratio, weight }`.
 */
function signalApproval(signal: BridgingSignal): { ratio: number; weight: number } {
  const rawExtra = signal as { [key: string]: unknown }
  const nestedRatings =
    rawExtra.ratings && typeof rawExtra.ratings === 'object'
      ? (rawExtra.ratings as { [key: string]: unknown })
      : null

  for (const value of [
    signal.approvalRatio,
    signal.netApprovalRatio,
    signal.helpfulRatio,
    rawExtra.approval,
    rawExtra.positiveRatio,
  ]) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const helpfulCount = finiteNonNegative(signal.helpful) ?? finiteNonNegative(rawExtra.helpfulCount) ?? finiteNonNegative(nestedRatings?.helpful)
      const notHelpfulCount = finiteNonNegative(signal.notHelpful) ?? finiteNonNegative(rawExtra.notHelpfulCount) ?? finiteNonNegative(nestedRatings?.notHelpful)
      const ratings =
        finiteNonNegative(signal.totalRatings) ??
        finiteNonNegative(nestedRatings?.total) ??
        (helpfulCount !== null || notHelpfulCount !== null ? (helpfulCount ?? 0) + (notHelpfulCount ?? 0) : null)
      return { ratio: clamp01(value), weight: ratings && ratings > 0 ? ratings : 1 }
    }
  }

  const helpful =
    finiteNonNegative(signal.helpful) ??
    finiteNonNegative(rawExtra.helpfulCount) ??
    finiteNonNegative(nestedRatings?.helpful)
  const notHelpful =
    finiteNonNegative(signal.notHelpful) ??
    finiteNonNegative(rawExtra.notHelpfulCount) ??
    finiteNonNegative(nestedRatings?.notHelpful)
  if (helpful !== null || notHelpful !== null) {
    const h = helpful ?? 0
    const n = notHelpful ?? 0
    if (h + n > 0) return { ratio: clamp01(h / (h + n)), weight: h + n }
  }

  const up = finiteNonNegative(signal.upvotes) ?? finiteNonNegative(signal.positive) ?? finiteNonNegative(rawExtra.positiveVotes)
  const down = finiteNonNegative(signal.downvotes) ?? finiteNonNegative(signal.negative) ?? finiteNonNegative(rawExtra.negativeVotes)
  if (up !== null || down !== null) {
    const u = up ?? 0
    const d = down ?? 0
    if (u + d > 0) return { ratio: clamp01(u / (u + d)), weight: u + d }
  }

  if (typeof signal.approved === 'boolean') return { ratio: signal.approved ? 1 : 0, weight: 1 }
  if (typeof rawExtra.approval === 'boolean') return { ratio: rawExtra.approval ? 1 : 0, weight: 1 }
  if (typeof signal.helpfulVote === 'boolean') return { ratio: signal.helpfulVote ? 1 : 0, weight: 1 }

  if (typeof signal.stance === 'string') {
    const stance = signal.stance.trim().toLowerCase()
    if (POSITIVE_STANCES.has(stance)) return { ratio: 1, weight: 1 }
    if (NEGATIVE_STANCES.has(stance)) return { ratio: 0, weight: 1 }
    if (NEUTRAL_STANCES.has(stance)) return { ratio: 0.5, weight: 1 }
  }

  // Unrated coverage event.
  return { ratio: 1, weight: 1 }
}

export function evaluateBridging(
  signals: readonly BridgingSignal[],
  policyInput: BridgingPolicy = {},
): BridgingEvaluation {
  const policy = resolveBridgingPolicy(policyInput)
  const list = Array.isArray(signals) ? signals : []
  const declaredCamps = policy.declaredCamps

  // Guardrail 1: no declared multi-camp topology — never penalize an open pool.
  if (declaredCamps.length < 2) {
    return {
      multiplier: 1.0,
      status: 'neutral_undeclared',
      isEchoChamber: false,
      reason: 'no_declared_topology',
      totalSamples: 0,
      totalSignals: list.length,
      declaredCamps: [],
      qualifiedCamps: [],
      camps: [],
      bridgingPair: null,
      policy,
    }
  }

  const declaredSet = new Set(declaredCamps)
  const buckets = new Map<
    string,
    { seenIds: Set<string>; sources: Set<string>; ratios: Array<{ ratio: number; weight: number }>; samples: number }
  >()
  for (const camp of declaredCamps) {
    buckets.set(camp, { seenIds: new Set(), sources: new Set(), ratios: [], samples: 0 })
  }

  for (let i = 0; i < list.length; i += 1) {
    const signal = list[i]
    if (!signal || typeof signal !== 'object') continue
    const camp = extractSignalCamp(signal)
    if (!camp || !declaredSet.has(camp)) continue
    const bucket = buckets.get(camp)!
    if (typeof signal.signalId === 'string' && signal.signalId) {
      if (bucket.seenIds.has(signal.signalId)) continue
      bucket.seenIds.add(signal.signalId)
    }
    const sourceKey = resolveDistinctSourceKey(signal, i)
    bucket.sources.add(sourceKey)
    bucket.samples += 1
    bucket.ratios.push(signalApproval(signal))
  }

  const camps: CampCoverage[] = declaredCamps.map((camp) => {
    const bucket = buckets.get(camp)!
    const samples = bucket.samples
    let netApprovalRatio = 0
    if (samples > 0) {
      let weighted = 0
      let totalWeight = 0
      for (const entry of bucket.ratios) {
        weighted += entry.ratio * entry.weight
        totalWeight += entry.weight
      }
      netApprovalRatio = totalWeight > 0 ? clamp01(weighted / totalWeight) : 1
    }
    const qualified = samples >= policy.minPerCampSamples && netApprovalRatio >= policy.minNetApprovalRatio
    return { camp, samples, netApprovalRatio, qualified }
  })

  const totalSamples = camps.reduce((sum, camp) => sum + camp.samples, 0)
  const qualifiedCamps = camps.filter((camp) => camp.qualified).map((camp) => camp.camp)

  // Guardrail 2: total sample floor (aligned with Community Notes minRatingsNeeded = 5).
  if (totalSamples < policy.minTotalSamples) {
    return {
      multiplier: 1.0,
      status: 'insufficient_samples',
      isEchoChamber: false,
      reason: 'insufficient_total_samples',
      totalSamples,
      totalSignals: list.length,
      declaredCamps,
      qualifiedCamps,
      camps,
      bridgingPair: null,
      policy,
    }
  }

  // Guardrail 3a: no camp clears both coverage and approval thresholds.
  if (qualifiedCamps.length === 0) {
    return {
      multiplier: 1.0,
      status: 'below_consensus_threshold',
      isEchoChamber: false,
      reason: 'below_consensus_threshold',
      totalSamples,
      totalSignals: list.length,
      declaredCamps,
      qualifiedCamps,
      camps,
      bridgingPair: null,
      policy,
    }
  }

  // Guardrail 3b: exactly one qualifying camp is an echo chamber (single-camp brigade).
  if (qualifiedCamps.length === 1) {
    return {
      multiplier: policy.echoPenalty,
      status: 'echo_chamber',
      isEchoChamber: true,
      reason: 'single_qualifying_camp',
      totalSamples,
      totalSignals: list.length,
      declaredCamps,
      qualifiedCamps,
      camps,
      bridgingPair: null,
      policy,
    }
  }

  // Guardrail 3c: two or more qualified camps — verify distinct-source anti-FP gate when enabled,
  // then check high-value bridging pairs first.
  if (policy.requireDistinctSources) {
    const distinctQualifiedSources = new Set<string>()
    for (const camp of qualifiedCamps) {
      const bucket = buckets.get(camp)
      if (!bucket) continue
      for (const src of bucket.sources) distinctQualifiedSources.add(src)
    }
    if (distinctQualifiedSources.size < 2) {
      return {
        multiplier: 1.0,
        status: 'insufficient_samples',
        isEchoChamber: false,
        reason: 'insufficient_distinct_sources',
        totalSamples,
        totalSignals: list.length,
        declaredCamps,
        qualifiedCamps,
        camps,
        bridgingPair: null,
        policy,
      }
    }
  }

  const qualifyingSet = new Set(qualifiedCamps)
  const qualifyingBridgingPair =
    policy.bridgingPairs.find(([a, b]) => qualifyingSet.has(a) && qualifyingSet.has(b)) ?? null

  if (qualifyingBridgingPair) {
    return {
      multiplier: policy.bridgingPairBoost,
      status: 'bridging_pair_consensus',
      isEchoChamber: false,
      reason: 'bridging_pair_qualified',
      totalSamples,
      totalSignals: list.length,
      declaredCamps,
      qualifiedCamps,
      camps,
      bridgingPair: qualifyingBridgingPair,
      policy,
    }
  }

  return {
    multiplier: policy.crossCampBoost,
    status: 'cross_camp_consensus',
    isEchoChamber: false,
    reason: 'multiple_qualifying_camps',
    totalSamples,
    totalSignals: list.length,
    declaredCamps,
    qualifiedCamps,
    camps,
    bridgingPair: null,
    policy,
  }
}
