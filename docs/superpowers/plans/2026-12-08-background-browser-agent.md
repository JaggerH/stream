# Browser Agent 默认全后台、零抢焦点 · 实施计划（Stage B0 → B1/B2）

> **规范**：`docs/design/background-browser-agent.md`（设计稿，行号基于 `1daf6ff`）。
> 本计划把它拆成可独立 TDD 交付的任务；**B0 只交付文档，不改产品代码**。
>
> **给执行者**：每个任务先写会红的测试，跑一遍确认红，再实现到绿；一个任务一个（或几个）
> 提交。任务之间按顺序做——B1-T2 依赖 B1-T1 的协议字段，B1-T3/T4 依赖 B1-T2 的窗口与
> 状态。设计里没写、但实现时必须拍板的决定，先停下来问，不要自己改语义。
>
> **不做**：B0 不开 PR、不合 `main`。B1/B2 各自从 `main` 拉分支，走正常评审。

## Global Constraints

- **默认零焦点变更**：默认路径下 `chrome.windows.update({focused:true})`、
  `chrome.tabs.update({active:true})`（用户窗口里的标签）、`Page.bringToFront`
  的调用次数必须是 **0**。只有显式 `foreground:true` / 用户点击接管时才允许。
- **chrome lane 只用 CDP 输入**：`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` /
  `Input.insertText`。不得引入 `enigo` / `SetForegroundWindow` / `AXRaise` 的回落。
- **回执只增不改**：`openTab` / `newTab` / `cdp_act` / `cdp_shot` / `cdp_pages` 的既有字段
  含义不变；新字段（`mode` / `windowId` / `evidence` / `processCode` / `ref` /
  `documentToken`）可以加。
- **旧客户端兼容**：`newTab { background:false }` 在无 `mode` 时仍是前台（旧语义）；
  `openTab` 无 `foreground` 时走新默认后台（带回滚开关）。
- **每个新开关都要有开/关两个测试**（§7.2 的回滚表）。
- 测试命令：
  - 后端/共享：`scripts/qrun.sh node_modules/.bin/vitest run <路径>`（整机锁，给足超时）。
  - 扩展：`pnpm --dir extension exec vitest run <路径>`。
  - 类型：`pnpm typecheck`、`pnpm --dir extension typecheck`。
  - 真 Chromium 集成套件复用 `src/cdp-binding/__fixtures__/chromium.ts`；没有 Chromium
    时整组跳过并打印原因（既有惯例）。

---

## 里程碑 B1：零抢焦点 / 零抢鼠标 + SoftDetach + 非聚焦 Agent 窗口

### Task B1-T1：协议与默认落点（先不建窗）

**目标**：把「标签开在哪」从布尔升级成显式模式，`openTab` 默认后台；旧客户端语义不变。
本任务先用「后台标签」实现 `openTab` 的默认，Agent Window 留给 T2——这样即使 T2 回滚，
T1 的默认已经不是抢焦点。

**涉及文件**

- `extension/src/lib/driver.ts`（`Inbound` 类型 18-51；`newTab` 1801-1843；
  `openTab` 1844-1878）
- `src/cdp-binding/ops.ts`（入站类型 41-55；`newTab` 173-183；`openTab` 184-200）
- `shared/browser-relay/relay.ts`（`newTab` 438-444；`openTab` 457-464）
- `src/replay/browser-ext.ts`（`launch` 51-99）
- `shared/browser-relay/ext-page.ts`（`openDrivenTab` 187-195）
- `shared/browser-relay/cdp-chrome.ts`（`kind:'open'` 104-110）
- `shared/browser-relay/tool-specs.ts`（`open` 说明书 141；`look` 58）
- `src/mcp/cdp-router.ts`（`ActArgs` 49 增加 `foreground?`，与 `ref` 同级；
  `chromeActVerb` 的入参增加 `foreground?`）
- `shared/browser-relay/cdp-chrome.ts`（`chromeActVerb` 把 `foreground` 透传给
  `chromeOpen`；`ActionSpec` **不加**这个字段）
- `src/mcp/mcp-extras.ts`（778 `chromeOpen`）

**先红（测试）**

1. `extension/src/lib/driver.open.test.ts`
   - 改掉 159-162 与 177 的断言：`openTab` 无 `foreground` 时
     `calls.updated === []`、`calls.focused === []`、`tabs.create` 的 `active` 为 `false`；
   - 新增：`openTab { foreground:true }` 时恢复 `tabs.update{active:true}` 与
     `windows.update{focused:true}`；
   - 新增：回执仍是 `{tabId,title,url,created}`，只多 `mode`/`windowId`。
