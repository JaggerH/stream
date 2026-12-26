import type { LlmClientConfig } from '../intelligence/index.ts'
import type { JsonSchema } from '../knowledge/schema-validator.ts'
import { isPlainObject, nonEmptyString, shortHash } from './internal.ts'

export type InstrumentType = 'equity' | 'debt' | 'compute_lock' | 'mixed' | 'unknown'

export type SupplyChainLayer =
  | 'chip_infra'
  | 'power_cooling'
  | 'cloud_compute'
  | 'foundation_model'
  | 'dev_tooling'
  | 'vertical_app'
  | 'robotics_embodied'
  | 'other'

export const INSTRUMENT_TYPES: readonly InstrumentType[] = [
  'equity',
  'debt',
  'compute_lock',
  'mixed',
  'unknown',
]

export const SUPPLY_CHAIN_LAYERS: readonly SupplyChainLayer[] = [
  'chip_infra',
  'power_cooling',
  'cloud_compute',
  'foundation_model',
  'dev_tooling',
  'vertical_app',
  'robotics_embodied',
  'other',
]

export interface PrimaryEventCard {
  cardId: string
  investor: string
  company: string
  roundAndAmount: string
  instrumentType: InstrumentType
  plainSummaryZh: string
  supplyChainLayer: SupplyChainLayer
  firstSeenAt: string
  sourceMonitorId: string
  companyUrl?: string
  evidence: string
}

export interface CatalogAdditionInput {
  investor: string
  company?: string
  sourceMonitorId: string
  firstSeenAt?: string
  companyUrl?: string
  evidence?: string
  record?: unknown
}

export interface EnrichCatalogAdditionsOptions {
  llm?: LlmClientConfig
  /** Alias for `llm` to align with `MiddlewareCycleOptions`. */
  llmConfig?: LlmClientConfig
  /** Maximum additions per LLM call (clamped to 1..10). Default `10`. */
  batchSize?: number
  /** Timeout per LLM batch request in ms. Default `20000`. */
  timeoutMs?: number
  /** Fallback ISO timestamp when `firstSeenAt` is omitted on an addition. */
  now?: string
}

export interface EnrichCatalogAdditionsResult {
  cards: PrimaryEventCard[]
  mode: 'llm' | 'deterministic' | 'mixed'
  llmCalls: number
  fallbackCount: number
  warnings: string[]
}

export const PRIMARY_EVENT_CARDS_SCHEMA_ID = 'primary_event_cards'

export const PRIMARY_EVENT_CARDS_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  required: [
    'cardId',
    'investor',
    'company',
    'roundAndAmount',
    'instrumentType',
    'plainSummaryZh',
    'supplyChainLayer',
    'firstSeenAt',
    'sourceMonitorId',
    'evidence',
  ],
  properties: {
    cardId: { type: 'string' },
    investor: { type: 'string' },
    company: { type: 'string' },
    roundAndAmount: { type: 'string' },
    instrumentType: { type: 'string' },
    plainSummaryZh: { type: 'string' },
    supplyChainLayer: { type: 'string' },
    firstSeenAt: { type: 'string' },
    sourceMonitorId: { type: 'string' },
    companyUrl: { type: 'string' },
    evidence: { type: 'string' },
  },
  additionalProperties: true,
}

const ENRICH_SYSTEM_PROMPT = `You are a primary-market technology intelligence analyst.
For each newly detected portfolio/catalog addition, produce a structured 5-field card in strict JSON.
Rules:
1. roundAndAmount: concise round and dollar amount (e.g. "Series B $120M", "Seed $8M"), or "未披露" if not stated.
2. instrumentType: one of "equity" | "debt" | "compute_lock" | "mixed" | "unknown".
3. plainSummaryZh: ONE concise plain-Chinese sentence explaining the real customer pain point or product without empty buzzwords.
4. supplyChainLayer: one of "chip_infra" | "power_cooling" | "cloud_compute" | "foundation_model" | "dev_tooling" | "vertical_app" | "robotics_embodied" | "other".
5. Never invent facts beyond the supplied evidence; use "未披露" / "unknown" when unspecified.

Return strict JSON ONLY:
{"items": [{"idx": 0, "company": "...", "roundAndAmount": "...", "instrumentType": "equity|debt|compute_lock|mixed|unknown", "plainSummaryZh": "...", "supplyChainLayer": "chip_infra|power_cooling|cloud_compute|foundation_model|dev_tooling|vertical_app|robotics_embodied|other"}]}`

const INSTRUMENT_SET = new Set<string>(INSTRUMENT_TYPES)
const LAYER_SET = new Set<string>(SUPPLY_CHAIN_LAYERS)

