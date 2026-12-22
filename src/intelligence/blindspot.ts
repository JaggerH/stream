/**
 * L4 blindspot radar (Stream M3-A).
 *
 * Flags events that are heavily covered by one declared camp (or one side of a configured
 * bridging pair) while an opposing declared camp has zero coverage, and emits a suggested
 * counter-perspective query for downstream agents.
 */

export interface BlindspotSignal {
  signalId?: string
  camp?: string | null
  campTag?: string | null
  camp_tag?: string | null
  [key: string]: unknown
}

export interface BlindspotEvent {
  eventId?: string
  id?: string
  title?: string
  eventTitle?: string
  /** Per-signal coverage; strings are treated as camp tokens. */
  signals?: Array<BlindspotSignal | string>
  /** Pre-aggregated camp coverage counts. */
  campCounts?: Record<string, number>
  /** Camps present without counts (each counted once). */
  camps?: string[]
  signalCount?: number
  [key: string]: unknown
}

export interface BlindspotOptions {
  declaredCamps: string[]
  bridgingPairs?: Array<[string, string]>
  minLeadingCampSamples?: number
}

export interface BlindspotAlert {
  eventId: string | null
  eventTitle: string
  leadingCamp: string
  leadingCount: number
  silentCamps: string[]
  signalCount: number
  suggestedCounterQuery: string
  campCounts: Record<string, number>
  /** Present when `leadingCamp` belongs to a configured bridging pair missing its counterpart. */
  bridgingPair: [string, string] | null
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

function signalCamp(signal: BlindspotSignal | string): string | null {
  if (typeof signal === 'string') {
    const trimmed = signal.trim()
    return trimmed || null
  }
  if (!signal || typeof signal !== 'object') return null
  const raw = signal.camp ?? signal.campTag ?? signal.camp_tag
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed || null
}

/**
 * Detect undeclared-camp blindspots across a batch of events.
 *
 * For each event, the camp with the unique highest coverage becomes the leading camp when
 * it has at least `minLeadingCampSamples` (default 2) signals. Any declared camp with zero
 * coverage is reported as silent. Events without declared multi-camp topology or without a
 * unique leading camp are skipped.
 */
export function detectBlindspots(
  events: readonly BlindspotEvent[],
  options: BlindspotOptions,
): BlindspotAlert[] {
  const declaredCamps = normalizeCamps(options?.declaredCamps)
  if (declaredCamps.length < 2) return []
  const minLeading = options.minLeadingCampSamples ?? 2
  const pairs = (options.bridgingPairs ?? [])
    .filter((pair): pair is [string, string] => Array.isArray(pair) && pair.length === 2 && pair[0] !== pair[1])
    .map(([a, b]) => [a.trim(), b.trim()] as [string, string])
    .filter(([a, b]) => a && b)
  const declaredSet = new Set(declaredCamps)

  const alerts: BlindspotAlert[] = []
  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') continue
    const counts = new Map<string, number>()
    for (const camp of declaredCamps) counts.set(camp, 0)
    let totalSeen = 0

    const campCountsInput =
      event.campCounts ?? (event as unknown as { camp_counts?: { [key: string]: number } }).camp_counts
    if (campCountsInput && typeof campCountsInput === 'object' && !Array.isArray(campCountsInput)) {
      for (const [rawCamp, rawCount] of Object.entries(campCountsInput)) {
        if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 0) continue
        const camp = rawCamp.trim()
        totalSeen += rawCount
        if (declaredSet.has(camp)) {
          counts.set(camp, (counts.get(camp) ?? 0) + rawCount)
        }
      }
    } else if (Array.isArray(event.signals)) {
      for (const signal of event.signals) {
        totalSeen += 1
        const camp = signalCamp(signal)
        if (camp && declaredSet.has(camp)) {
          counts.set(camp, (counts.get(camp) ?? 0) + 1)
        }
      }
    } else if (Array.isArray(event.camps)) {
      for (const raw of event.camps) {
        if (typeof raw !== 'string') continue
        totalSeen += 1
        const camp = raw.trim()
        if (declaredSet.has(camp)) counts.set(camp, (counts.get(camp) ?? 0) + 1)
      }
    } else if (event.camps && typeof event.camps === 'object') {
      const campMap = event.camps as unknown as { [key: string]: unknown }
      for (const [rawCamp, rawCount] of Object.entries(campMap)) {
        if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 0) continue
        const camp = rawCamp.trim()
        totalSeen += rawCount
        if (declaredSet.has(camp)) counts.set(camp, (counts.get(camp) ?? 0) + rawCount)
      }
    }

    let leadingCamp: string | null = null
    let leadingCount = 0
    let tied = false
    for (const camp of declaredCamps) {
      const count = counts.get(camp) ?? 0
      if (count > leadingCount) {
        leadingCamp = camp
        leadingCount = count
        tied = false
      } else if (count === leadingCount && count > 0) {
        tied = true
      }
    }

    if (!leadingCamp || tied || leadingCount < minLeading) continue

    const silentCamps = declaredCamps.filter((camp) => (counts.get(camp) ?? 0) === 0)
    if (silentCamps.length === 0) continue

    let bridgingPair: [string, string] | null = null
    for (const [a, b] of pairs) {
      if (a === leadingCamp && (counts.get(b) ?? 0) === 0) {
        bridgingPair = [a, b]
        break
      }
      if (b === leadingCamp && (counts.get(a) ?? 0) === 0) {
        bridgingPair = [b, a]
        break
      }
    }

    const focusCamps = bridgingPair
      ? [bridgingPair[1], ...silentCamps.filter((camp) => camp !== bridgingPair![1])]
      : silentCamps
    const rawTitle = event.title ?? event.eventTitle
    const eventTitle =
      typeof rawTitle === 'string' && rawTitle.trim()
        ? rawTitle.trim()
        : typeof (event.eventId ?? event.id) === 'string' && String(event.eventId ?? event.id).trim()
          ? String(event.eventId ?? event.id).trim()
          : 'Untitled event'
    const eventId =
      typeof event.eventId === 'string'
        ? event.eventId
        : typeof event.id === 'string'
          ? event.id
          : null
    const signalCount =
      typeof event.signalCount === 'number' && Number.isFinite(event.signalCount)
        ? event.signalCount
        : totalSeen

    const campCounts: Record<string, number> = {}
    for (const camp of declaredCamps) campCounts[camp] = counts.get(camp) ?? 0

    alerts.push({
      eventId,
      eventTitle,
      leadingCamp,
      leadingCount,
      silentCamps,
      signalCount,
      suggestedCounterQuery: `Find ${focusCamps.join(' / ')} counter-coverage for "${eventTitle}" (${leadingCamp} leads with ${leadingCount} signals)`,
      campCounts,
      bridgingPair,
    })
  }
  return alerts
}