2. `extension/src/lib/driver.tabs.test.ts`（新）
   - `newTab { background:true }` → `active:false`；
   - `newTab { background:false }`（无 `mode`）→ 前台（旧语义）；
   - `newTab { mode:'background-tab' }` → `active:false`；
   - `newTab { mode:'foreground' }` → 前台；
   - `mode` 优先于 `background`。
3. `src/cdp-binding/ops.test.ts`
   - `openTab` 无 `foreground`：不发 `Target.activateTarget`，`Target.createTarget`
     的 `background` 为 `true`；`foreground:true` 时相反；
   - `newTab { background:false }` 仍 `this.active = tabId`（旧语义）；
     `{ mode:'background-tab' }` 不设 active。
4. `shared/browser-relay/tool-specs.test.ts`：`cdp_act` 的 `open` 描述含
   「默认后台，`foreground:true` 才前台」；schema 接受 `foreground`。
5. `src/replay/browser-ext.test.ts`：`launch(..., {interactive:true})` 在 T1 阶段
   仍发 `background:false`（等 T2 再翻），确保这一步没有意外改变 recipe 行为。

**后绿（实现）**

- 扩展与绑定：新增 `mode` 解析函数（单一实现，两侧各一份会漂；可放
  `shared/browser-relay/tab-mode.ts` 并被两边 import，参照 `wire.ts` 的共享方式）。
  `background-tab` → `tabs.create({active:false})`；`foreground` → 旧路径；
  `agent-window` 在 T1 暂等价于 `background-tab`（T2 换成真窗口，类型先占位，
  避免 T2 再改一次协议）。
- `openTab` 增加 `foreground?: boolean`；缺席 = 后台标签（`active:false`），
  **不调** `windows.update`。**一个窗口都没有时仍走
  `createUnfocusedFullscreenWindow`**（它本来就是 `focused:false`，不抢焦点），
  只是不再补一次 `windows.update({focused:true})`。
- `openDrivenTab` 增加 `mode?` 透传；`browser-ext.ts` 先保持旧映射（T2 再切）。
- `cdp_act kind:'open'` 接受 `foreground`（`ActArgs`，不进 `ActionSpec`），透传到
  `chromeOpen`。
- 工具说明书同步；`classifyAction` 不因 `foreground` 改变高危分类。

**验证**

```sh
pnpm --dir extension exec vitest run src/lib/driver.open.test.ts src/lib/driver.tabs.test.ts
scripts/qrun.sh node_modules/.bin/vitest run src/cdp-binding/ops.test.ts shared/browser-relay/tool-specs.test.ts src/replay/browser-ext.test.ts
pnpm typecheck && pnpm --dir extension typecheck
```

**提交**：`feat(browser): openTab defaults to the background; explicit foreground only`

---

### Task B1-T2：非聚焦 Agent Window

**目标**：把 `agent-window` 模式做成默认的「需要渲染帧的交互」落点，窗口 `focused:false`、
窗内活动标签出帧；可复用、可重建、不抢焦点。

**涉及文件**

- `extension/src/lib/driver.ts`（`createUnfocusedFullscreenWindow` 1465-1500；
  `newTab` 1823-1831；`openTab` 1864-1876；`releaseProfile` 855-878；
  **标签组账本** 368-390、`addTabToGroup` 719-800、
  `hydrateGroup` / `findExistingGroup` / `reconcileOnWake` / `onTabGroupChange`；
  `list` 的 `isOurGroup` 1922）
- `extension/src/lib/driver.tabgroup.test.ts` / `driver.onegroup.test.ts`（多窗口组）
- `extension/src/lib/driver.window.test.ts`（造窗回执/回退）
- `extension/src/lib/driver.agentwindow.test.ts`（新）
- `shared/browser-relay/tab-mode.ts`（T1 新增，补 `agent-window`）
- `src/replay/recipe.ts`（`RecipeSessionSpec` 增加可选 `placement`，`888` 附近；
  缺省按 `visibility` 推导，recipe 语义不变）
- `src/replay/recipe-store.ts`（`SESSION_KEYS` 840 与 `343` 的校验要把 `placement`
  列为合法键；旧 recipe 不带它照常通过）
- `src/replay/session-manager.ts`（`303` 的 `interactive` 与
  `launch(..., { interactive })` 改为传 `placement`）
- `src/replay/browser-ext.ts`（把 `interactive` 的落点改成 `agent-window` 默认）
- `src/replay/browser-fetch.ts`（`ReplayLauncher.launch` 的 opts 增加 `placement`；
  作者向的 `browser.ts` launcher 接受但忽略）
- `src/replay/interactive-lane.ts`（`agentLaneSpec` 48-55 显式
  `placement:'agent-window'`，不再借用 `visibility`）
