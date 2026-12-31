import type { RecipeEffectClass } from '../replay/recipe.ts'

/**
 * Failure triage buckets for recipe execution failures.
 *
 * Non-drift buckets (`auth_or_challenge`, `environment_blocker`, `transient_network`)
 * MUST NEVER spawn a repair agent or auto-rerun: mutating a working recipe because
 * a session expired, a challenge appeared, or an upstream returned 503 breaks healthy recipes.
 */
export type RecipeFailureTriage =
  | 'auth_or_challenge'
  | 'environment_blocker'
  | 'transient_network'
  | 'locator_drift'
  | 'flow_or_contract_drift'

export type SideEffectDelivered = 'no' | 'maybe' | 'yes'

export interface ClassifyRecipeFailureInput {
  errorCode?: string
  message?: string
  effectClass?: RecipeEffectClass
  sideEffectDelivered?: SideEffectDelivered
  failedStep?: string
  httpStatus?: number
}

export interface RecipeFailureTriageResult {
  triage: RecipeFailureTriage
  effectClass: RecipeEffectClass
  autoRepairAllowed: boolean
  autoRerunAllowed: boolean
  sideEffectDelivered: SideEffectDelivered
  failedStep?: string
  reason: string
}

const AUTH_OR_CHALLENGE_CODES = new Set([
  'needs_login',
  'needs-login',
  'needslogin',
  'challenge_detected',
  'challenged',
  'captcha',
  'auth_required',
  'login_wall',
  'session_expired',
])

const ENVIRONMENT_BLOCKER_CODES = new Set([
  'background_unavailable',
  'window_not_focused',
  'target_offline',
  'session_conflict',
  'no_desktop',
  'no-desktop',
  'no_browser',
  'no-browser',
  'unavailable',
  'session_busy',
  'host_aborted',
  'device_incapable',
  'identity_offline',
])

const TRANSIENT_NETWORK_CODES = new Set([
  'rate_limited',
  'cooling_down',
  'wait',
  'http_429',
  'http_5xx',
  'http_500',
  'http_502',
  'http_503',
  'http_504',
  'econnreset',
  'etimedout',
  'econnrefused',
  'enotfound',
  'socket_hangup',
  'network_timeout',
  'throttled',
])

const LOCATOR_DRIFT_CODES = new Set([
  'not_found',
  'stale_ref',
  'covered',
  'locator_not_found',
  'element_not_found',
  'selector_not_found',
  'target_not_found',
])

const AUTH_OR_CHALLENGE_RE =
  /\b(?:needs[_\s-]?login|challenge[_\s-]?detected|login[_\s-]?wall|captcha|turnstile|session[_\s-]?expired|auth[_\s-]?required)\b|滑块|验证码|风控挑战|登录墙|重新登录/i

const ENVIRONMENT_BLOCKER_RE =
  /\b(?:background[_\s-]?unavailable|window[_\s-]?not[_\s-]?focused|target[_\s-]?offline|session[_\s-]?conflict|no[_\s-]?desktop|no[_\s-]?browser|relay\s+disconnected|device\s+offline|session[_\s-]?busy|host[_\s-]?aborted)\b|扩展没连|桌面.*断开|窗口未聚焦/i

const TRANSIENT_NETWORK_RE =
  /\b(?:429|500|502|503|504|5\d\d|too\s+many\s+requests|rate[_\s-]?limit(?:ed)?|econnreset|etimedout|econnrefused|enotfound|socket\s+hang\s+up|network\s+(?:error|timeout)|throttl(?:ed|ing))\b|限流|冷却/i

const LOCATOR_DRIFT_RE =
  /\b(?:not[_\s-]?found|stale[_\s-]?ref|covered|obscured|intercepted|locator[_\s-]?miss|element\s+not\s+found|selector\s+(?:matched\s+nothing|not\s+found|returned\s+0))\b|找不到.*(?:元素|目标|按钮|控件)|靶子|点空/i

