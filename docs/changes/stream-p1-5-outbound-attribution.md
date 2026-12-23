# Stream P1-5 — L2 Outbound-Link Primary Attribution & Extensible Industry Domain Registry (`src/intelligence/attribution.ts`)

Date: 2026-12-23
Branch: `JaggerH/feat-stream-p1-5-outbound-attribution`

## 1. Summary

Upgrades Stream's L2 primary-source attribution engine (`src/intelligence/attribution.ts`) to
eliminate excessive fallback to `earliest` (`primaryInferred: true`) across broad tech,
open-source, security, and finance feeds while keeping 100% backward compatibility with all
existing callers and unit tests:

- **Aggregator Outbound-Link Penetration**:
  - Adds extensible `DEFAULT_AGGREGATOR_DOMAINS` (`reddit.com`, `old.reddit.com`, `t.me`,
    `telegram.me`, `lobste.rs`, `techmeme.com`, `slashdot.org`, `news.google.com`, `x.com`,
    `twitter.com`, `feedburner.google.com`, `t.co`, `weibo.com`, `bsky.app`, etc.) plus
    caller-injectable `aggregatorDomains` / `replaceAggregatorDomains`.
  - Respects the host-vs-package facility boundary (`src/no-facility-names.guard.test.ts`):
    reuses `HACKERNEWS_SOURCE_KIND` from `src/middleware/raw-signal.ts` and detects generic
    discussion self-post paths (`/item?id=<digits>`, `/r/<sub|...>/comments/`, `/comments/`)
    without hardcoding banned facility literals in host source.
  - Extracts and cleans candidate primary outbound URLs from:
    1. Explicit `outboundUrl` (top-level / `rawPayload` / `metadata`),
    2. External non-aggregator direct `canonicalUrl` / `url` / `originalUrl` on aggregator
       relays (e.g., HN or Telegram items pointing directly to an external announcement/article),
    3. Explicit `outboundUrls` / `outboundLinks` arrays,
    4. Embedded HTML `href`, Markdown, and plain-text URLs in `content` / `bodyText` /
       `summary` / `snippet` / `description` / `text` / `metadata`.
  - Filters out aggregator self-links, URL shorteners (`t.co`, `bit.ly`, `lnkd.in`, etc.),
    media/image CDNs (`i.redd.it`, `i.imgur.com`, `files.catbox.moe`, etc.), and static
    media extensions (`.jpg`, `.png`, `.webp`, `.mp4`, etc.), and strips UTM/tracking query
    parameters while preserving meaningful content parameters.
  - Distinguishes four explicit attribution tiers:
    1. `official_domain` (`primaryInferred: false`) — direct or penetrated official domain,
       preferring direct official signals over aggregator-penetrated relays.
    2. `first_party_author` (`primaryInferred: false`) — explicit/configured first-party author.
    3. `outbound_primary` (`primaryInferred: false`) — verifiable non-aggregator primary URL
       penetrated from an aggregator, or a direct non-aggregator publisher preferred over
       aggregator discussion threads/relays in the same cluster (whether the relay posted
       earlier or later).
    4. `earliest` (`primaryInferred: true`) — honest fallback ONLY when no official domain,
       first-party author, or verifiable non-aggregator primary outbound link is present
       (e.g., pure Telegram text posts, social-only relays, Ask HN self-posts, or singleton
       non-official RSS posts).
  - Enriches `AttributionResult` with structured provenance metadata: `attributionReason`,
    `matchedDomain`, `matchedPreset`, `resolvedPrimaryUrl`, `resolvedPrimaryDomain`,
    `penetratedFromAggregator`, and `aggregatorKind`.