- `src/mcp/mcp-extras.ts:739`（`cdp_look({interactive:true})` 仍前台——显式意图）

**先红（测试）**

1. `driver.agentwindow.test.ts`（假 `chrome.windows` / `chrome.tabs`）：
   - 第一次 `newTab { mode:'agent-window' }` → `windows.create({focused:false, ...})`，
     `tabs.create({windowId, active:true})`；**没有** `windows.update{focused:true}`、
     **没有** 改用户窗口的活动标签；
   - 第二次复用同一 `windowId`，不再造窗；
   - 窗口被用户关掉（`windows.get` 抛/回空）→ 下一条命令重建；
   - 每个绑定一扇：两个 `BindingRuntime` 各自一扇，互不复用；
   - `releaseProfile` 关掉只装着我们的标签的 Agent Window（沿用 855-878 的规则）；
   - 造窗失败 → 退回 `background-tab` 并回执 `mode:'background-tab'`（不静默变成前台）。
2. `driver.window.test.ts`：现有「一个窗口都没有」的用例（87、92-97）仍绿；
   新增断言：造出来的窗 `focused:false`，且用的是它自带的初始标签。
3. `driver.tabgroup.test.ts` / `driver.onegroup.test.ts`（多窗口组账本）：
   - Agent Window 里的标签进的是**那扇窗自己的** Stream 组（`agentGroupId`），
     用户窗口的主组一个标签都不多；
   - 不再把 Agent Window 的标签挪回主组窗（今天的 `groupIntoMain` 会这么做，
     `driver.ts:368-370`）；
   - `isOurGroup` 同时认两个组；`list` 里两边的成员都在；
   - 用户从任一窗口的 Stream 组里拖出 = 撤销（`dropMember`），另一组不受影响；
   - 每扇窗至多一个 Stream 组；`reconcileOnWake` 能认出两扇窗里的同名组并按窗口归属；
   - 用户关掉 Agent Window → 它的组与成员从账本里清掉，主组不动。
4. `src/replay/browser-ext.test.ts`：
   - `launch(..., {interactive:true, placement:'agent-window'})` 发
     `mode:'agent-window'`；
   - `launch(..., {interactive:true, placement:'foreground'})` 发 `mode:'foreground'`；
   - `{interactive:false}` 仍 `mode:'background-tab'`。
5. `src/replay/session-manager.test.ts`：
   - recipe `visibility:'interactive'`（无 `placement`）仍发前台；
   - recipe `visibility:'unattended'` 仍后台标签；
   - `agentLaneSpec()` 的 `placement === 'agent-window'`，且它的 lane 发
     `mode:'agent-window'`。

**后绿（实现）**

- `AgentWindowManager`（扩展内模块，或 `driver.ts` 内聚一段）：
  `ensure(rt): Promise<number>` / `windowId(rt)` / `maybeClose(rt)`。
  `windowId` 存 `chrome.storage.session`（键按绑定），`windows.get` 校验存活。
- `agent-window` 的建标签：有窗口 → `tabs.create({windowId, active:true})`；
  无窗口 → `windows.create({focused:false, url, ...workArea})`，用自带标签。
  出身记 `'created'`（人在任务栏看得见，SW 醒来不回收），不是 `'probe'`。
- 入会话组：`addTabToGroup` 需要带 `windowId`（跨窗建组），把现有实现按
  `chrome.tabs.group({tabIds, createProperties:{windowId}})` 调整。
- 账本：`GroupState` 增加 `agentGroupId`；`isOurGroup` 认两个组；`addTabToGroup`
  按标签所在窗口选组（Agent Window → Agent 组，其它 → 主组）；`hydrateGroup` /
  `findExistingGroup` 按窗口归属同名组；`reconcileOnWake` / `onTabGroupChange` /
  `list` 同时处理两个组。**不变量从「一条绑定一个组」改成「每个窗口至多一个
  Stream 组」**，并保留「绝不把 Agent Window 的标签挪回主组窗」。
- `browser-ext.ts` 的映射：

  ```ts
  // placement 缺省：visibility 'interactive' → foreground；'unattended' → background-tab
  mode = placement === 'foreground' ? 'foreground'
    : placement === 'background-tab' ? 'background-tab'
    : 'agent-window'
  ```

- `agentLaneSpec`（`interactive-lane.ts:48-55`）显式 `placement:'agent-window'`；
  AI lane 不再默认前台。recipe 的 `visibility:'interactive'` 继续前台——那是调用方的
  显式声明，不是我们的默认。
- `cdp_look({interactive:true})`（`mcp-extras.ts:739`）保持前台——调用方显式要求看见。

**验证**

