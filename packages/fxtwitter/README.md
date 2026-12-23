# `@streamapp/fxtwitter`

Tier-0 read-only URL-reader plugin for single posts, threads, and long-form X Articles via the public [FxEmbed / FxTwitter](https://github.com/FxEmbed/FxEmbed) v2 JSON API.

## Scope

- Matches **only** single-post / status URLs (`x.com`, `twitter.com`, `fxtwitter.com`, `fixupx.com` → `/<user>/status/<id>`).
- Strictly read-only `GET` with explicit `User-Agent: StreamMiddleware/1.0 (+https://github.com/JaggerH/stream)`.
- Converts standard posts, note tweets, quote tweets, media descriptions, community notes, and full Draft.js X Article blocks (`article.content.blocks`) into clean Markdown + normalized metadata (`title`, `author`, `publishedAt`, `canonicalUrl`, `metrics`, `communityNote`, `hasArticle`).
- Supports optional private/self-hosted `FxEmbed` instances via `createFxTwitterPlugin({ baseUrl })`.
- Does **not** register profile timelines or search endpoints.
- Automatically protected by Stream's unified `UrlReaderLadder` circuit breaker (`3` failures → `open` with `10m → 1h → 6h → 24h` exponential backoff) and `7-day` auto-park.
