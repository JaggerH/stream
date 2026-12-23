/**
 * Bilingual (ZH + EN) historical / comparison intent detector for L3 `queryGraph`.
 *
 * When a user query asks about a previous/initial state or a before-vs-after
 * comparison, `queryGraph` automatically includes superseded beliefs and renders
 * chronological timelines so QA can inspect both historical and active states.
 * Normal current-state queries remain 100% free of superseded facts.
 */

export interface HistoryIntentResult {
  isHistorical: boolean
  matchedTriggers: string[]
}

interface TriggerRule {
  label: string
  pattern: RegExp
}

const ZH_TRIGGER_RULES: readonly TriggerRule[] = [
  { label: '之前', pattern: /之前/ },
  { label: '最初', pattern: /最初/ },
  { label: '以前', pattern: /以前/ },
  { label: '变化前', pattern: /变化前/ },
  { label: '曾经', pattern: /曾经/ },
  { label: '原本', pattern: /原本/ },
  { label: '原来', pattern: /原来/ },
  { label: '先前', pattern: /先前/ },
  { label: '上一次', pattern: /上一次/ },
  { label: '上一个', pattern: /上一个/ },
  { label: '前任', pattern: /前任/ },
  { label: '对比', pattern: /对比/ },
  { label: '相比', pattern: /相比/ },
  { label: '变多', pattern: /变多/ },
  { label: '变少', pattern: /变少/ },
  { label: '一开始', pattern: /一开始/ },
  { label: '刚开头', pattern: /刚开头/ },
  { label: '刚开始', pattern: /刚开始/ },
  { label: '最初几个月', pattern: /最初几个月/ },
  { label: '前几个月', pattern: /前几个月/ },
  { label: '从...变', pattern: /从[^。！？\n]{1,30}变/ },
]

const EN_TRIGGER_RULES: readonly TriggerRule[] = [
  { label: 'previous', pattern: /\bprevious(?:ly)?\b/i },
  { label: 'initial', pattern: /\binitial(?:ly)?\b/i },
  { label: 'original', pattern: /\boriginal(?:ly)?\b/i },
  { label: 'before', pattern: /\bbefore\b/i },
  { label: 'used to', pattern: /\bused\s+to\b/i },
  { label: 'earlier', pattern: /\bearlier\b/i },
  { label: 'former', pattern: /\bformer(?:ly)?\b/i },
  { label: 'prior', pattern: /\bprior\b/i },
  { label: 'more or less', pattern: /\bmore\s+or\s+less\b/i },
  { label: 'more...or less', pattern: /\bmore\b[^?.!\n]{0,60}\bor\s+less\b/i },
  { label: 'less...or more', pattern: /\bless\b[^?.!\n]{0,60}\bor\s+more\b/i },
  { label: 'increase or decrease', pattern: /\b(?:increase|decrease)\s+or\s+(?:decrease|increase)\b/i },
  { label: 'compared to', pattern: /\bcompared\s+to\b/i },
  { label: 'vs', pattern: /(?:^|[^\w])vs\.?(?=[^\w]|$)/i },
  { label: 'versus', pattern: /\bversus\b/i },
  { label: 'when i started', pattern: /\bwhen\s+i\s+(?:just\s+)?started\b/i },
  { label: 'first N period', pattern: /\bfirst\s+\w+\s+(?:days|weeks|months|years)\b/i },
  { label: 'changed from', pattern: /\bchanged\s+from\b/i },
  { label: 'old vs/now/new', pattern: /\bold(?:er)?\b[^?.!\n]{0,60}\b(?:vs\.?|or|now|new)\b/i },
  { label: 'history', pattern: /\bhistory\b/i },
  { label: 'over time', pattern: /\bover\s+time\b/i },
  { label: 'last role/status', pattern: /\blast\s+(?:tutor|job|status|role|version)\b/i },
]

const ALL_TRIGGER_RULES: readonly TriggerRule[] = [...ZH_TRIGGER_RULES, ...EN_TRIGGER_RULES]

/**
 * Detect whether a natural-language query asks about historical/previous state
 * or a before-vs-after comparison.
 */
export function detectHistoryIntent(query?: string): HistoryIntentResult {
  if (typeof query !== 'string') {
    return { isHistorical: false, matchedTriggers: [] }
  }
  const normalized = query.trim()
  if (!normalized) {
    return { isHistorical: false, matchedTriggers: [] }
  }

  const matchedTriggers: string[] = []
  const seen = new Set<string>()
  for (const rule of ALL_TRIGGER_RULES) {
    if (rule.pattern.test(normalized) && !seen.has(rule.label)) {
      seen.add(rule.label)
      matchedTriggers.push(rule.label)
    }
  }

  return {
    isHistorical: matchedTriggers.length > 0,
    matchedTriggers,
  }
}