```sh
pnpm --dir extension exec vitest run src/lib/driver.window.test.ts src/lib/driver.agentwindow.test.ts
scripts/qrun.sh node_modules/.bin/vitest run src/replay/browser-ext.test.ts src/replay/session-manager.test.ts
pnpm --dir extension typecheck
```

**真机 smoke（手工，记录在交付报告）**：Chrome 正常开着时跑一次
`cdp_act({target:'chrome', kind:'open', targetUrl:'https://example.com'})`
（默认后台，不传 `foreground`）：
- 用户的活动标签/窗口焦点不变；
- Agent Window 出现（任务栏可见），窗内标签是活动标签；
- `cdp_shot` 能截到图；用另一扇窗口盖住 Agent Window 后仍能截到（beyond-viewport）；
- 调试黄条出现在 Agent Window，而不是用户主窗口。

**提交**：`feat(browser): unfocused agent window for background interactive work`

---

### Task B1-T3：`chrome.debugger` 空闲软断开（SoftDetach）

**目标**：`Detached | Attaching | Attached | SoftDetached | BlockedByUser` 状态机；
无租约空闲 60–75s 自动 detach；下一条命令透明重连；用户取消后不再对抗。

**涉及文件**

- `extension/src/lib/driver.ts`（`ensureAttached` 1381-1392；`detachTab` 960-963；
  `releaseTab` 906-917；订阅 2010-2021；`onDetach` 271-275；
  `sendCdpCommand` 1671-1697；`mitigateThrottle` 1372-1378）
- `extension/src/lib/driver.softdetach.test.ts`（新）
- `src/cdp-binding/ops.ts`（`attach` 356-372 / `detach` 383-392：同一状态机的最小版）
- `src/cdp-binding/ops.softdetach.test.ts`（新，可选：如果绑定侧也做）

**先红（测试，假时钟）**

1. 空闲 60s 前不 detach；超过 75s 一定 detach（用 `vi.useFakeTimers()`）。
2. 有在途命令：命令挂起期间推进 10 分钟，不 detach；命令回来后重新计时。
3. 有活跃订阅：`subscribe` 之后推进 10 分钟，不 detach；`unsubscribe` 后再计时。
4. 关闭中的标签（`closingTabs`）：不 detach。
5. detach 之后再发命令：`ensureAttached` 重新 attach，并重发
   `Page.setWebLifecycleState`、`Target.setAutoAttach`、订阅域名 `.enable`、
   `Emulation.setFocusEmulationEnabled`；命令成功，调用方回执不变。
6. `onDetach` 带 `reason:'canceled_by_user'` → 状态 `BlockedByUser`；下一条命令
   `ensureAttached` 抛 `debugger-canceled-by-user`，且**不再 attach**。
7. `onDetach` 带 `reason:'target_closed'` → 状态 `Detached`，不报错。
8. 开关 `debugger.soft_detach=false` → 永不自动 detach（旧行为）。
9. SW 重启（重新 import 模块）后状态表为空，下一条命令正常 attach；Chrome 回
   `already attached` 时按成功处理（沿用 1387-1389）。

**后绿（实现）**

- 每标签一份 `DebuggerState`；`leaseCount` + `lastReleaseAt` + `timer`。
- `sendCdpCommand` 进出时 `acquireLease/releaseLease`；`subscribe`/`unsubscribe`、
  `closingTabs` 进出时同步增减。
- `scheduleIdleDetach`：`60000 + Math.floor(Math.random()*15000)`；触发时再次检查
  `leaseCount === 0`，然后 detach。
- `ensureAttached` 按状态分流；`SoftDetached` 的重连要重放：
  `attach` → `mitigateThrottle` → `focusEmulation`（按 T4 的策略）→
  `Target.setAutoAttach` → 现有订阅域名 `.enable`。
- `onDetach` 监听器（271-275）扩展：区分「我们主动 detach」与用户取消；
  主动 detach 用标志位，避免把 `canceled_by_user` 误判。
- 绑定侧（`ops.ts`）做同一件事的最小版：`Target.detachFromTarget` 空闲回收 +
  重连时 `Page.setWebLifecycleState` / `Target.setAutoAttach` / 订阅域名重开。
  如果人力有限，绑定侧可以先只做「不常驻」（`detach` 后下次 `attach`），
  但必须在计划里注明，不能假装两边一致。

**验证**

```sh
pnpm --dir extension exec vitest run src/lib/driver.softdetach.test.ts src/lib/driver.release.test.ts
scripts/qrun.sh node_modules/.bin/vitest run src/cdp-binding/ops.test.ts
pnpm --dir extension typecheck
```

**真 Chromium soak（手工脚本，交付报告附数字）**：1000 条 `Runtime.evaluate`，
间隔跨过 idle 阈值；记录重连 p50/p95 与失败数。目标 p50 < 150ms、p95 < 400ms、失败 0。

