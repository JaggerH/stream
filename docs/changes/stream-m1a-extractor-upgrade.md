# Stream M1-A — Article Extractor Upgrade

## Summary

- Replaced `Defuddle` with `@mozilla/readability` (`^0.6.0`) running on `linkedom` (pure Node, no
  Python required). Metadata extraction (title, author, published date with JSON-LD → meta →
  `<time datetime>` precedence, description, lead image, domain) is preserved.
- Added optional `STREAM_ARTICLE_EXTRACTOR=trafilatura` hook: spawns Python's `trafilatura` API
  with the already-fetched HTML on stdin, and silently falls back to Readability when Python or
  the module is absent. The default remains pure-Node Readability.
- Added `src/content/boilerplate-guard.ts`: rejects anti-bot / adblock / JS-required / Access
  Denied stubs and nav/footer/loader shells before `fetchArticleText` returns success; strips
  standalone `Advertisement` / `[relatedlinks]` lines without touching prose.
- Made the paid `article-firecrawl` fallback opt-in only (`STREAM_ENABLE_FIRECRAWL_FALLBACK=1`,
  default OFF). Local declines (including boilerplate-guard rejections) return a clean structured
  decline with an `omni-use` hint. Even with the flag ON, Firecrawl HTTP 402 / quota exhaustion
  degrades to that same clean decline instead of throwing an unhandled 402 error.

## AEB 181 Results (unmodified `evaluate.py`, 181 offline HTML pages)

AEB = `scrapinghub/article-extraction-benchmark`, commit `4a3bc979f76c0df73cb95fe272e2fc1b96f9f010`.
Metrics use the repository's own 4-word shingle F1/precision/recall and exact-token accuracy
(1000 bootstrap).

| Extractor | F1 | Precision | Recall | Accuracy | Median ms |
|---|---:|---:|---:|---:|---:|
| Before — Defuddle 0.18.1 + linkedom + htmlToMarkdown | 0.8941 | — | — | — | 378.0 |
| Before — Defuddle, image marks stripped | 0.9289 | — | — | — | — |
| **After — @mozilla/readability 0.6.0 + linkedom (default)** | **0.9517 ± 0.0045** | **0.9179 ± 0.0076** | **0.9880 ± 0.0028** | **0.1823 ± 0.0291** | **34.1** |
| After — with `![alt](url)` image marks retained (OCR transport form) | 0.9191 ± 0.0068 | 0.8627 ± 0.0107 | 0.9834 ± 0.0036 | 0.1381 ± 0.0256 | — |

Latency (Readability + linkedom + `htmlToMarkdown` + guard, per page): median **34.1 ms**,
mean **50.5 ms**, p95 **159.2 ms** (down from **378.0 ms** median for Defuddle).

Boilerplate guard false rejections: **0 / 181** on AEB extracted bodies and **0 / 181** on AEB
ground-truth bodies. Empty predictions: **0 / 181**.

The AEB `articleBody` projection strips markdown image syntax because `![alt](url)` is a
transport annotation for per-image OCR (see `src/content/images/markdown-images.ts`), not article
prose; the AEB ground truth contains plain article text only. Both variants are recorded in
`/tmp/stream-m1a-aeb-results.json`.

## Architecture notes

### Extraction (`src/content/extract.ts`)

- `extractArticleFromHtml(html, finalUrl)` is the single synchronous production path: `parseHTML`
  (linkedom) → `new Readability(document).parse()` → `sanitizeHtml`.
- Metadata:
  - `title`: Readability title → `og:title`/`twitter:title` → JSON-LD headline/name → `<title>`.
  - `author`: Readability byline → JSON-LD author (`@graph`/arrays supported) → `meta[name=author]`.
  - `published`: JSON-LD `datePublished`/`dateCreated`/`uploadDate` (article-shaped records
    preferred) → `article:published_time` / `og:published_time` / `itemprop=datePublished` →
    first `<time datetime>`. Normalized to `YYYY-MM-DD` downstream by `normalizePublishedDate`.
  - `excerpt`, `leadImage` (relative URLs resolved against `finalUrl`), `domain`, `wordCount`.
- `STREAM_ARTICLE_EXTRACTOR=trafilatura` opts into the Python hook; `STREAM_TRAFILATURA_PYTHON`
  overrides the interpreter (default `python3`). Any spawn error, non-zero exit, timeout (15 s),
  or invalid JSON falls back to Readability.
- `ArticleCache` (per-instance memory or persistent ContentCache) is unchanged.

### Boilerplate guard (`src/content/boilerplate-guard.ts`)

Applied to `htmlToMarkdown(article.html)` in `fetchArticleText` before the success return:

1. Strips standalone `Advertisement` and `[relatedlinks]` lines.
2. Rejects anti-bot / adblock / JS-required / Cloudflare / Access Denied phrases when the page
   is stub-like (short or ≤2 prose sentences); long real articles quoting those phrases pass.
3. Rejects navigation/footer/loader shells using footer signals (`loader.svg` / `© YYYY ... All
   rights reserved` / `log in or register` / Terms & Privacy & Cookie policies) combined with low
   prose-sentence density and mostly short menu lines.
4. Rejects pure short-menu shells without prose.

### Paid fallback removal (`src/content/article/article-fetch-dep.ts`)

- `src/providers/system/article-extract.ts` exposes `defaultMembers` via a getter: Firecrawl is
  appended only when `STREAM_ENABLE_FIRECRAWL_FALLBACK=1`, so fresh installs ship local-only.
- `makeArticleFetchDep` also passes `excludeMembers: ['@streamapp/firecrawl/article-firecrawl']`
  to the executor unless the env flag is `1`, so existing DB rows that still list Firecrawl do not
  call it by default either.
- `makeArticleFetchDep` returns `{ text?, published?, hint?, ladder }`:
  - clean local decline → no throw, `hint` points callers to `omni-use`;
  - Firecrawl HTTP 402 / quota exhausted → degrades to the same clean decline with `omni-use` hint;
  - other real failures (e.g. HTTP 429 rate limit) still throw `LadderError`.
- The `omni-use` hint is surfaced in MCP `read_url` errors and the extract/article conversion
  `empty_result` message.

## Verification

```sh
pnpm typecheck
pnpm exec vitest run src/content/
pnpm exec vitest run src/capability-names.guard.test.ts src/no-facility-names.guard.test.ts src/engine/no-process-env.guard.test.ts
pnpm exec vitest run src/providers/article-extract.test.ts src/conversions/converters/extract.test.ts src/mcp/tool-catalog.test.ts
```

AEB reproduction (uses the production extractor and the unmodified AEB `evaluate.py`):

```sh
pnpm exec tsx src/content/bench-aeb-181.ts /tmp/away-bench/repos/aeb /tmp/stream-m1a-aeb
mkdir -p /tmp/aeb-eval/output
cp /tmp/away-bench/repos/aeb/ground-truth.json /tmp/aeb-eval/
cp /tmp/stream-m1a-aeb-predictions.json /tmp/aeb-eval/output/stream_m1a.json
cp /tmp/stream-m1a-aeb-with-images.json /tmp/aeb-eval/output/stream_m1a_with_images.json
(cd /tmp/aeb-eval && /tmp/away-bench/venv/bin/python /tmp/away-bench/repos/aeb/evaluate.py --n-bootstrap 1000)
```

Results JSON saved at `/tmp/stream-m1a-aeb-results.json` (`chmod 644`).