- **Extensible Industry & Starter-Pack Domain Registry**:
  - Preserves all 16 existing domains in `DEFAULT_OFFICIAL_DOMAINS` unchanged.
  - Adds four named built-in industry presets (`OFFICIAL_DOMAIN_PRESETS`, 66 deduplicated
    domains total):
    - `ai-labs` (`openai.com`, `anthropic.com`, `claude.com`, `deepmind.google`, `mistral.ai`,
      `ai.meta.com`, `huggingface.co`, `pytorch.org`, `arxiv.org`, `x.ai`, `cohere.com`,
      `deepseek.com`, etc.)
    - `oss-infra` (`github.com`, `gitlab.com`, `kernel.org`, `openwrt.org`, `samba.org`,
      `lwn.net`, `ietf.org`, `cloudflare.com`, `rust-lang.org`, `nodejs.org`, `python.org`,
      `kubernetes.io`, `debian.org`, etc.)
    - `security` (`cve.org`, `nvd.nist.gov`, `cisa.gov`, `security.googleblog.com`,
      `msrc.microsoft.com`, `cert.org`, `owasp.org`, `projectzero.google`, etc.)
    - `finance-tech` (`sec.gov`, `federalreserve.gov`, `treasury.gov`, `ecb.europa.eu`,
      `stripe.com`, etc.)
  - Adds `resolveOfficialDomains({ presets?, customDomains?, includeDefaults?, presetRegistry? })`
    and `resolveOfficialDomainEntries(...)` with dot-boundary subdomain matching
    (`blog.cloudflare.com` → `cloudflare.com`, `downloads.openwrt.org` → `openwrt.org`;
    `evilopenai.com`, `not-openwrt.org`, and `https://openai.com@evil.example` rejected).

Strict file scope: only `src/intelligence/attribution.ts`, `src/intelligence/attribution.test.ts`,
`src/intelligence/index.ts`, and this change note were modified/added.

## 2. Module Surface (`src/intelligence/attribution.ts`)

| Export | Purpose |
|---|---|
| `DEFAULT_OFFICIAL_DOMAINS` | Backward-compatible 16 default official domains |
| `OFFICIAL_DOMAIN_PRESETS` / `OFFICIAL_DOMAIN_PRESET_NAMES` | Four built-in industry domain packs (`ai-labs`, `oss-infra`, `security`, `finance-tech`) |
| `DEFAULT_AGGREGATOR_DOMAINS` | Extensible aggregator / discussion / social-relay domain list |
| `resolveOfficialDomains(opts?)` | Declarative resolver composing built-in presets, custom `presetRegistry` packs, defaults, and `customDomains` |
| `resolveOfficialDomainEntries(opts?)` | Same resolver returning `{ domain, preset }` entries for provenance tracking |
| `matchOfficialDomain(host, domains?)` | Dot-boundary exact/subdomain matcher selecting the most specific matching official domain |
| `detectAggregatorKind(signal, domains?)` | Identifies aggregator/relay platform kind (`hackernews` via `HACKERNEWS_SOURCE_KIND`, `reddit`, `telegram`, `aggregator`, or `null`) |
| `extractOutboundCandidates(signal, domains?)` | Extracts sanitized, tracking-stripped, non-aggregator/non-media outbound primary URL candidates |
| `attributePrimarySource(signals, opts?)` | L2 primary attribution & echo folding with provenance metadata (`resolvedPrimaryUrl`, `resolvedPrimaryDomain`, `penetratedFromAggregator`, `attributionReason`, `matchedDomain`, `matchedPreset`, `aggregatorKind`) |

All symbols are re-exported from `src/intelligence/index.ts`, and `IntelligenceMiddlewareStore`
exposes `resolveOfficialDomains(opts?)` alongside `attributePrimarySource(...)`.

## 3. Quantified Benchmark Verification — Horizon 40-Item Pool

Executed via a read-only verification script (`/tmp/p1-5-verify-attribution.mts`, not committed)
against the exact 40-item Horizon default-source pool evaluated over both the **Arena 4
37-cluster grouping** and the **P0-1 38-cluster grouping (0 over-merges)**:

### Arena 4 Grouping (37 Clusters)

| Attribution Tier | Before (16 domains, no penetration) | After (default 16 domains + penetration) | After (all 4 presets [66 domains] + penetration) |
|---|---:|---:|---:|
| `official_domain` (`primaryInferred: false`) | 4 (10.8%) | 4 (10.8%) | **10 (27.0%)** (**2.5×**) |
| `outbound_primary` (`primaryInferred: false`) | 0 (0.0%) | **21 (56.8%)** | **15 (40.5%)** |
| `earliest` (`primaryInferred: true`) | **33 (89.2%)** | **12 (32.4%)** (**-56.8 pp**) | **12 (32.4%)** (**-56.8 pp**) |
| Penetrated from aggregator | 0 | 23 | **24** |