**提交**：`feat(extension): soft-detach the debugger when idle`

---

### Task B1-T4：输入隔离、焦点仿真收口、人工接管入口、开关与 smoke

**目标**：把「chrome lane 绝不回落到桌面物理输入」钉成测试；焦点仿真从 launcher
收口到 attach；新增显式 `promoteTab` 给人工接管；所有回滚开关落地。

**涉及文件**

- `extension/src/lib/driver.ts`（`ensureAttached` 1381-1392；新增 `promoteTab`；
  `activateTab` 1946-1965 保持不变）
- `shared/browser-relay/ext-page.ts`（`openDrivenTab` 187-195 的焦点仿真保留，
  但不再要求所有调用方都经过它）
- `src/cdp-binding/ops.ts`（attach 时补 `Emulation.setFocusEmulationEnabled`）
- `src/mcp/cdp-router.ts`（chrome 分支的边界测试；desktop deps 不可达）
- `src/replay/session-manager.ts:499-505`（`focusFacilityTab` 改用显式 `promoteTab`）
- `src/mcp/mcp-extras.ts` / `shared/browser-relay/relay.ts`（新 op 接线）
- `extension/src/lib/config.ts`（开关默认值与持久化）

**先红（测试）**

1. `driver.focusemu.test.ts`（新）：
   - `created` / `probe` 标签 attach 时发 `Emulation.setFocusEmulationEnabled`；
   - `adopted` 标签纯读取时不发；第一次 `Input.*` 前发（幂等）；
   - 开关 `focus_emulation=false` 时都不发（旧行为），但可信输入仍能工作（只是慢）。
2. `driver.promote.test.ts`（新）：
   - `promoteTab` 对组内标签 `tabs.update{active:true}` **且** `windows.update{focused:true}`；
   - 组外/不存在 → 拒绝，不动作；
   - `activateTab` 的旧行为完全不变（只切标签、不抬窗口）。
3. `src/mcp/cdp-router.test.ts`：
   - `target:'chrome:42'` 的 `look` / `act` / `pages` 任何失败都不调用 `deps.desktop`
     的输入路径（`desktopAct` / `focusApp`）；
   - `shot` 允许回落到 `desktopShot`（只读窗口截图），但**不得**调用任何输入/抬窗动词；
   - `target:'desktop'` / `app:` 才走 desktop 的输入；
   - 注入一个「会抛错」的 chrome deps，断言错误原样上抛，没有被 desktop 输入兜底。
4. `shared/browser-relay/closure.test.ts` 同款边界：共享库不 import
   `src/replay/desktop-*` / `app/host-agent`。
5. 开关矩阵：`background.open_tab=false` 恢复前台；`background.agent_lane_placement='foreground'`
   恢复旧交互 lane；`background.agent_window='off'` 退回后台标签。

**后绿（实现）**

- `ensureAttached` 按标签出身决定何时发焦点仿真（见设计 §3.5）。
- `promoteTab(tabId)` 新 op：只给 `focusFacilityTab` 与显式接管用；
  README/工具说明里不暴露给模型（它是人的动作，不是 Agent 的）。
- `session-manager.focusFacilityTab` 改走 `promoteTab`；`transport.bringToFront`
  保留给旧路径，但注释说明新路径优先。
- 配置项与默认值落地（§7.2）；每项至少一个测试。
- **StreamLine smoke**：`x-article-draft`、`x-post`、`wechat-gameclub-publish`
  各跑一次真机；记录是否需要显式 `foreground:true`。需要的话只改那一条 recipe，
  不调全局默认。

**验证**

```sh
pnpm --dir extension exec vitest run src/lib/driver.focusemu.test.ts src/lib/driver.promote.test.ts src/lib/config.test.ts
scripts/qrun.sh node_modules/.bin/vitest run src/mcp/cdp-router.test.ts shared/browser-relay/closure.test.ts
pnpm typecheck && pnpm --dir extension typecheck
```

**B1 出口条件（全部满足才算完成）**

- 默认路径零焦点变更（单测断言 + 真机 smoke）。
- Agent Window 在 Windows/macOS/Linux 各验证一次「不抢焦点、能截图」。
- SoftDetach soak 达标。
- `StreamLine` 三条 recipe smoke 通过（或明确记录需要 `foreground:true` 的那条）。
- 关闭所有新开关能回到 B1 之前的行为（逐个验证）。

**提交**：`feat(browser): isolate input, centralize focus emulation, add explicit promotion`

---

## 里程碑 B2：`DOM.getNodeForLocation` 遮挡校验 + durable `@eN` ref

