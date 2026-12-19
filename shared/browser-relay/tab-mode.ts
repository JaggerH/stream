/**
 * 「这个标签开在哪」的显式模式。
 *
 * 三档，与设计稿 §3.2 一一对应：
 *  - `foreground`     — 用户当前窗口的活动标签，窗口抬到前台。**只有显式要求时**才用它。
 *  - `agent-window`   — 非聚焦 Agent 窗口里的活动标签：出帧、可输入，但不改变用户焦点（B1-T2）。
 *  - `background-tab` — 普通后台标签（`active:false`）：页内 fetch / evaluate 照常，不出帧。
 *
 * 这份解析**只有一处实现**：扩展（`chrome.debugger` 通道）与 `src/cdp-binding`（直连 CDP）
 * 都要把同一组入参映射成同一个落点。两边各写一份必然漂移——一处默认后台、一处默认前台，
 * 正是这次要消灭的那类 bug。
 */
export type TabMode = 'foreground' | 'agent-window' | 'background-tab'

export const TAB_MODES: readonly TabMode[] = ['foreground', 'agent-window', 'background-tab']

export function isTabMode(value: unknown): value is TabMode {
  return value === 'foreground' || value === 'agent-window' || value === 'background-tab'
}

/**
 * `newTab` 的落点：显式 `mode` 优先于旧的 `background` 布尔。
 *
 * 旧客户端兼容（设计稿 §3.2 的映射表）：没有 `mode` 时，
 *  - `background:true`  → `background-tab`（与今天一致）；
 *  - `background:false` / 缺席 → `foreground`（这个布尔历史上就表示「给人看」，不能悄悄换义）。
 *
 * 新后端一律显式发 `mode`，因此不会落到兼容映射里。
 */
export function resolveNewTabMode(msg: { mode?: unknown; background?: unknown }): TabMode {
  if (isTabMode(msg.mode)) return msg.mode
  return msg.background === true ? 'background-tab' : 'foreground'
}

/**
 * `openTab` / `cdp_act({kind:'open'})` 的落点。
 *
 * `foreground:true` 是唯一的显式前台入口。除此之外走 `defaultMode`（默认 `background-tab`，
 * 即当前窗口 Chrome Tab Group；用户可在扩展 Popup 开启独立 Agent 窗口切为 `agent-window`）；
 * `background.open_tab=false` 让整条命令回到旧的前台语义（回滚开关，§7.2）。
 */
export function resolveOpenTabMode(
  msg: { foreground?: unknown },
  opts: { defaultMode?: TabMode; enabled?: boolean } = {},
): TabMode {
  if (opts.enabled === false) return 'foreground'
  if (msg.foreground === true) return 'foreground'
  return opts.defaultMode ?? 'background-tab'
}

/** recipe 的 `visibility` → 落点的缺省推导（显式 `placement` 优先，见 `RecipeSessionSpec`）。 */
export function placementFromVisibility(visibility: 'unattended' | 'interactive' | undefined): TabMode {
  return visibility === 'interactive' ? 'foreground' : 'background-tab'
}