function normalizeSideEffectDelivered(
  effectClass: RecipeEffectClass,
  explicit: SideEffectDelivered | undefined,
): SideEffectDelivered {
  if (effectClass === 'read_only') return 'no'
  if (explicit === 'no' || explicit === 'maybe' || explicit === 'yes') return explicit
  // Conservative default for write tracks without explicit delivery proof:
  // signals L6 consumers to engage anti-resend lock instead of blind retry.
  return 'maybe'
}

/**
 * Pure pre-repair triage gate.
 * Separates environment/auth/challenge/transient failures (block repair + block rerun)
 * from true recipe drift (allow candidate proposal; allow auto-rerun ONLY for `read_only`).
 */
export function classifyRecipeFailure(input: ClassifyRecipeFailureInput): RecipeFailureTriageResult {
  const effectClass: RecipeEffectClass = input.effectClass ?? 'read_only'
  const code = (input.errorCode ?? '').trim().toLowerCase()
  const message = (input.message ?? '').trim()
  const sideEffectDelivered = normalizeSideEffectDelivered(effectClass, input.sideEffectDelivered)
  const failedStep = input.failedStep?.trim() || undefined

  const base = (
    triage: RecipeFailureTriage,
    autoRepairAllowed: boolean,
    autoRerunAllowed: boolean,
    reason: string,
  ): RecipeFailureTriageResult => ({
    triage,
    effectClass,
    autoRepairAllowed,
    autoRerunAllowed,
    sideEffectDelivered,
    ...(failedStep ? { failedStep } : {}),
    reason,
  })

  // 1. Auth or bot challenge -> human action / cooldown required; NEVER mutate recipe.
  if (AUTH_OR_CHALLENGE_CODES.has(code) || AUTH_OR_CHALLENGE_RE.test(message)) {
    return base(
      'auth_or_challenge',
      false,
      false,
      'Authentication wall or bot challenge detected; blocking auto-repair and auto-rerun.',
    )
  }

  // 2. Environment / host / focus / session blockers -> fix environment, NEVER mutate recipe.
  if (ENVIRONMENT_BLOCKER_CODES.has(code) || ENVIRONMENT_BLOCKER_RE.test(message)) {
    return base(
      'environment_blocker',
      false,
      false,
      'Environment, focus, relay, or session blocker detected; blocking auto-repair and auto-rerun.',
    )
  }

  // 3. Transient network / HTTP 429 / 5xx -> wait/backoff, NEVER mutate recipe.
  const isTransientHttp =
    input.httpStatus === 429
    || (typeof input.httpStatus === 'number' && input.httpStatus >= 500 && input.httpStatus <= 599)
  if (isTransientHttp || TRANSIENT_NETWORK_CODES.has(code) || TRANSIENT_NETWORK_RE.test(message)) {
    return base(
      'transient_network',
      false,
      false,
      'Transient network or upstream 429/5xx failure detected; blocking auto-repair and auto-rerun.',
    )
  }

  // 4. True recipe drift: locator vs flow/contract drift.
  const isLocatorDrift = LOCATOR_DRIFT_CODES.has(code) || LOCATOR_DRIFT_RE.test(message)
  const triage: RecipeFailureTriage = isLocatorDrift ? 'locator_drift' : 'flow_or_contract_drift'
  const autoRerunAllowed = effectClass === 'read_only'
  const reason = isLocatorDrift
    ? autoRerunAllowed
      ? 'Locator drift on read-only recipe; candidate repair and auto-rerun allowed after 4-gate verification.'
      : `Locator drift on ${effectClass} recipe; candidate proposal allowed, auto-rerun strictly blocked.`
    : autoRerunAllowed
      ? 'Flow or contract drift on read-only recipe; candidate repair and auto-rerun allowed after 4-gate verification.'
      : `Flow or contract drift on ${effectClass} recipe; candidate proposal allowed, auto-rerun strictly blocked.`

  return base(triage, true, autoRerunAllowed, reason)
}