### Task B2-T1：进程侧命中校验核心

> **状态：✅ 已完成（2026-12-08，commit `093933c`）**

**目标**：新增 `shared/browser-relay/hit-test.ts`：给定落点与目标，用浏览器进程的
`DOM.getNodeForLocation` 判断是否被遮挡，产出稳定的 `processCode` 与遮挡物描述。

**涉及文件**

- `shared/browser-relay/hit-test.ts`（新）
- `shared/browser-relay/hit-test.test.ts`（新，假 CDP）
- `src/cdp-binding/actionability-relay.test.ts`（真 Chromium fixture 扩展）
- `src/cdp-binding/__fixtures__/actionability-site.ts`（补 top layer / pointer-events 用例）

**先红（测试）**

1. 假 CDP 单测：
   - 命中节点 === 目标 → `ok`；
   - 命中节点是目标的子孙（`DOM.describeNode` 子树内）→ `ok`；
   - 命中节点是遮罩 → `{ processCode:'occluded', occluder:{tag,id?,text?} }`；
   - `display:none` / `visibility:hidden` / `opacity:0` → `hidden`；
   - 点在视口外 → `outside_viewport`；
   - `disabled` / `aria-disabled` → `disabled`；
   - `pointer-events:none` 的覆盖层 → **不算遮挡**；
   - `DOM.getNodeForLocation` 报错/不支持 → 回退 `{ evidence:'page' }`，不误判。
2. 真 Chromium 集成（`actionability-relay.test.ts` 扩展）：
   - cookie 横幅/全屏遮罩 → `occluded`；
   - `<dialog>` top layer → `occluded`；
   - OOPIF 里的按钮 → 命中能跨 frame；
   - 同一页开/关进程侧校验，动作结果一致（除遮挡用例）。

**后绿（实现）**

- `hit-test.ts` 只依赖一个最小 CDP 面（`cdp(method, params, sessionId?)`），
  不 import `src/`（`closure.test.ts` 会钉）。`DOM.enable` / `CSS.enable` 在每次校验前
  按需发（幂等、便宜），这样 SoftDetach 重连后不需要额外记住「哪些域开过」。
- 目标身份：`Runtime.evaluate` 拿 objectId → `DOM.requestNode` 得前端 `nodeId` →
  `DOM.describeNode` 得 `backendNodeId`；按 (tabId, documentToken, selector) 缓存。
- 祖先/子孙判定：命中节点是目标的子孙**或近祖先**（都算「点在目标上」，例如目标
  是 `pointer-events:none` 的装饰层、真正的接收者是它的按钮祖先）；
  `DOM.describeNode({backendNodeId, depth: 8})` 子树搜索，超过深度且未命中 →
  保守判 `occluded`（并注明「目标子树过深，无法证明未遮挡」）。
- `CSS.enable` + `CSS.getComputedStyleForNode` 读可见性；`DOM.getAttributes`
  读 `disabled`/`aria-disabled`。
- 所有失败都返回结构化结果，不抛；抛错路径由调用方决定是否回退页内结论。

**验证**

```sh
scripts/qrun.sh node_modules/.bin/vitest run shared/browser-relay/hit-test.test.ts src/cdp-binding/actionability-relay.test.ts
pnpm typecheck
```

**提交**：`feat(browser): process-side hit testing for occluded targets`

---

### Task B2-T2：把进程侧校验接进动作链（回执兼容）

> **状态：✅ 已完成（2026-12-08，commit `51f8fe2`）**

**目标**：`prepareClick` / `prepareType` 在发输入前调用进程侧校验；失败码对外不变，
新增 `evidence` / `processCode`；性能与误杀达标。

**涉及文件**

- `shared/browser-relay/actionability.ts`（`ActionFailure` 54-59；
  `prepareClick` 312-358；`prepareType` 360-383）
- `shared/browser-relay/ext-page.ts`（`clickReceipt` / `typeReceipt` 的接线；
  `runActionDetailed` 的映射）
- `shared/browser-relay/run-action.ts`（`actWithConfirm` 的 `status` 映射）
- `src/replay/interactive-gate.ts`（`ActResult` 只增字段）
- `shared/browser-relay/actionability.test.ts`（单测）
- `src/cdp-binding/actionability-relay.test.ts`（真 Chromium）

**先红（测试）**

1. 单测：进程侧说遮挡、页内说没遮挡 → 回执 `ok:false`、`code:'covered'`、
   `evidence:'process'`、`processCode:'occluded'`；**零 `Input.*`**。
2. 单测：页内说遮挡、进程侧说没遮挡（页面伪造 `elementFromPoint`，或目标本身是
   `pointer-events:none` 的装饰层）→ **放行**，动作回执带 `pageOverride:true`；
   进程侧不可用时才退回页内结论（`evidence:'page'`）。
