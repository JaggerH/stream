/**
 * Bi-temporal belief decay formula, isomorphic with StreamLine / brain-wiki `intel_beliefs`.
 *
 * Activation = baseWeight * confidence * 2^(-ageDays / halfLifeDays) * boundedReuseBoost.
 * Lifecycle thresholds:
 *   - activation < 0.10 or age >= halfLifeDays * 3.5 → archived
 *   - activation < 0.25 or age >= halfLifeDays * 2.0 → stale
 *   - otherwise → active
 */

export type BeliefTier = 'ephemeral' | 'tactical' | 'structural'
export type BeliefLifecycle = 'active' | 'stale' | 'archived' | 'superseded' | 'retracted'

export const TIER_DEFAULTS = {
  ephemeral: { halfLifeDays: 3, staleMultiplier: 2.0, archiveMultiplier: 3.5 },
  tactical: { halfLifeDays: 60, staleMultiplier: 2.0, archiveMultiplier: 3.5 },
  structural: { halfLifeDays: 365, staleMultiplier: 2.0, archiveMultiplier: 3.5 },
} as const

export const ACTIVATION_STALE_THRESHOLD = 0.25
export const ACTIVATION_ARCHIVE_THRESHOLD = 0.1
export const AGE_STALE_MULTIPLIER = 2.0
export const AGE_ARCHIVE_MULTIPLIER = 3.5

export const REUSE_BOOST_PER_USE = 0.05
export const MAX_REUSE_BOOST = 0.5

export interface ActivationInput {
  baseWeight: number
  confidence: number
  reuseCount: number
  halfLifeDays: number
  ageDays: number
}

export interface LifecycleInput {
  activation: number
  ageDays: number
  halfLifeDays: number
  currentLifecycle?: BeliefLifecycle
}

function finiteOr(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * Exponential half-life decay with a bounded reuse boost so heavily reused beliefs stay
 * relevant without becoming immortal.
 */
export function computeActivation({
  baseWeight,
  confidence,
  reuseCount,
  halfLifeDays,
  ageDays,
}: ActivationInput): number {
  const weight = Math.max(0, finiteOr(baseWeight, 1))
  const conf = clamp01(finiteOr(confidence, 0.7))
  const reuse = Math.max(0, finiteOr(reuseCount, 0))
  const halfLife = finiteOr(halfLifeDays, 0)
  const age = Math.max(0, finiteOr(ageDays, 0))
  if (halfLife <= 0) return age > 0 ? 0 : weight * conf
  const decay = Math.pow(2, -age / halfLife)
  const reuseBoost = 1 + Math.min(reuse * REUSE_BOOST_PER_USE, MAX_REUSE_BOOST)
  return weight * conf * decay * reuseBoost
}

/**
 * Map activation / age onto lifecycle. `superseded` and `retracted` are terminal states and
 * are never altered by decay.
 */
export function classifyLifecycle({
  activation,
  ageDays,
  halfLifeDays,
  currentLifecycle,
}: LifecycleInput): BeliefLifecycle {
  if (currentLifecycle === 'superseded' || currentLifecycle === 'retracted') {
    return currentLifecycle
  }
  const activationValue = finiteOr(activation, 0)
  const age = Math.max(0, finiteOr(ageDays, 0))
  const halfLife = Math.max(0, finiteOr(halfLifeDays, 0))
  const archivedByAge = halfLife > 0 && age >= halfLife * AGE_ARCHIVE_MULTIPLIER
  const staleByAge = halfLife > 0 && age >= halfLife * AGE_STALE_MULTIPLIER

  if (activationValue < ACTIVATION_ARCHIVE_THRESHOLD || archivedByAge) return 'archived'
  if (activationValue < ACTIVATION_STALE_THRESHOLD || staleByAge) return 'stale'
  return 'active'
}
