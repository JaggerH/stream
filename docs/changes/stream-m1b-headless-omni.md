# Stream M1-B — Headless De-Shelling & omni-use Default Browser Backend

Date: 2026-12-22
Branch: `JaggerH/feat-stream-m1b-headless-omni`

## 1. Summary

Stream is now a **headless acquisition & structured-knowledge data middleware** (HTTP + MCP
only). The human Web timeline UI (`app/`) and the retired Chrome `Stream Companion` extension
(`extension/`) were removed, extension-installer/console/reload wiring was stripped, and
`makeOmniUseLauncher` is the default browser Harvest Recipe backend. `GET /` now returns a
minimal machine-readable headless status payload instead of HTML; all headless REST and MCP
endpoints remain mounted.

## 2. Deleted directories, files & LOC removed

| Area | Files | Approx. LOC removed | Notes |
|---|---:|---:|---|
| `app/` | 721 tracked | ~137,760 | Entire Web timeline UI, panels, host-agent/android/ios sources |
| `extension/` | 116 tracked | ~27,242 | Entire Chrome extension (WXT manifests, service worker, driver) |
| `src/browser/extension-*`, `src/browser/chrome-ext-page.ts`, `src/ext-id.ts` (+ tests) | 12 | 1,977 | Extension install/reload/console/uninstall/dir/page/id modules |
| `src/replay/browser-ext.ts` (+ test), `browser-ext-drive.ts` (+ test) | 2 removed / 1 renamed | 238 | Shared expressions + harvest orchestration methods moved to `src/replay/harvest-page.ts`; ext driver test moved to `harvest-page.test.ts` |
| `scripts/publish-extension.mjs` (+ test), `ext-reload.mjs`, `ext-console.mjs`, `build-android.sh`, `gen-source-domains.mjs`, `radix-single-instance.test.ts` | 7 | 356 | App/extension-only tooling |
| `src/http/panel-mount.*`, `src/http/standalone-page.*`, `src/http/app.extension.test.ts` | 5 | — | Web UI static serving + extension onboarding routes |
| `shared/browser-relay/extension-dir.ts` (+ test) | 2 | — | Extension materialization helper (package retired) |
| `hosts/dsh/test/nav-token-overrides.test.ts` | 1 | — | Cross-check against deleted `app/src/panel/nav/nav-styles.ts` |

Net diff across the branch: **~900 files changed, +1,847 / -172,629 lines (net ~ -170,782 lines)**.
`pnpm-lock.yaml` was regenerated (`app` workspace importer removed; app-only dependencies pruned).

### Config / scripts / container updates

- `pnpm-workspace.yaml`: removed the `- app` workspace member; `allowBuilds`/`confirmModulesPurge` retained.
- `package.json`: removed `publish:extension`, `ext:reload`, `ext:console` scripts.
- `cli/package.json`: removed the retired `@streamapp/chrome-extension` dependency.
- `Dockerfile`: removed `COPY app/package.json`; image is headless backend only.
- `scripts/dev.sh`, `scripts/dev-stop.sh`, `scripts/build-server.mjs`, `scripts/build-cli.mjs`:
  removed app panel build/copy, WXT extension watcher/reload, and app/host-agent cargo packaging.

## 3. Headless API / MCP surface preserved

- `GET /` → `{ ok: true, service: "stream", mode: "headless", health: "/api/health" }` (was Web UI HTML).
- `GET /api/health` → unchanged liveness/commit/dirty fields, plus `browserBackend: "omni-use"`
  (legacy `extHealth` summary support remains optional for compatibility; no extension relay
  connection is required and the extension summary is no longer wired in serve routes).
- Retained headless REST routes include `/api/mcp` (Streamable HTTP MCP), `/api/health`,
  `/api/sources`, `/api/events`, `/api/items`, `/api/streams`, `/api/channels`, `/api/packages`,
  `/api/plugins`, `/api/tasks`, `/api/skills`, `/api/browser-capability`, `/api/ext/sync-config`,
  recipe/search/read/conversion/media/netdisk routes, and the device gateway routes.
- Retired extension onboarding routes removed: `/api/extension/onboarding`,
  `/api/extension/{materialize,install,uninstall,reload,console,decline}` (now 404).
- Web UI static serving removed: `/panel/*` is no longer mounted (`src/http/panel-mount.ts` and
  `src/http/standalone-page.ts` deleted).
- `src/cdp-binding/` was **retained** after audit: it is an active non-extension CDP adapter
  exported from `@streamapp/engine` (`startCdpBinding`), not Chrome extension code; it now reads
  the fixed compatibility id from `shared/browser-relay/extension-id.ts` (instead of deleted
  `src/ext-id.ts`). The legacy `/api/ext/*` compatibility relay endpoints remain for cdp-binding /
  device-gateway compatibility, but harvest recipes no longer depend on them.
- MCP `cdp_*` tools are preserved for compatibility; `cdp_look(target:"chrome", url)` uses the
  default omni-use launcher, and relay-disconnected errors now point to omni-use relay setup.
  Action-recipe gating (`browserConnected`) is omni-use-aware (`usingOmniUse || legacy relay online`).

## 4. omni-use default browser Harvest launcher

- `resolveOmniUseLauncherOptions()` now defaults to `omni-use` (the `extension` backend is
  retired and rejected with a clear error; unknown backends rejected).