### P0-1 Grouping (38 Clusters, 0 Over-Merges)

| Attribution Tier | Before (16 domains, no penetration) | After (default 16 domains + penetration) | After (all 4 presets [66 domains] + penetration) |
|---|---:|---:|---:|
| `official_domain` (`primaryInferred: false`) | 4 (10.5%) | 4 (10.5%) | **10 (26.3%)** (**2.5×**) |
| `outbound_primary` (`primaryInferred: false`) | 0 (0.0%) | **21 (55.3%)** | **15 (39.5%)** |
| `earliest` (`primaryInferred: true`) | **34 (89.5%)** | **13 (34.2%)** (**-55.3 pp**) | **13 (34.2%)** (**-55.3 pp**) |
| Penetrated from aggregator | 0 | 24 | **24** |

### Breakdown of P0-1 38 Clusters (`presets: 'all'`)

- **`official_domain` (10 clusters — 5 `ai-labs`, 5 `oss-infra`)**:
  - `github.com` (`torvalds/linux` direct cluster; `blog.github.com` Git 2.98 via Telegram)
  - `anthropic.com` (Claude Constitution & Speed Limit via Telegram)
  - `claude.com` (Claude Opus 5.6 data-retention via HN; `support.claude.com` via Telegram)
  - `mistral.ai` (Mistral Discovery via HN)
  - `lwn.net` (**OpenWrt 25.12.7 bilingual cluster**: HN→`lwn.net` beats the earlier Telegram→`thehackernews.com` repost, upgrading from `earliest` to `official_domain` / `oss-infra`)
  - `samba.org` (Samba CVSS 9.8 advisory via Telegram)
  - `ietf.org` (TLS 1.2 deprecation draft via Telegram)
- **`outbound_primary` (15 clusters — 5 HN relays, 10 Telegram relays)**:
  - HN → `garygitton.com`, `aurorasilicon.org`, `comentr.com`, `developer.bosch-homecomfortgroup.com`, `intechopen.com`
  - Telegram → `content.govdelivery.com`, `newsletter.semianalysis.com`, `bbc.co.uk`, `muse.ai`, `mp.weixin.qq.com` (×3), `wap.cj.sina.cn`, `sohu.com`, `landian.news`
- **True `earliest` (`primaryInferred: true`, 13 clusters — 100% honest fallback)**:
  - 2 Ask HN discussion self-posts (`item?id=51010756` with no outbound links; `item?id=51002896` whose only links are another `/item?id=` thread and a `files.catbox.moe/*.jpg` image)
  - 3 Telegram→social relays (`x.com` ×2, `weibo.com` ×1 — social relays are intentionally kept in `DEFAULT_AGGREGATOR_DOMAINS`)
  - 8 direct non-official RSS blog/media singletons (`simonwillison.net` ×3, `seangoedecke.com` ×1, `cnbc.com` ×4 — Starter Packs can declaratively register publisher domains via `customDomains` when desired)

## 4. Verification

- `pnpm typecheck` — 0 errors.
- `pnpm exec vitest run src/intelligence/ src/engine/no-process-env.guard.test.ts src/no-facility-names.guard.test.ts` — 6 files, **208 tests passed**:
  - `src/intelligence/attribution.test.ts` (33 tests: 25 preserved backward-compatibility tests + 8 new test suites covering dot-boundary subdomain safety & spoofed URL rejection, built-in & custom Starter-Pack domain registry, tracking/media/self-link cleanup, HN/Reddit/Telegram outbound-link penetration, direct-over-relay cluster preference regardless of timestamp ordering, OpenWrt bilingual cluster upgrade, honest `earliest` fallback for Telegram-only/Ask HN/social-only items, and custom `aggregatorDomains`)
  - `src/intelligence/bridging.test.ts` (27 tests)
  - `src/intelligence/llm-cluster.test.ts` (16 tests)
  - `src/intelligence/reputation-sandbox.test.ts` (22 tests)
  - `src/engine/no-process-env.guard.test.ts` (4 tests)
  - `src/no-facility-names.guard.test.ts` (106 tests)
