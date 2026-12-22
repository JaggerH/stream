// src/content/boilerplate-guard.ts
//
// 提取器返回成功之前的最后一道闸：拦住「抓到了 HTTP 200，但正文其实是错误桩 / 导航空壳」
// 的页面（广告拦截提示、Cloudflare / JS 校验、Access Denied、只剩菜单+页脚的壳），并清掉
// 独立的 `Advertisement` / `[relatedlinks]` 杂物行。
//
// 为什么不在 HTTP 层判：这些页面的状态码都是 200，正文长度也常常超过 MIN_ARTICLE_CHARS
// （活体实测：ctpost.com 的广告拦截提示 ~209 字，sputniknews.com 的导航/页脚壳 ~591 字）。
// 判据必须看**抽出来的文字**本身，而且不能误伤真实文章——包括没有空格分词的中文/韩文短稿。

export interface BoilerplateGuardResult {
  ok: boolean
  /** 未通过时为拒绝原因（`reason` 有值）；通过时是清理掉杂物行之后的正文。 */
  text: string
  reason?: string
}

/** 独立的杂物行：整行只有一个 `Advertisement` 或 `[relatedlinks]` 标记。只清整行，不碰正文里
 *  提到这些词的句子（技术文章解释广告网络 / 相关链接元数据时很常见）。 */
const JUNK_LINE = /^(?:advertisement|\[relatedlinks\])$/i

export function stripBoilerplateLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !JUNK_LINE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 反爬 / 广告拦截 / 需要 JS 的错误页短语。命中后还要看「像不像正文」——真实文章可能
 *  引用「Please enable JavaScript」这句话，所以长文里出现一两次短语不能直接拒绝。 */
const ANTI_BOT_PATTERNS: RegExp[] = [
  /a required part of this site (?:couldn['’]t|could not) load/i,
  /disable (?:any |your )?ad ?blockers?/i,
  /please enable javascript|enable javascript and cookies|javascript is required to (?:view|continue|use)/i,
  /checking your browser|checking if the site connection is secure/i,
  /cf-browser-verification|attention required!\s*\|?\s*cloudflare|cloudflare ray id/i,
  /just a moment\.{0,3}/i,
  /verify you are human|complete the security check|cf-challenge/i,
  /access denied|you (?:don['’]t|do not) have permission to access/i,
  /incapsula|perimeterx|px-captcha|datadome/i,
]

const LOADER_RE = /(?:^|[\/\s])(?:loader|spinner)\.(?:svg|gif|png)\b|\bloading\.\.\./i
const COPYRIGHT_RE = /©\s*\d{4}|copyright\s*(?:©|\(c\))?\s*\d{4}|all rights reserved/i
const LOGIN_RE = /\b(?:log|sign)\s*in\s+or\s+register\b|\blogin\s*\/\s*register\b|\b(?:sign|log)\s*in\b/i
const LEGAL_RE = /\bterms of (?:use|service)\b|\b(?:cookie|privacy) policy\b|\bprivacy policy\b/i

function isCjk(s: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(s)
}

function wordCount(s: string): number {
  const latin = s.match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  return latin
}

/** 一句「像正文的句子」：拉丁文至少 6 个词（或 50 字符），CJK 至少 25 字符。 */
function isProseSentence(s: string): boolean {
  const t = s.trim()
  if (!t) return false
  if (JUNK_LINE.test(t)) return false
  if (isCjk(t)) return t.replace(/\s+/g, '').length >= 25
  return wordCount(t) >= 6 || t.length >= 50
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/[.!?]+(?:\s+|$)|\u3002|\uff01|\uff1f|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean)
}

function isSubstantiveLine(line: string): boolean {
  const t = line.trim()
  if (!t || JUNK_LINE.test(t) || COPYRIGHT_RE.test(t) || LEGAL_RE.test(t)) return false
  if (t.length <= 45 && wordCount(t) <= 5 && !isCjk(t)) return false
  return t.length >= 40 || (isCjk(t) && t.length >= 25) || isProseSentence(t)
}

function proseChars(lines: string[]): number {
  return lines.filter(isSubstantiveLine).reduce((n, l) => n + l.trim().length, 0)
}

function shortLineRatio(lines: string[]): number {
  if (lines.length === 0) return 0
  const short = lines.filter((l) => {
    const t = l.trim()
    return t.length <= 45 && (isCjk(t) ? t.length <= 12 : wordCount(t) <= 5)
  }).length
  return short / lines.length
}

/** 判断一份已抽出的正文是不是错误桩 / 导航壳。 */
export function detectBoilerplate(text: string): { rejected: boolean; reason?: string } {
  const clean = stripBoilerplateLines(text)
  if (!clean) return { rejected: true, reason: 'empty article text' }

  const sentences = splitSentences(clean)
  const proseSentences = sentences.filter(isProseSentence).length
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean)
  const chars = proseChars(lines)
  const compactLength = clean.replace(/\s+/g, ' ').length

  // 1) 反爬 / 广告拦截 / JS 校验错误桩：强短语命中，且页面整体短（或几乎没有正文句子）。
  const antiBot = ANTI_BOT_PATTERNS.some((re) => re.test(clean))
  if (antiBot && (compactLength < 1200 || proseSentences <= 2)) {
    return { rejected: true, reason: 'anti-bot or adblock error stub' }
  }

  // 2) 导航 / 页脚 / loader 空壳：多个页脚信号 + 几乎没有正文句子。
  const hasLoader = LOADER_RE.test(clean)
  const hasCopyright = COPYRIGHT_RE.test(clean)
  const hasLogin = LOGIN_RE.test(clean)
  const hasLegal = LEGAL_RE.test(clean)
  const shellSignals = [hasLoader, hasCopyright, hasLogin && hasLegal, hasLegal && hasLogin].filter(Boolean).length
  const lowProse = proseSentences <= 2 && chars < 350
  const mostlyShortLines = shortLineRatio(lines) >= 0.5
  if (lowProse && mostlyShortLines && (
    (hasLoader && (hasCopyright || hasLogin || hasLegal))
    || (hasCopyright && (hasLogin || hasLegal || lines.length >= 4))
    || shellSignals >= 2
  )) {
    return { rejected: true, reason: 'navigation/footer boilerplate shell' }
  }

  // 3) 完全没有像样正文、且全是短菜单行的壳（无 © 的纯导航壳）。
  if (proseSentences === 0 && chars < 150 && lines.length >= 4 && shortLineRatio(lines) >= 0.75) {
    return { rejected: true, reason: 'navigation boilerplate shell' }
  }

  return { rejected: false }
}

/** 清理独立杂物行并做守卫判定。通过时 `text` 是清理后的正文；拒绝时 ok=false 且带 reason。 */
export function guardArticleText(text: string): BoilerplateGuardResult {
  const cleaned = stripBoilerplateLines(text)
  const verdict = detectBoilerplate(cleaned)
  if (verdict.rejected) {
    return { ok: false, text: cleaned, reason: verdict.reason ?? 'boilerplate rejected' }
  }
  return { ok: true, text: cleaned }
}