- Relay config resolution accepts, in order:
  - explicit config/env `STREAM_OMNI_USE_RELAY_URL` / `OMNI_USE_RELAY_URL`
  - host from `STREAM_OMNI_USE_RELAY_HOST` / `OMNI_USE_RELAY_HOST` (using `~/.config/omni-use/relays.json`)
  - `~/.config/omni-use/relays.json` auto-load: named host, `default` entry, or sole configured relay
  - token from `STREAM_OMNI_USE_RELAY_TOKEN` / `OMNI_USE_RELAY_TOKEN` / `OMNI_USE_TOKEN` or relay file
  - browser `chrome` (default) or `edge` via `STREAM_OMNI_USE_BROWSER` / `OMNI_USE_BROWSER`
- Missing relay configuration produces an actionable `OmniUseUnavailableError` (`OMNI_USE_RELAY_URL` /
  `OMNI_USE_RELAY_HOST` / `~/.config/omni-use/relays.json` guidance) instead of looking for the
  retired Chrome extension.
- `src/kernel/plugins/harvest.ts` uses `makeOmniUseLauncher` for `extLauncher` and all per-binding
  transports (`relayFactory: () => null`; no extension CDP network subscription). `ensureHarvestBrowser()`
  returns immediately for omni-use and otherwise throws the actionable config error.
- `src/bootstrap.ts` (`deploymentFromEnv`) now also maps unprefixed `OMNI_USE_RELAY_URL`,
  `OMNI_USE_RELAY_TOKEN`, `OMNI_USE_RELAY_HOST`, `OMNI_USE_BROWSER` alongside `STREAM_OMNI_USE_*`.
- `src/replay/harvest-page.ts` now owns the shared in-page expressions (`buildExpression`,
  `readStateExpr`, `openTargetExpr`), `withHarvestMethods`, and `makeHarvestPageDriver`; omni-use
  and compatibility drivers share this single implementation.

## 5. Login-state Harvest Recipe audit

Scanned all browser/fetch/desktop recipes under `packages/` (executable fields) for
`extension`, `chrome-extension`, `ext-cdp`, `cdp_*`: **zero functional dependencies** on the
deleted Chrome extension. All browser recipes use standard `PageDriver` / recipe JSON primitives
(`evaluate`, `click`, `type`, `scroll`, `locate`, `goto`, `wait`) and observers (`state`, `dom`,
`network`).

| Package | Recipes audited | Primitives / observers | omni-use compatibility |
|---|---|---|---|
| `packages/vulbox` | `vulbox-projects` (browser, auth) | 1 `evaluate` step; in-page signed fetch; login/challenge checks | Compatible; end-to-end fake omni-use relay test passes |
| `packages/douyin` | `douyin-collect`, `douyin-collection`, `douyin-search` (browser, auth) | `evaluate`, `click`, `type`; `network` observer on collection/search | Evaluate/click/type work over `/v1/act`; `network` observer needs CDP Network events (omni-use relay has none; skipped, evaluate steps still yield items) |
| `packages/xhs` | `xhs-home`, `xhs-search`, `xhs-detail`, `xhs-like` (browser, auth) | `scroll`, `locate`, `evaluate`; `state` + `network` observers | `state`/DOM/evaluate paths work via `readState`/`evaluate`; `network`-only path (`xhs-search`) needs omni-use relay network capture or a state/evaluate fallback (follow-up noted) |
| `packages/xueqiu` | `xueqiu-detail` (browser, auth), `xueqiu-user` (fetch) | `dom` observer; fetch uses `ReplayPage.evaluate` in-page fetch | Compatible (`readItems` + `page.evaluate` supported) |
| `packages/goofish` | `goofish-search`, `goofish-edit`, `goofish-polish`, `goofish-publish` (browser, auth) | `evaluate` step per recipe | Compatible via `/v1/act` eval |
| `packages/wechat` | `wechat-send`, `wechat-send-file` (desktop, not browser) | Desktop driver ops (`focus`, `invoke`, `type`, `press`, `pickFile`, `window`, `branch`) | No Chrome extension dependency; uses desktop driver (omni-use desktop scope) |
| X / Twitter | no recipe under `packages/` (design doc only) | — | No existing recipe to migrate; future recipes use `omni-use` |

Recipe JSON prose (`_why_*` comments) still mentions historical `browser-ext.ts` behavior in a
few files; these are documentation strings only, not executable references.

## 6. Verification

```
$ pnpm install --frozen-lockfile
Already up to date

$ pnpm typecheck
$ tsc --noEmit
(exit 0 — 0 errors)

$ pnpm test   # scripts/qrun.sh node_modules/.bin/vitest run
 Test Files  914 passed | 14 skipped (928)
      Tests  11631 passed | 44 skipped (11675)
   Duration  326.98s
```

(The local verification host had no system `ffmpeg`/`ffprobe`; the full suite was run with the
available static ffmpeg/ffprobe binaries prepended to `PATH`. `.github/workflows/test.yml` installs
`ffmpeg` via apt for CI, matching the suite's prerequisite.)

Key test groups verified:
- `packages/vulbox/vulbox-projects.test.ts`
- `src/replay/omni-use-launcher.test.ts`
- `src/replay/recipe-package.real.test.ts`
- `src/packages/inventory.real.test.ts`
- `scripts/recipe-release-plan.test.ts`
- `src/serve.routes.test.ts`
- `src/bootstrap.deployment.test.ts`
- `src/kernel/plugins/harvest.test.ts`, `src/mcp/*`, `src/replay/*`, guard tests