3. `actWithConfirm`：`status` 仍是 `covered`（旧值），`reason` 带 `processCode`。
4. 开关 `actionability.process_hit_test=false` → 只用页内结论（旧行为逐字一致）。
5. 真 Chromium：开/关两种模式下，非遮挡用例的动作结果与耗时；记录 p50/p95 增量。
6. 误杀套件：`pointer-events:none`、透明覆盖但可点、动画中的 transform、
   fixed 头部只遮住一部分 → 全部应通过。

**后绿（实现）**

- `prepareClick` 的落点计算后、`data-stream-target` 复核前，插入进程侧校验；
  校验失败直接返回，不滚第二遍、不发输入。
- `prepareType` 在 focus 前校验目标本身（不校验落点遮挡时以元素中心为准）。
- `ActionFailure` 增字段；`ACTION_FAILURE_CODES` 不变；`isActionFailureCode` 不变。
- 失败原因文本里带遮挡物简述（来自进程侧），保留页内版本的兜底措辞。

**验证**

```sh
scripts/qrun.sh node_modules/.bin/vitest run shared/browser-relay/actionability.test.ts src/cdp-binding/actionability-relay.test.ts
pnpm typecheck
```

**提交**：`feat(browser): reject occluded actions using the browser-process hit test`

---

### Task B2-T3：durable `@eN` ref

> **状态：✅ 已完成（2026-12-08，commit `e59feeb`）**

**目标**：inventory 同时给 `n` 与 `ref:'@eN'` + `documentToken`；`cdp_act({ref})`
接受字符串；导航/重建后明确 `ref-stale`，轻度 churn 按 fingerprint 唯一重绑。

**涉及文件**

- `shared/browser-relay/page-inventory.ts`（`inventoryExpression` 72-144；
  `refFromSelector` 34-38）
- `shared/browser-relay/ref-registry.ts`（新）
- `shared/browser-relay/ref-registry.test.ts`（新）
- `shared/browser-relay/frames.ts`（`inventoryAcrossFrames` 238-286；
  `frameOfRef` 292-303：数字路径保留）
- `src/replay/interactive-lane.ts`（`act` 里的 ref 解析 161-199）
- `src/mcp/cdp-router.ts`（`act` 的 `ref` 类型 49、288-297）
- `src/replay/interactive-gate.ts` / `shared/browser-relay/run-action.ts`
  （`ActResult.status` / `ActStatus` 增加 `ref-stale`）
- `shared/browser-relay/cdp-chrome.ts`（`expandRef` 57-60：数字路径不变）
- `shared/browser-relay/tool-specs.ts`（inventory 与 ref 描述 81、121）

**先红（测试）**

1. `page-inventory.test.ts`：inventory 每项同时有 `n` 与原 `ref` 字段；
   顶层有 `documentToken`；同一文档重复快照编号稳定。
2. `ref-registry.test.ts`：
   - `@e12` 首次解析：`Runtime.evaluate` 拿 objectId → `DOM.requestNode` 得 `nodeId`
     → `DOM.describeNode` 得 `backendNodeId` 并绑定；
   - 同文档、同节点 → 直接命中，不重复 evaluate；
   - 同文档、节点被替换但 fingerprint 唯一 → 重绑，回执 `rebound:true`；
   - fingerprint 不唯一 → `ref-stale`，**不发输入**；
   - 导航后（`documentToken` 变）→ `ref-stale`，错误文本要求重新 inventory；
   - 数字 `ref` 走旧选择器路径，行为逐字不变；
   - OOPIF 里的 `@eN` 用绑定自带的 `frameId`，不依赖全 tab 编号反查。
3. `tool-specs.test.ts`：说明书说明 `ref` 可传 `@eN`，数字仍然可用。
4. 真 Chromium：`cdp-binding/actionability-relay.test.ts` 加一组
   「snapshot → 点 `@eN` → 轻度 DOM 抖动 → 再点 → 导航 → 报 ref-stale」。

**后绿（实现）**

- `RefRegistry`（后端内存，按 binding+tabId）：`bind(token, node)` / `resolve(token)` /
  `invalidate(tabId, documentToken)`。
- `interactive-lane.act` 的解析顺序：字符串 `@eN` → registry；数字 → `expandRef`
  （旧路径）。`ref-stale` 走 `ActResult.status`，不走异常（模型面能读到原因）。
- inventory 的 `documentToken` 由 `Page.getFrameTree` / `frames` 的 loaderId 组合；
  没有 loaderId 时退化成 `frameId + url + 首次快照时间`，并在注释里写清这是弱保证。