function clampInstrumentType(value: unknown): InstrumentType {
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase()
    if (INSTRUMENT_SET.has(norm)) return norm as InstrumentType
  }
  return 'unknown'
}

function clampSupplyChainLayer(value: unknown): SupplyChainLayer {
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase()
    if (LAYER_SET.has(norm)) return norm as SupplyChainLayer
  }
  return 'other'
}

function extractCompanyName(input: CatalogAdditionInput): string {
  const direct = nonEmptyString(input.company)
  if (direct) return direct
  if (isPlainObject(input.record)) {
    for (const key of ['company', 'companyName', 'name', 'title', 'slug', 'id'] as const) {
      const val = nonEmptyString(input.record[key])
      if (val) return val
    }
  }
  return 'Unknown Entity'
}

function extractCompanyUrl(input: CatalogAdditionInput): string | undefined {
  const direct = nonEmptyString(input.companyUrl)
  if (direct && /^https?:\/\//i.test(direct)) return direct
  if (isPlainObject(input.record)) {
    for (const key of ['companyUrl', 'canonicalUrl', 'url', 'website', 'websiteUrl', 'homepage', 'link'] as const) {
      const val = nonEmptyString(input.record[key])
      if (val && /^https?:\/\//i.test(val)) return val
    }
  }
  return undefined
}

function extractEvidenceText(input: CatalogAdditionInput, company: string): string {
  const direct = nonEmptyString(input.evidence)
  if (direct) return direct.slice(0, 1200)
  if (isPlainObject(input.record)) {
    const parts: string[] = []
    for (const [k, v] of Object.entries(input.record)) {
      if (typeof v === 'string' && v.trim()) {
        parts.push(`${k}: ${v.trim()}`)
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        parts.push(`${k}: ${v}`)
      } else if (Array.isArray(v)) {
        const vals = v.filter((x) => typeof x === 'string' || typeof x === 'number').map(String)
        if (vals.length > 0) parts.push(`${k}: ${vals.join(', ')}`)
      }
    }
    if (parts.length > 0) return parts.join(' | ').slice(0, 1200)
  }
  return `Detected new catalog entry: ${company}`
}

const LAYER_RULES: ReadonlyArray<{ layer: SupplyChainLayer; re: RegExp; zh: string }> = [
  {
    layer: 'power_cooling',
    re: /\b(?:power|grid|nuclear|smr|battery|substation|transformer|cooling|liquid\s+cool(?:ing)?|thermal|hvdc|energy\s+storage|datacenter\s+power)\b|电力|液冷|散热|核电|储能/gi,
    zh: '数据中心电力与液冷基础设施',
  },
  {
    layer: 'chip_infra',
    re: /\b(?:semiconductor|silicon|asic|fpga|npu|tpu|interconnect|wafer|photonic|foundry|hbm|packaging|eda|ai\s+chip|custom\s+chip|gpu\s+architecture)\b|芯片|半导体|算力卡|光互连/gi,
    zh: '芯片与底层硬件基础设施',
  },
  {
    layer: 'cloud_compute',
    re: /\b(?:gpu\s+cloud|neocloud|compute\s+cluster|bare\s+metal|inference\s+cloud|colocation|hyperscale|cluster\s+hosting|data\s+center)\b|算力云|智算中心|推理集群/gi,
    zh: '算力云与集群托管服务',
  },
  {
    layer: 'foundation_model',
    re: /\b(?:foundation\s+model|frontier\s+model|llm|multimodal\s+model|world\s+model|video\s+model|base\s+model|reasoning\s+model|audio\s+model)\b|基础大模型|多模态模型|世界模型/gi,
    zh: '基础大模型研发',
  },
  {
    layer: 'robotics_embodied',
    re: /\b(?:robot|robotics|humanoid|embodied|autonomous\s+vehicle|drone|actuator|dexterous|manipulator|industrial\s+automation)\b|机器人|具身智能|自动驾驶|无人机/gi,
    zh: '机器人与具身智能系统',
  },
  {
    layer: 'dev_tooling',
    re: /\b(?:developer|devtools|sdk|ide|compiler|observability|eval|evaluation|agent\s+framework|vector\s+db|database|mlops|api\s+gateway|code\s+review|testing|infra\s+sdk|workflow\s+engine)\b|开发工具|代码助手|评测|数据库|可观测/gi,
    zh: '开发者工具与工程基础设施',
  },
  {
    layer: 'vertical_app',
    re: /\b(?:healthcare|biotech|clinical|legal|finance|fintech|enterprise|sales|support|security|cybersecurity|defense|education|logistics|commerce|crm|erp|saas)\b|医疗|生物|法律|金融|安全|企业服务|行业应用/gi,
    zh: '垂直行业应用与企业工作流',
  },
]

function inferSupplyChainLayer(text: string): { layer: SupplyChainLayer; zhHint: string } {
  let best: { layer: SupplyChainLayer; zhHint: string; score: number } | null = null
  for (const rule of LAYER_RULES) {
    const matches = text.match(rule.re)
    const uniqueHits = matches ? new Set(matches.map((m) => m.toLowerCase())).size : 0
    if (uniqueHits > 0 && (!best || uniqueHits > best.score)) {
      best = { layer: rule.layer, zhHint: rule.zh, score: uniqueHits }
    }
  }
  return best ? { layer: best.layer, zhHint: best.zhHint } : { layer: 'other', zhHint: '相关技术产品与服务' }
}

function inferRoundAndAmount(text: string): string {
  const roundMatch = /\b(Pre-Seed|Seed|Series\s+[A-G]\+?|Growth|Bridge|IPO|SPAC|Convertible\s+Note)\b/i.exec(text)
  const amountMatch = /\$\s?\d+(?:\.\d+)?\s?(?:[BMKT]|million|billion)\b/i.exec(text)
  if (roundMatch && amountMatch) {
    return `${roundMatch[1]!.replace(/\s+/g, ' ')} ${amountMatch[0]!.replace(/\s+/g, '')}`
  }
  if (roundMatch) return roundMatch[1]!.replace(/\s+/g, ' ')
  if (amountMatch) return amountMatch[0]!.replace(/\s+/g, '')
  return '未披露'
}

function inferInstrumentType(text: string): InstrumentType {
  const hasDebt = /\b(?:debt|credit\s+facility|term\s+loan|venture\s+debt|bond|convertible\s+note)\b|债权|贷款/i.test(text)
  const hasCompute = /\b(?:compute\s+credit|gpu\s+credit|cloud\s+credit|compute\s+lock|capacity\s+commitment|compute\s+for\s+equity)\b|算力置换|算力锁定/i.test(text)
  const hasEquity = /\b(?:equity|series\s+[a-g]|pre-seed|seed\s+round|preferred\s+stock|priced\s+round|lead\s+investor)\b|股权|领投|融资/i.test(text)
  const hits = [hasDebt, hasCompute, hasEquity].filter(Boolean).length
  if (hits >= 2) return 'mixed'
  if (hasCompute) return 'compute_lock'
  if (hasDebt) return 'debt'
  if (hasEquity) return 'equity'
  return 'unknown'
}

function buildDeterministicCard(
  input: CatalogAdditionInput,
  fallbackNow: string,
): PrimaryEventCard {
  const company = extractCompanyName(input)
  const investor = nonEmptyString(input.investor) ?? input.sourceMonitorId
  const companyUrl = extractCompanyUrl(input)
  const evidence = extractEvidenceText(input, company)
  const firstSeenAt = nonEmptyString(input.firstSeenAt) ?? fallbackNow
  const combined = `${company} ${evidence}`
  const { layer, zhHint } = inferSupplyChainLayer(combined)
  const roundAndAmount = inferRoundAndAmount(combined)
  const instrumentType = inferInstrumentType(combined)
  const plainSummaryZh = `${investor} 新增追踪标的 ${company}，定位偏向${zhHint}，具体产品与财务细节待后续披露。`
  const cardId = `pec:${shortHash(`${input.sourceMonitorId}|${company.toLowerCase()}|${firstSeenAt.slice(0, 10)}`, 16)}`

  return {
    cardId,
    investor,
    company,
    roundAndAmount,
    instrumentType,
    plainSummaryZh,
    supplyChainLayer: layer,
    firstSeenAt,
    sourceMonitorId: input.sourceMonitorId,
    ...(companyUrl ? { companyUrl } : {}),
    evidence,
  }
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

async function callEnrichLlmBatch(
  llm: LlmClientConfig,
  batch: ReadonlyArray<{ idx: number; investor: string; company: string; companyUrl?: string; evidence: string }>,
  timeoutMs: number,
): Promise<Map<number, Record<string, unknown>>> {
  const baseUrl = nonEmptyString(llm.baseUrl)
  const model = nonEmptyString(llm.model)
  const apiKey = nonEmptyString(llm.apiKey)
  if (!baseUrl || !model || !apiKey) {
    throw new Error('Incomplete LLM configuration (baseUrl, model, and apiKey are required)')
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
        temperature: typeof llm.temperature === 'number' && Number.isFinite(llm.temperature) ? llm.temperature : 0,
        max_tokens: 1800,
        messages: [
          { role: 'system', content: ENRICH_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({ additions: batch }),
          },
        ],
      }),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    throw new Error(`LLM enrichment endpoint returned HTTP ${res.status}`)
  }

  const payload = (await res.json()) as Record<string, unknown>
  const choices = Array.isArray(payload?.choices) ? payload.choices : []
  const firstChoice = isPlainObject(choices[0]) ? choices[0] : null
  const message = firstChoice && isPlainObject(firstChoice.message) ? firstChoice.message : null
  const content = typeof message?.content === 'string' ? message.content : ''
  if (!content.trim()) {
    throw new Error('LLM enrichment response contained empty content')
  }

  const parsed = parseJsonObjectLenient(content)
  if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
    throw new Error('LLM enrichment JSON missing "items" array')
  }

  const byIdx = new Map<number, Record<string, unknown>>()
  for (const item of parsed.items) {
    if (!isPlainObject(item)) continue
    const idx = typeof item.idx === 'number' && Number.isInteger(item.idx) ? item.idx : -1
    if (idx >= 0) byIdx.set(idx, item)
  }
  return byIdx
}

