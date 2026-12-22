// src/content/bench-aeb-181.ts
//
// 离线复现 AEB 181 评测（scrapinghub/article-extraction-benchmark）：走生产同一份
// `extractArticleFromHtml` + `htmlToMarkdown` + `guardArticleText`，不联网。
//
// 用法：
//   pnpm exec tsx src/content/bench-aeb-181.ts <aeb-repo-dir> <out-prefix>
// 例如：
//   pnpm exec tsx src/content/bench-aeb-181.ts /tmp/away-bench/repos/aeb /tmp/stream-m1a
// 产出：
//   <out-prefix>-predictions.json    AEB articleBody（去掉图片 markdown 标注的正文投影）
//   <out-prefix>-with-images.json    保留 `![alt](url)` 图片标注（OCR 传输形态）
//   <out-prefix>-stats.json          耗时 / 空预测 / 守卫拒绝统计
// 然后用原版 evaluate.py 打分（把 predictions.json 放进 output/<name>.json，旁边放 ground-truth.json）。

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { extractArticleFromHtml } from './extract.ts'
import { htmlToMarkdown } from './article-text.ts'
import { guardArticleText } from './boilerplate-guard.ts'

async function main(): Promise<void> {
  const repoDir = process.argv[2] ?? '/tmp/away-bench/repos/aeb'
  const outPrefix = process.argv[3] ?? '/tmp/stream-m1a-aeb'
  const htmlDir = `${repoDir}/html`
  const gt = JSON.parse(readFileSync(`${repoDir}/ground-truth.json`, 'utf8')) as Record<string, { url?: string; articleBody?: string }>
  const files = readdirSync(htmlDir).filter((f) => f.endsWith('.html.gz')).sort()

  const predictions: Record<string, { articleBody: string }> = {}
  const withImages: Record<string, { articleBody: string }> = {}
  const times: number[] = []
  const guardRejects: Array<{ id: string; reason?: string }> = []
  const gtGuardRejects: Array<{ id: string; reason?: string }> = []
  let empty = 0

  for (const file of files) {
    const id = file.split('.')[0]
    const html = gunzipSync(readFileSync(`${htmlDir}/${file}`)).toString('utf8')
    const url = gt[id]?.url || 'https://example.com'
    const t0 = performance.now()
    let md = ''
    try {
      const article = extractArticleFromHtml(html, url)
      if (article?.html) md = htmlToMarkdown(article.html)
    } catch {
      md = ''
    }
    const guarded = guardArticleText(md)
    times.push(performance.now() - t0)
    if (!guarded.ok) guardRejects.push({ id, reason: guarded.reason })
    // AEB ground truth 是纯正文；markdown 里的 `![alt](url)` 是给逐图 OCR 的传输标注，
    // 不属于 articleBody，打分前去掉（与线上 proseLength / 旧基准 no-imagemarks 口径一致）。
    const body = guarded.text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n')
    if (!body) empty++
    predictions[id] = { articleBody: guarded.ok ? body : '' }
    withImages[id] = { articleBody: guarded.ok ? guarded.text : '' }

    const trueBody = gt[id]?.articleBody
    if (trueBody) {
      const gtGuard = guardArticleText(trueBody)
      if (!gtGuard.ok) gtGuardRejects.push({ id, reason: gtGuard.reason })
    }
  }

  const sorted = [...times].sort((a, b) => a - b)
  const quantile = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
  const total = times.reduce((a, b) => a + b, 0)
  const stats = {
    n: files.length,
    empty,
    guardRejects,
    gtGuardRejects,
    time_ms_mean: total / Math.max(1, times.length),
    time_ms_median: quantile(0.5),
    time_ms_p95: quantile(0.95),
    time_ms_total: total,
  }
  const version = '@mozilla/readability 0.6.0 / linkedom'
  writeFileSync(`${outPrefix}-predictions.json`, JSON.stringify({ version, output: predictions }, null, 2))
  writeFileSync(`${outPrefix}-with-images.json`, JSON.stringify({ version, output: withImages }, null, 2))
  writeFileSync(`${outPrefix}-stats.json`, JSON.stringify(stats, null, 2))
  console.log(JSON.stringify({ n: stats.n, empty, guardRejects: guardRejects.length, gtGuardRejects: gtGuardRejects.length, time_ms_median: stats.time_ms_median, time_ms_mean: stats.time_ms_mean }, null, 2))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