- 工具说明与 `cdp_act` 参数 schema 同步。

**验证**

```sh
scripts/qrun.sh node_modules/.bin/vitest run shared/browser-relay/page-inventory.test.ts shared/browser-relay/ref-registry.test.ts shared/browser-relay/tool-specs.test.ts src/cdp-binding/actionability-relay.test.ts
pnpm typecheck
```

**提交**：`feat(browser): durable element refs with explicit stale detection`

---

### Task B2-T4：归属、文档、端到端回归

> **状态：✅ 已完成（2026-12-08，本分支最后一个提交）**

**目标**：Apache-2.0 归属落地；工具说明与设计文档同步；B1+B2 全量回归与
`StreamLine` smoke。

**涉及文件**

- `THIRD-PARTY-NOTICE`（新增 agent-browser 一节，见设计 §4.3）
- `shared/browser-relay/hit-test.ts` / `ref-registry.ts`（文件头来源说明）
- `shared/browser-relay/tool-specs.ts`
- `docs/design/background-browser-agent.md`（把 B2 的最终码表/开关补成现状）
- `docs/superpowers/plans/2026-12-08-background-browser-agent.md`（勾选）

**先红（测试）**

1. `shared/browser-relay/tool-specs.test.ts`：新增字段与错误码都出现在描述里。
2. 兼容回归：`cdp_look` / `cdp_act` / `cdp_shot` / `cdp_pages` 的既有测试全绿；
   新增一组「旧调用形状」测试（不带 `foreground` / 不带 `mode` / 数字 `ref`）。
3. `src/mcp/tool-catalog.test.ts`：schema 与描述一致。

**后绿（实现）**

- `THIRD-PARTY-NOTICE` 条目；源文件头注明 adapted from。
- 文档补「最终码表」「最终开关默认值」。
- 跑一遍 `StreamLine` 三条 recipe 的 smoke，记录结果。

**验证**

```sh
scripts/qrun.sh node_modules/.bin/vitest run shared/browser-relay/tool-specs.test.ts src/mcp/tool-catalog.test.ts
pnpm typecheck && pnpm --dir extension typecheck
# 相关全量（整机锁）
scripts/qrun.sh node_modules/.bin/vitest run shared/browser-relay src/mcp src/cdp-binding src/replay
pnpm --dir extension exec vitest run
```

**B2 出口条件**

- 遮挡 fixture 套件通过，误杀 < 1%。
- 动作 p50 增量 < 10ms。
- `@eN` 的 stale/rebind 行为全部有测试。
- 归属条目与文档完成。
- `StreamLine` smoke 通过。

**提交**：`docs(browser): attribute agent-browser and close out B2`

---

## 里程碑 B3（演进骨架，不排期）

### Task B3-T1：`--headless=new` 实例池（gated）

**目标**：按需拉起无头 Chromium，服务公开网页抓取/PDF/截图；空闲回收；不携带登录态。

**涉及文件（预估）**

- `src/cdp-binding/headless-pool.ts`（新）：spawn / 连接 / 空闲回收 / 上限
- `src/cdp-binding/ops.ts`（复用 `CdpRelayOps`）
- `src/mcp/cdp-router.ts`（新增 `headless` 目标档）
- `src/types.ts` / `src/config-env.ts` / `src/bootstrap.ts`
  （`browser_headless_pool`：`enabled` / `max_instances` / `idle_ms`，照
  `browser_lanes` 的接线方式）

**先红（测试）**

- 池上限、空闲回收、崩溃即弃、临时 profile 清理；
- 公开页截图/PDF 成功；未启用的宿主报明确的「能力不可用」而不是静默换浏览器；
- 任何 `@eN` / 进程侧命中在 headless 下同样成立。

**后绿（实现）**

- 只做最小闭环：`headless` 目标的 `look` / `shot` / `act`（不含登录）；
- `enabled` 默认 `false`。

**验证**：同 B2 的命令 + 一台真无头 Chromium 的 smoke。

**提交**：`feat(browser): opt-in --headless=new pool for public pages`

---

## 交付顺序与门禁

```
B0（本文档 + 设计稿）
  └─ 拍板
       └─ B1-T1 → B1-T2 → B1-T3 → B1-T4 → B1 出口条件
            └─ B2-T1 → B2-T2 → B2-T3 → B2-T4 → B2 出口条件
                 └─ B3-T1（可选，独立开关）
```

- 每个任务完成即提交、推自己的分支；**不合并到 `main` 之前必须过该里程碑的出口条件**。
- B1 的出口条件不满足时，不允许开始 B2（B2 的命中校验依赖 B1 的稳定落点）。
- 任何「为了做成功而自动切前台」的实现都视为回归，直接回退该提交。