/**
 * Enrich newly detected catalog additions into 5-field plain-Chinese `PrimaryEventCard` objects.
 * Uses batched LLM calls (max 10 additions per call, 20s timeout) when `llm` is supplied, and
 * falls back cleanly to deterministic rule-based extraction when `llm` is absent or fails.
 */
export async function enrichCatalogAdditions(
  additions: ReadonlyArray<CatalogAdditionInput>,
  opts: EnrichCatalogAdditionsOptions = {},
): Promise<EnrichCatalogAdditionsResult> {
  if (!Array.isArray(additions) || additions.length === 0) {
    return {
      cards: [],
      mode: 'deterministic',
      llmCalls: 0,
      fallbackCount: 0,
      warnings: [],
    }
  }

  const fallbackNow = nonEmptyString(opts.now) ?? new Date().toISOString()
  const llm = opts.llm ?? opts.llmConfig
  const hasLlm = Boolean(
    llm && nonEmptyString(llm.baseUrl) && nonEmptyString(llm.model) && nonEmptyString(llm.apiKey),
  )
  const batchSize = Math.min(10, Math.max(1, Math.floor(opts.batchSize ?? 10)))
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 20_000

  const baseCards = additions.map((input) => buildDeterministicCard(input, fallbackNow))
  if (!hasLlm || !llm) {
    return {
      cards: baseCards,
      mode: 'deterministic',
      llmCalls: 0,
      fallbackCount: baseCards.length,
      warnings: [],
    }
  }

  const finalCards: PrimaryEventCard[] = [...baseCards]
  const warnings: string[] = []
  let llmCalls = 0
  let llmSuccessCount = 0
  let fallbackCount = 0

  for (let offset = 0; offset < additions.length; offset += batchSize) {
    const slice = baseCards.slice(offset, offset + batchSize)
    const promptItems = slice.map((card, localIdx) => ({
      idx: localIdx,
      investor: card.investor,
      company: card.company,
      ...(card.companyUrl ? { companyUrl: card.companyUrl } : {}),
      evidence: card.evidence,
    }))

    llmCalls += 1
    try {
      const llmMap = await callEnrichLlmBatch(llm, promptItems, timeoutMs)
      for (let localIdx = 0; localIdx < slice.length; localIdx += 1) {
        const base = slice[localIdx]!
        const enriched = llmMap.get(localIdx)
        if (!enriched) {
          fallbackCount += 1
          continue
        }
        const company = nonEmptyString(enriched.company) ?? base.company
        const roundAndAmount = nonEmptyString(enriched.roundAndAmount) ?? base.roundAndAmount ?? '未披露'
        const instrumentType =
          enriched.instrumentType !== undefined
            ? clampInstrumentType(enriched.instrumentType)
            : base.instrumentType
        const plainSummaryZh = nonEmptyString(enriched.plainSummaryZh) ?? base.plainSummaryZh
        const supplyChainLayer =
          enriched.supplyChainLayer !== undefined
            ? clampSupplyChainLayer(enriched.supplyChainLayer)
            : base.supplyChainLayer

        finalCards[offset + localIdx] = {
          ...base,
          company,
          roundAndAmount,
          instrumentType,
          plainSummaryZh,
          supplyChainLayer,
        }
        llmSuccessCount += 1
      }
    } catch (err) {
      warnings.push(
        `enrichCatalogAdditions batch[${offset}..${offset + slice.length - 1}] fell back to deterministic mode: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      fallbackCount += slice.length
    }
  }

  const mode: 'llm' | 'deterministic' | 'mixed' =
    llmSuccessCount === 0
      ? 'deterministic'
      : fallbackCount === 0
        ? 'llm'
        : 'mixed'

  return {
    cards: finalCards,
    mode,
    llmCalls,
    fallbackCount,
    warnings,
  }
}
