# Browser Agent：默认全后台、零抢焦点的设计与升级（Stage B0）

> **修订记录（2026-12-19，默认落点回归单窗 Tab Group + Popup 可选开关）**：
> - 扩展默认 `background.agent_window` 从 `'auto'` 改为 `'off'`（`agent_lane_placement` 默认 `'background-tab'`）；
> - 默认情况下，`openTab`（未传 `foreground:true`）与交互 lane（`newTab { mode: 'agent-window' }`）均在**当前窗口内以 `active:false` 创建 `background-tab` 并归入当前窗口的 `Stream` Tab Group**，不再新建独立 Agent 窗口（仅 Chrome 零窗口时兜底建窗）；
> - 独立非聚焦 `agent-window` 保留为扩展 Popup 的可视化开关「独立 Agent 窗口」（默认关闭），用户开启后 `openTab` 与交互 lane 立即切到独立非聚焦窗口以隔离主窗顶部调试黄条；
> - 显式 `foreground:true` / `mode:'foreground'` 行为保持不变。
>
> **状态：设计稿（B0），不改产品代码。** 行号与行为以 `origin/main` 的
> `1daf6ff`（2026-12-08）为准；B1/B2 落地时若代码已漂移，以符号名为锚重新核对。
>
> **决策记录（2026-12-08，主人拍板）**：升级 `stream`（Apache-2.0）的 Browser Agent，
> 走**路线 1（原生升级 `stream`）**。四条不可动摇的前提：
>
> 1. **默认全后台**：零抢鼠标、零抢前台窗口焦点。
> 2. **吸收 `vercel-labs/agent-browser` 0.45.0（Apache-2.0）的准确度内核**：
>    浏览器进程侧真实命中/遮挡校验（`DOM.getNodeForLocation`）与更稳的 durable `@eN` ref。
> 3. **100% 向后兼容 `StreamLine` 现有调用方**（`cdp_look` / `cdp_act` / `cdp_shot` /
>    `cdp_pages`、`x-article-draft`、`x-post`、`wechat-gameclub-publish` 等 Action Recipes）。
> 4. B0 只留档设计与计划；拍板后进入 **B1（封死 6 处抢焦点/抢鼠标路径）**。
>
> 对应实施计划：`docs/superpowers/plans/2026-12-08-background-browser-agent.md`
> （`stream` 的固定计划目录是 `docs/superpowers/plans/`，本设计从 `docs/` 链过去）。

---

## 0. 一句话

**浏览器这一档（chrome lane）从今天「要干活就得把标签和窗口拿到用户眼前」改成
「默认在用户看不见的地方干活，只有用户明确要求时才出现在眼前」**；用户看得见的部分
（标签组、任务栏窗口）保留为可撤销的边界，而不是焦点入口。

---

## 1. 范围与术语

### 1.1 三条执行面

| 面 | 入口 | 驱动方式 | 本文是否改 |
|---|---|---|---|
| **chrome lane** | `target:'chrome[:<tabId>]'`，扩展中继或 `src/cdp-binding` | `chrome.debugger` / 直连 CDP；`Input.*` 与 `Runtime.evaluate` | **是（B1/B2 主战场）** |
| **facility lane** | `target:'facility:<name>'`，采集会话 | 同一条 ext-cdp 中继上的持久 lane | 是（继承 chrome lane 的建标签策略） |
| **desktop lane** | `target:'desktop' / 'app:<process>' / 'window:<id>'` | host-agent 的 UIA / AX + `enigo` 物理输入 | **只划边界，不改行为** |

三条面在 `src/mcp/cdp-router.ts` 汇合（`look` / `shot` / `act` / `pages` 各一个 switch）。
chrome 与 facility 共用 `shared/browser-relay/ext-page.ts` 的 `makeExtPageDriver`；
desktop 的坐标路在 `src/mcp/desktop-surface.ts` 与 `app/host-agent/src/{windows,macos}.rs`。

### 1.2 术语

- **Agent Window（非聚焦 Agent 窗口）**：由扩展创建、`focused:false`、承载 Agent 标签的
  独立普通窗口。窗口里的**活动标签**照常出帧，但窗口不抢 OS 焦点（物理依据见 §3.3）。
- **background-tab**：普通后台标签（`active:false`）。不渲染帧，但页内 `fetch` /
  `Runtime.evaluate` / SSR state 读取照常工作。
- **SoftDetach**：空闲时主动 `chrome.debugger.detach`，下一条命令透明重连，以消除常驻黄色
  调试横幅。
- **Lease（租约）**：让某张标签必须保持 attach 的活跃理由——在途 CDP 命令、活跃订阅、
  关闭中的 `beforeunload` 监视。没有租约且空闲超时 → SoftDetach。
- **durable ref（`@eN`）**：跨轻度 DOM 抖动仍能定位、导航后明确报失效的元素编号；
  与今天的会话级数字编号（`data-stream-el`）并存。

---

## 2. 现状盘点

### 2.1 数据流（chrome lane）

```
MCP 工具 cdp_look / cdp_act / cdp_shot / cdp_pages
  → src/mcp/cdp-router.ts            选面、选动词
  → shared/browser-relay/cdp-chrome.ts  chrome 档语义（open / ref 展开）
  → src/replay/interactive-lane.ts     持久 lane、动作闸门
  → shared/browser-relay/ext-page.ts   makeExtPageDriver（定位 + CDP Input）
  → 中继（WS）
      ├─ extension/src/lib/driver.ts   chrome.debugger.sendCommand（扩展）
      └─ src/cdp-binding/ops.ts        直连 Chromium 的 CDP（无扩展）
```

**定位逻辑只有一份**（`ext-page.ts`），扩展与 CDP 绑定都只是把 `{method,params}` 送进浏览器。
因此「点哪里、能不能点」的改造应落在共享层；「标签开在哪、窗口抢不抢焦点」的改造落在
扩展与 `cdp-binding` 两个 transport，以及决定 `background` 的后端 launcher。

### 2.2 已经合规、不要回退的部分

- **采集 lane 的 unattended 档已经走后台标签**：`src/replay/browser-ext.ts:68-71`
  把 `interactive !== true` 映射成 `background:true`；`newTab` 在后台档用
  `active:false`（`extension/src/lib/driver.ts:1831`）。
- **desktop 档的语义动作已经尽量不抢前台**：`src/mcp/desktop-surface.ts:99-108` 的注释与
  `125-132` 的实现——命中 a11y 句柄走原生 `invoke`，不 `focusApp`；只有坐标点击与
  `type`/`scroll` 才 `requireForeground`（`139-145`）。
- **`cdp_act({kind:'open'})` 在 desktop 档不抢屏**：`desktopOpen`
  （`src/mcp/desktop-surface.ts:62-97`）只保证进程活着，不动 Z 序/焦点。
- **焦点仿真已经是既有行为**：`openDrivenTab` 在每张自建标签上开
  `Emulation.setFocusEmulationEnabled`（`shared/browser-relay/ext-page.ts:187-195`）；
  B1 不是新引入这个「谎」，而是把它从「只有 launcher 开」收口到「所有会被驱动的标签」。

### 2.3 六类抢焦点 / 抢鼠标路径（逐项定性）

#### P1. `openTab` / `cdp_act({kind:'open'})` 无条件 `active:true` + `focused:true`

**触发点**

- 命中已有标签：`extension/src/lib/driver.ts:1860`
  `chrome.tabs.update(hit.id, { active: true })`，紧接 `1861`
  `chrome.windows.update(hit.windowId, { focused: true })`。
- 新建标签：`driver.ts:1869` `chrome.tabs.create({ url, active: true })`；
  `1875-1876` 建完再把窗口 `focused: true`。
- CDP 绑定同构：`src/cdp-binding/ops.ts:191`（命中后 `Target.activateTarget`）、
  `195`（`Target.createTarget` 显式 `background:false`）、`197`（再次激活）。
- 上层入口：`shared/browser-relay/cdp-chrome.ts:104-110` 的 `kind:'open'` →
  `chromeOpen`；`src/mcp/mcp-extras.ts:778` → `boot.extRelay.openTab(url)`。
- 工具说明书也这样承诺：`shared/browser-relay/tool-specs.ts:141`
  「…is activated and its window focused…」。

**现状行为**：任何一次 `cdp_act open`（包括 Agent 为了拿一个可寻址 tabId 而开的页面）
都会把用户当前标签换掉、把 Chrome 窗口抬到最前。在 `javis` 的 VNC 场景里，这是**直接
把用户的屏幕抢走**。

**定性**：违反铁律。默认必须后台；只有显式 `foreground:true`（人工登录/接管/用户明确
要求）才允许恢复今天的语义。

#### P2. `newTab` 在 `interactive` lane 下强制前台

**触发点**

- `src/replay/browser-ext.ts:68-71`：`background: opts?.interactive !== true`。
- `driver.ts:1831`：`active: msg.background !== true`；`1839` 给出身 `created`。
- `src/cdp-binding/ops.ts:173-179`：`background !== true` 时 `this.active = tabId`。
- `interactive` 从哪来：`src/replay/session-manager.ts:303`
  `const interactive = spec.visibility === 'interactive'`；
  而 `src/replay/interactive-lane.ts:53` 把 AI 交互 lane 固定成 `visibility:'interactive'`。
- `cdp_look({interactive:true})` 也走同一条：`src/mcp/mcp-extras.ts:739`
  `launch(url, 'load', { interactive })`。

**现状行为**：AI 的「多步操作 / 接管页面」这条 lane 每一轮都在用户当前窗口开一张
活动标签——这正是「Agent 一干活就抢屏幕」的主路径。

**定性**：违反铁律。`interactive` 的**语义**（留着不关、给模型继续寻址）要保留，
但它不等于「必须在用户眼前」；默认应落到 Agent Window。

#### P3. `activateTab` 与「截图前必须切为当前活动标签」

**触发点**

- 还焦点的补救：`driver.ts:1946-1965` 的 `activateTab`，配套
  `shared/browser-relay/relay.ts:521-529`。它只在「当前活动标签仍是我们组内成员」时
  才切回（`driver.ts:1958-1959`），是**抢完之后还回去**，不是不抢。
- 同一个动作的另一条入口：`src/replay/transport.ts:110-118` 用
  `Page.bringToFront`；唯一调用方是 `src/replay/session-manager.ts:499-505`
  的 `focusFacilityTab`（用户点「带我去看登录页」）。这个用例是正当的。
- **真正的问题在截图**：`src/mcp/cdp-router.ts:125-134` 的窗口截图回落
  **拒绝非当前活动标签**（`tab.active === false`），并在错误里教调用方
  「先让它成为当前标签（例如 `cdp_act kind:'open'` 同一个 URL 会切过去）」——
  系统自己把「截后台标签」的答案写成了「把它切到前台」。
- 而页面截图在后台标签上会失败：`shared/browser-relay/ext-page.ts:517-535`
  直接 `Page.captureScreenshot`，扩展侧 `driver.ts:1567-1588`
  1.5s 没帧就报「这个标签没有产出帧」。
- 注释已经把物理边界写清楚：`shared/browser-relay/ext-page.ts:143-186` 的对照表，
  以及 `driver.ts:1622-1636`（遮挡/最小化/锁屏不产帧，`captureBeyondViewport` 是另一条
  捕获路径）。

**现状行为**：无头（后台）截图 → 1.5s 失败 → 路由回落原生窗口 → 又因为标签不是当前活动
标签而拒绝 → 调用方被引导去「激活标签」。**截图需求反向绑架了焦点策略。**

**定性**：`activateTab` 本身是合规的补救（保留）；`focusFacilityTab` 是用户显式请求
（保留）。要拆的是「截图 ⇒ 必须前台」这条耦合：Agent Window 出帧，遮挡时
`captureBeyondViewport` 兜底。

#### P4. `chrome.debugger.attach` 常驻，调试黄条不消

**触发点**

- 每条 CDP 命令前都 `ensureAttached`（`driver.ts:1381-1392`，调用点在
  `driver.ts:2044`）；attach 成功后**没有任何空闲 detach**。
- detach 只发生在：关标签/交还（`driver.ts:906-917`）、`detachTab`
  （`960-963`）、SW 醒来清理残留（`1306`）。也就是说，只要标签还活着，
  `chrome.debugger` 就一直挂着。
- `onDetach` 只清内存映射（`driver.ts:271-275`），没有状态机，也不区分
  「用户点了取消」和「标签关了」。

**现状行为**：Chrome 在 attach 期间显示「Stream 已开始调试此浏览器」的黄色信息栏。
一次交互 lane 可以开几十分钟，黄条就挂几十分钟。用户看到的不是「AI 在后台帮忙」，
而是「有个东西一直挂在我的浏览器上」。

**定性**：违反「零侵入」的体感目标。需要 SoftDetach（§3.4）：**没有租约就断开，
下一条命令透明重连**。注意 attach 期间的黄条是 Chrome 的固定行为，SoftDetach 只能让
它**只在真正干活的那几秒出现**，不能让它永不出现。

#### P5. 桌面坐标路径的 `SetForegroundWindow` / `AXRaise` + `enigo` 抢窗口与真实物理鼠标

**触发点**

- 路由：`src/mcp/cdp-router.ts:308-318` 的 desktop 分支；`desktopAct` 在
  `src/mcp/desktop-surface.ts:109-137`。
- 需要前台的三条路：坐标点击（`desktop-surface.ts:117-123`）、无句柄回落的点击
  （`125-133`）、`type`/`scroll`（`135-136`）；统一闸门 `requireForeground`
  （`139-145`）。
- Windows 后端：`app/host-agent/src/windows.rs:841-866`
  `ShowWindow(SW_RESTORE)` + `AttachThreadInput` + `SetForegroundWindow` +
  `BringWindowToTop`；真实输入走 `enigo`（`1140-1148` 移动/点击、`1161` 移动、
  `1178-1182` 文本与回车）。
- macOS 后端：`app/host-agent/src/macos.rs:709-716` `AXMain` + `AXRaise`；
  `enigo` 输入在 `860-887`。

**现状行为**：这条路径会移动**用户真实的鼠标指针**、把目标窗口提到前台、把键盘输入打进
当前焦点。它不是模拟，是接管。

**定性**：这是**另一种能力**（原生应用自动化），不是浏览器 Agent 的兜底。
B1 要把边界钉死：**chrome lane 的任何动作/输入失败都不得回落到 desktop 的输入路径**
（`desktopAct` / `requireForeground` / `click` / `type` / `scroll`）。唯一允许的跨面回落
是**只读截图**：`cdp-router.ts:125-157` 在页面截不到帧时改用 `desktopShot` 截那扇
Chrome 窗口——它不移动鼠标、不抢焦点、不改变任何窗口状态。desktop lane 的输入只在目标
本身就是 `desktop/app/window` 时启用。今天没有输入回落，B1 的任务是防止以后有人为了
「让截图/点击成功」把输入回落加回来。

#### P6. 有头 Chrome 后台非活动标签无合成帧，`Page.captureScreenshot` 受限

**触发点 / 物理事实**

- 后台（非活动）标签不产帧：`shared/browser-relay/ext-page.ts:143-186` 的实测表
  （隐藏标签一次可信点击 39.8–41.6s；`Emulation.setFocusEmulationEnabled` 把它压到
  162–185ms，但**救不了帧**）。
- 截图上界与失败语义：`driver.ts:1567-1588`（`SCREENSHOT_BUDGET_MS = 1_500`）；
  `driver.ts:1622-1636`（`captureBeyondViewport` 是不依赖可见表面的另一条捕获路径）。
- 路由层的回落：`src/mcp/cdp-router.ts:61-62` 识别「没有产出帧」，`125-157` 回落原生窗口。
- 反证：**非聚焦窗口里的活动标签照常满帧渲染、可信输入照常落地**（2026-07-28 实测，
  `driver.ts:1816-1818` 的注释）。这是 Agent Window 方案的物理依据。

**现状行为**：需要真帧的命令（截图、`settle`、视觉兜底）只能在「窗口在屏幕上 + 标签是
该窗口的活动标签」时稳定工作；这正是 P1/P2/P3 把标签往前台推的根本原因。

**定性**：这是物理边界，不是 bug。B1 用 Agent Window 把「活动标签」与「用户焦点」解耦
（窗口不聚焦、但窗口内的活动标签出帧）；窗口被遮挡/最小化时用 `captureBeyondViewport`
兜底，绝不因此去抢焦点。

### 2.4 汇总

| # | 路径 | 违反铁律？ | B1 处置 |
|---|---|---|---|
| P1 | `openTab` / `cdp_act open` 前台 | 是 | 默认 Agent Window；`foreground:true` 才前台 |
| P2 | `newTab` interactive 强制前台 | 是 | interactive lane 默认 Agent Window；`visibility:'interactive'` 的显式意图仍前台 |
| P3 | 截图要求标签为当前活动标签 | 是（耦合） | Agent Window 出帧；遮挡走 beyond-viewport；不改 `activateTab` 的补救语义 |
| P4 | debugger 常驻黄条 | 是（体感） | SoftDetach 状态机 |
| P5 | 桌面坐标路径抢窗口/物理鼠标 | 是（越界风险） | chrome lane 硬隔离，禁止回落到 desktop 的输入路径 |
| P6 | 后台标签无帧 | 物理边界 | Agent Window + beyond-viewport 兜底 |

---

## 3. 「默认全后台零侵入」铁律与 B1 契约

### 3.1 铁律（可验收的三句话）

1. **默认不改变用户的活动标签，不改变窗口焦点，不调用 `Page.bringToFront`。**
2. **chrome lane 的输入只走 CDP**（`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` /
   `Input.insertText`），绝不回落到 `enigo` / `SetForegroundWindow` / `AXRaise`。
3. **只有用户显式要求（人工登录、人工接管、调用方 `foreground:true`）才允许前台**；
   代码里不存在「因为后台做不成，所以自动切前台」的分支。

### 3.2 三种落点与参数契约

新增一个**显式模式**，`background: boolean` 保留为兼容语法：

```ts
// 扩展 / cdp-binding 的 newTab 入站
{ op: 'newTab'; url: string; waitUntil?: string;
  background?: boolean;                                  // 旧字段，语义不变
  mode?: 'foreground' | 'agent-window' | 'background-tab' } // 新字段，优先于 background

// openTab 入站
{ op: 'openTab'; url: string; foreground?: boolean }      // 缺席 = false（后台）
```

`cdp_act` 的 `foreground` 放在 `ActArgs`（与 `ref` 同级，`src/mcp/cdp-router.ts:49`），
**不进 `ActionSpec`**——否则它会顺着 recipe 与高危分类流下去，而它只是「这次 open 要不要
给人看」的一个入口参数。

**「默认 background: true」的准确含义**：`newTab` 的默认落点等价于它今天的
`background:true`（后台标签）或新的 `agent-window`（后台窗口）；`openTab` /
`cdp_act({kind:'open'})` 的 `foreground` 默认 `false`。默认路径**三个不做**：

1. 不 `chrome.tabs.update({active:true})` 改用户窗口的活动标签；
2. 不 `chrome.windows.update({focused:true})` 抬窗口；
3. 不 `Page.bringToFront`。

| 调用意图 | 落点 | 标签状态 | 窗口焦点 | 帧 |
|---|---|---|---|---|
| 被动读取（fetch/state/eval） | `background-tab` | `active:false` | 不碰 | 无（不需要） |
| Agent 交互（默认） | `agent-window` | 窗内 `active:true` | **不碰**（窗口 `focused:false`） | 有（窗口可见时） |
| 用户明确要看（登录/接管） | `foreground` | 用户当前窗口 `active:true` | `focused:true` | 有 |

**旧客户端的兼容映射**（协议层，防止老后端被新扩展改变行为）：

| 入站 | 新扩展的行为 |
|---|---|
| `newTab { background:true }` | `background-tab`（与今天一致） |
| `newTab { background:false }` 或省略，且无 `mode` | **`foreground`**（保持旧语义：这个布尔历史上就表示「给人看」） |
| `newTab { mode }` | 严格按 `mode` |
| `openTab { foreground:true }` | `foreground` |
| `openTab` 无 `foreground` | **`agent-window`**（新默认；`cdp_act open` 同此） |

落地分两步：B1-T1 先把 `openTab` 的默认从「前台」改成「后台标签」（立即零抢焦点，
不依赖窗口管理器）；B1-T2 再升级为 `agent-window`（出帧）。两步各自可独立回滚。

新后端（本仓库升级后）对 `newTab` 一律显式发 `mode`，因此不会落到兼容映射里。
`src/replay/browser-ext.ts` 的映射改为：

- `opts.interactive !== true` → `background-tab`
- `opts.interactive === true` 且调用方要求可见 → `foreground`
- `opts.interactive === true` 默认 → `agent-window`

**不要用 `visibility:'interactive'` 来承载「AI lane 默认后台」**：这个值在 recipe 里是
调用方的显式声明（「用户要在上面动手」，`src/replay/recipe.ts:888`），必须继续映射到
前台。给 `RecipeSessionSpec` 增加一个独立的 `placement?: 'foreground' |
'agent-window' | 'background-tab'`（缺席时按 `visibility` 推导：`interactive` →
`foreground`，`unattended` → `background-tab`），AI lane 在
`src/replay/interactive-lane.ts:48-55` 的 `agentLaneSpec` 里显式写
`placement:'agent-window'`。这样 recipe 的既有语义与 AI 交互 lane 的新默认各走各的，
`cdp_look({interactive:true})` 也仍然是显式前台。

**回执只增不改**：

- `openTab` 仍回 `{tabId,title,url,created}`，新增 `mode` 与 `windowId`。
- `newTab` 仍回 `{tabId}`，新增 `mode` 与 `windowId`。
- `cdp_act open` 的 `result` 形状不变；`cdp_pages` 的 `active` 仍是「它是不是所在窗口的
  当前标签」（Agent Window 里会是 `true`），新增 `windowId` 帮调用方分辨「活动但不在
  用户眼前」。
- **find-or-open 命中已有标签时，后台默认只返回它**（`created:false`），不搬窗、不激活；
  它可能正躺在用户窗口的后台标签里，截图由 beyond-viewport 兜底。要一张保证出帧的标签，
  调用方应显式新建（换一个 URL 或用 `newTab`），而不是指望 `openTab` 把它搬过来。

**`foreground` 的允许来源（写进代码注释与测试）**：

1. 用户点了「带我去看登录页」→ `focusFacilityTab`（`session-manager.ts:499-505`）；
2. 人工接管：登录、扫码、验证码、平台风控要求真人操作；
3. 调用方显式 `foreground:true` / `cdp_look({interactive:true})` /
   recipe `visibility:'interactive'`。

### 3.3 非聚焦 Agent 窗口（Unfocused Agent Window）

复用并强化 `createUnfocusedFullscreenWindow`（`driver.ts:1465-1500`）：

- **造窗**：`chrome.windows.create({ focused: false, url, ...workAreaBounds })`。
  不传 `state:'maximized'`（`driver.ts:1475-1484` 的实测：`focused:false` 与
  `maximized` 是非法组合；先普通窗再 maximize 会在 Windows 上顺带激活）。
- **身份**：每个绑定（`BindingRuntime.id`）至多一扇，`windowId` 记在
  `chrome.storage.session`（SW 回收后还在，浏览器重启后自然失效）。没有就建，被用户
  关了就在下一条命令时重建。
- **放标签**：`chrome.tabs.create({ windowId, url, active: true })`。`active:true` 只
  影响**该窗口内**的活动标签，不改变用户窗口的活动标签，也不改 OS 焦点。随后照常入会话
  标签组（`addTabToGroup`）。
- **标签组与多窗口（必须一起改的账本）**：Chrome 的标签组不能跨窗，而今天的账本假设
  「一条绑定只有一个组」——别的窗里开出的标签会被挪回主组那扇窗
  （`driver.ts:368-370` 的注释、`groupIntoMain` 740-790）。Agent Window 会打破这个
  假设，B1 必须把账本改成「每个窗口至多一个 Stream 组」：
  `GroupState` 增加 `agentGroupId`（至多一扇 Agent Window，不需要 windowId→groupId 的
  map）；`isOurGroup` 同时认主组与 Agent 组；`addTabToGroup` 按标签**所在窗口**选组；
  `hydrateGroup` / `findExistingGroup` 要能认出两扇窗里的同名组并按窗口归属；
  `reconcileOnWake` 与 `onTabGroupChange` 同时处理两处。用户看到两处「Stream」组
  （自己窗口一处、Agent Window 一处），各自都是「拖出即撤销」的边界——这是可见性
  语义的延续，不是两个会话。
- **出帧**：窗口可见（哪怕没有焦点）时，窗内活动标签照常满帧（`driver.ts:1816-1818`）；
  窗口被遮挡/最小化/锁屏时走 `captureBeyondViewport`（`driver.ts:1622-1636`），
  **不因为截不到图就切前台**。
- **不抢焦点的边界**：`windows.create({focused:false})` 是唯一造窗方式；任何
  `windows.update({focused:true})` 只出现在 `foreground` 分支。
- **窗口出现在任务栏**：这是出帧的代价，如实接受。B1 不承诺「用户完全看不见窗口」，
  只承诺「不抢焦点、不抢活动标签、不抢鼠标」。若要进一步降低存在感，B3 的 headless 池
  是另一条路（§5）。
- **黄条也被隔离**：`chrome.debugger` 的信息栏是**窗口级**的——调试哪张标签，黄条就出现
  在那张标签所在的窗口。把 Agent 标签集中到独立窗口后，黄条落在用户不看的 Agent Window
  里，用户主窗口的标签栏保持干净。这是 Agent Window 除了「出帧」之外的第二个收益。

**人工接管与平滑交接**：

- 用户把 Agent 标签**拖出会话组** = 撤销授权。现有 `onTabGroupChange` → `dropMember`
  （`driver.ts:949-957`）就是这条语义：detach + 忘掉，绝不 remove。B1 不改。
- 用户把标签**拖到自己的窗口**：同上，视为撤销；后续由用户自己操作，Agent 不再驱动。
- 需要真人登录/验证：Agent 调 `activateTab`（或 Stream 的登录按钮）把标签提到用户眼前。
  注意今天的 `activateTab` 只 `tabs.update({active:true})`（`driver.ts:1961`），
  **不会把窗口抬到前台**。B1 新增一个显式的 `promoteTab`（或 `activateTab` 的可选
  `focusWindow:true`），只给「用户发起的接管」用，语义与自动流程彻底分开。
- 交接后如果用户把标签留在组里，Agent 可以继续在同一标签上动作（组内即授权）；
  焦点不再由 Agent 抢。

### 3.4 `chrome.debugger` 空闲软断开（SoftDetach）

**状态机（每张标签一份，扩展内存）**：

```
Detached ──attach()──► Attaching ──ok──► Attached ──idle 60–75s──► SoftDetached
   ▲                       │                │                          │
   └────detach/关标签──────┘                └──用户点「取消」──► BlockedByUser
                                            ▲                          │
                                            └────下一条命令 attach()────┘
```

- **Lease（阻止 SoftDetach 的理由）**：
  1. 有在途 CDP 命令（`sendCdpCommand` 进/出）；
  2. 有活跃订阅（`subscribe` 建的域名集合，`driver.ts:2010-2021`）——事件在流，
     断开就丢。`chrome.debugger.onEvent` 只向「订阅了该域名」的绑定转发
     （`driver.ts:291-304`），所以**订阅存在即租约**，`onEvent` 长流不会被 SoftDetach
     截断；
  3. 正在盯 `beforeunload` 关标签（`closingTabs`，`driver.ts:930-947`）；
  4. 明确的长任务租约（B1 内部 op 或命令级 `holdMs`，给「命令之间仍需保持会话」的
     场景留口子）。
- **计时**：最后一个 lease 释放后启动 `60_000 + random(0..15_000)` ms 的定时器，
  随机化避免多条绑定同时 detach/attach。任何新命令取消定时器并续租。
- **SoftDetach 动作**：置状态 → `chrome.debugger.detach` → 清 `autoAttached` /
  `childSessions`（`onDetach` 监听器 `driver.ts:271-275` 已经在做）。订阅表**保留**
  （逻辑上仍订阅，只是浏览器侧域名被关了）。
- **透明重连**：下一条命令的 `ensureAttached` 看到 `SoftDetached` → attach →
  重新 `Page.enable` / 各订阅域名 `.enable` → `Emulation.setFocusEmulationEnabled`
  （按 §3.5 的策略）→ `Page.setWebLifecycleState('active')` →
  `Target.setAutoAttach` → 发命令。**调用方看不到这个状态**，回执不变。
- **用户取消**：`chrome.debugger.onDetach` 的 `reason === 'canceled_by_user'` →
  `BlockedByUser`；此后该标签的 `ensureAttached` 抛
  `debugger-canceled-by-user`（带一句「用户取消了调试授权；需要重新在浏览器里确认」），
  **不再自动重连**，直到用户显式发起一次前台/接管动作。绝不为了一条后台命令和用户
  的取消按钮对抗。
- **SW 回收**：状态表是内存态；SW 重启后表为空，下一条命令走正常 attach（Chrome 若仍
  挂着会回 `already attached`，`driver.ts:1387-1389` 已按成功处理）。
- **黄条的诚实说明**：attach 期间 Chrome 显示信息栏是浏览器行为，插件无法隐藏。
  它是**窗口级**的：同一窗口里只要还有任意一张标签被 attach，黄条就还在。所以
  SoftDetach 的实际收益取决于「该窗口里最后一张被调试的标签何时空闲」，而 Agent Window
  （§3.3）把这份代价整体挪到用户不看的窗口里。SoftDetach 再把时间维度压到「只在有命令
  的窗口内出现」；高频轮询（每 <60s 一次）的场景仍会看到反复闪现，这是可接受的代价，
  也是指标之一（§7.3）。

### 3.5 输入与焦点仿真

- **chrome lane 的输入面只有 CDP**：`ext-page.ts:257-278`（鼠标轨迹/按下/松开）、
  `343-349`（Ctrl+A + `Input.insertText`）、`455`（滚轮）、`549-550`（回车）。
  B1 不新增任何物理输入路径。
- **焦点仿真的家**：从「只有 `openDrivenTab` 发」（`ext-page.ts:193`）收口到
  「每张会被驱动的标签在 attach 时确保开启」：
  - 自建标签（`created`/`probe`）：attach 时发；
  - 用户拖入的 `adopted` 标签：**第一次要发输入时**才发（用户拖入即授权，但不改变
    纯读取时的页面观感）；
  - 幂等，失败吞掉（旧扩展/旧 Chromium 不支持时只是慢，`ext-page.ts:185` 的既有决策）。
- **`Page.setWebLifecycleState('active')`** 已经在 attach 时发（`driver.ts:1372-1378`、
  `src/cdp-binding/ops.ts:368-369`），保留。
- **硬隔离**：`src/mcp/cdp-router.ts` 的 chrome 分支不得调用 desktop 的
  `desktopAct` / `requireForeground` / 任何输入动词。用测试钉住：chrome target 的
  `look/act/pages` 失败时 desktop deps 一次都不被触碰；`shot` 允许且只允许回落到
  `desktopShot`（只读窗口截图，不动焦点）。`shared/browser-relay/closure.test.ts`
  的同类静态边界继续覆盖共享库。

---

## 4. B2：吸收 agent-browser 0.45.0 的准确度内核

### 4.1 浏览器进程侧真实命中与遮挡校验

今天的前置检查在页内：`shared/browser-relay/actionability.ts` 用
`document.elementFromPoint`（`218-252`）做命中测试、`prepareClick`（`312-358`）/
`prepareType`（`360-383`）串起「存在 → 可见 → 启用 → 滚进视口 → 命中 → 节点未换」。
这条链解决的是「假成功」，但它有两条天花板：

1. **页内可伪造**：页面可以覆写 `elementFromPoint` / `Node.prototype.contains`，
   返回一个「没有遮挡」的假答案；
2. **跨进程/跨 shadow 的边界**：OOPIF、closed shadow root、浏览器顶层 UI
   （`<dialog>` top layer、下拉、文件选择器）在页内视角里并不完整。

B2 在**发输入之前**加一道浏览器进程侧的校验：

```
页内预检（保留，负责给出人话原因与廉价短路）
  → 计算落点（可见交集中心 / position 偏移）
  → DOM.getNodeForLocation({ x, y, includeUserAgentShadowDOM:false,
                              ignorePointerEventsNone:false })
       ↳ 返回 { backendNodeId, frameId }（浏览器进程的命中结果）
  → 与目标节点的 backendNodeId 比对：
       目标本身 / 目标子树内 / 目标的近祖先（同一局部子树）→ 通过
       否则 → 遮挡失败，遮挡物用 DOM.describeNode / DOM.getBoxModel 描述
  → 节点未换（页内 data-stream-target 标记，保留）
  → 发 Input.*
```

**实测更正（2026-12-08，真 Chromium fixture `/pe-none`）**：`ignorePointerEventsNone` 的语义与
名字的直觉相反——传 `true` 会让 `pointer-events:none` 的装饰层**重新参与命中**（返回装饰层），
传 `false` 才尊重 pointer-events、返回真正的接收者。所以落地值是 `false`；「透明覆盖层不算
遮挡」这条判据要求**尊重** pointer-events，不是忽略它。`hit-test.test.ts` 与
`actionability-relay.test.ts` 各钉了一次。

**谁说了算**：进程侧校验**可用时以它为准**。页内说「被遮挡」但进程侧说「目标就是命中
节点」（例如页面覆写了 `elementFromPoint`，或目标是个 `pointer-events:none` 的装饰层、
事件其实落到它的按钮祖先上）→ **放行**，回执记 `pageOverride:true` 供排查。
反过来页内说「没遮挡」而进程侧说被挡 → 拒绝。进程侧不可用（旧 Chromium / 命令不支持）
才退回页内结论，并标 `evidence:'page'`。

- **目标身份的取得**：页内先拿到元素对象（`Runtime.evaluate` 返回 objectId），
  `DOM.requestNode({objectId})` 换成前端的 `nodeId`，再 `DOM.describeNode({nodeId})`
  取 `backendNodeId`；按需缓存，一次动作只多一跳。`CSS.getComputedStyleForNode`
  用的也是这个 `nodeId`。
- **可见性/启用态的进程侧复核**：`CSS.enable` + `CSS.getComputedStyleForNode`
  读 `display` / `visibility` / `opacity` / `pointer-events`；
  `disabled` / `aria-disabled` 从 `DOM.getAttributes` 读。
  （CDP 没有「后端侧 :disabled 伪类」的直接接口，`disabled` 仍以属性 + 页内探针为准；
  这一点在实现注释里写清楚，不假装是纯进程侧。）
- **跨 frame**：`getNodeForLocation` 回的是顶层视口坐标下的命中，`frameId` 指出它落在
  哪个 frame；目标也按同一个 frame 的会话解析（`shared/browser-relay/frames.ts` 的
  `resolveFrame` / `sessionId` 已有这套映射）。输入仍然打给 tab 主会话的顶层坐标
  （`frames.ts:20-24` 的既有约定）。
- **失败码（向后兼容的硬约束）**：对外仍是今天那 8 个稳定码
  （`actionability.ts:16-35`：`not-found` / `not-visible` / `disabled` / `covered` /
  `detached` / `outside-viewport` / `not-editable` / `value-mismatch`），
  `ActResult.status` 的投影不变。进程侧更细的词汇放在回执的新字段里：

  ```ts
  interface ActionFailure {
    code: ActionFailureCode            // 不变
    reason: string
    evidence?: 'page' | 'process'      // 新增：这条结论是谁给的
    processCode?: 'occluded' | 'hidden' | 'outside_viewport' | 'disabled' // 新增
    pageOverride?: boolean             // 新增：页内说遮挡、进程侧判 clear，已放行
  }
  ```

  映射：`occluded → covered`、`hidden → not-visible`、`outside_viewport →
  outside-viewport`、`disabled → disabled`。这样 recipe / 模型面对 `status` 的判断
  零破坏，同时拿到比今天精确得多的原因（「被哪个节点挡住」由进程侧给出）。
- **误杀控制**：`pointer-events:none` 的覆盖层不算遮挡（`ignorePointerEventsNone:true`
  会让浏览器进程跳过它们，返回真正接收输入的那个节点）；滚动后重新测一次；
  只在 `click` / `fill` / `type` / `hover` 上跑，不给出纯读取（`cdp_look` /
  `evaluate`）增加开销。误杀率作为验收指标（§7.3）。
- **成本**：每次动作约 +1–2 条 CDP 往返（进程侧命中 + 目标身份缓存未命中时）；
  目标：p50 增量 < 10ms（本机环回）。

### 4.2 durable `@eN` ref

今天的编号是**会话级脚手架**：`shared/browser-relay/page-inventory.ts:12-13` 明说
「页面一刷新（属性和计数器都随文档没了）就全部作废」；编号打在 `data-stream-el`
（`page-inventory.ts:22-23`），`cdp_act({ref})` 在
`shared/browser-relay/cdp-chrome.ts:57-60` 直接展开成
`[data-stream-el="n"]` 选择器。问题：

- 页面轻量重渲染（列表虚拟化、React 复用节点）后，编号可能指向**另一个元素**，
  或者悄悄变成 `not-found`；
- 导航后旧编号仍然「能查到一个同名选择器」，会点到错误的东西；
- 没有「你手里的快照过期了，重新 snapshot」这条明确信号。

B2 的 `@eN` 设计（与数字编号并存，不替换）。`cdp_look({inventory:true})` 就是 stream
这一侧的 `snapshot -i`：它给出「可交互元素的编号清单」，`@eN` 是清单条目的持久句柄。

- **对外形状**：`cdp_look({inventory:true})` 的每个 item 同时有 `n: 12`（旧）与
  `ref: '@e12'`（新），顶层新增 `documentToken`（由 frameId + loaderId + url 派生）。
  `cdp_act({ref})` 接受 `number | string`；`'@e12'` / `'e12'` 都解析成同一个 token。
- **绑定记录（后端内存，不写进页面）**：

  ```ts
  type RefBinding = {
    ref: string                 // '@e12'
    tabId: number
    frameId: string
    documentToken: string       // 导航即变
    backendNodeId: number
    fingerprint: { tag: string; role?: string; name: string; href?: string }
  }
  ```

- **解析顺序**：
  1. 有绑定且 `documentToken` 未变、`backendNodeId` 仍解析到一个 connected 节点 →
     直接动作；
  2. 文档未变但节点没了（轻量 churn）→ 在页内按 **fingerprint 唯一匹配**重新绑定：
     唯一命中 → 继续，回执标 `rebound:true`；0 个或多个 → `ref-stale`；
  3. `documentToken` 变了（导航/整页重建）→ `ref-stale`，错误里明确要求重新
     `cdp_look({inventory:true})`。
- **绝不猜**：fingerprint 匹配不唯一时宁可报 `ref-stale`，不点「看起来最像」的那个。
- **兼容**：数字 `ref` 走原路径（选择器展开），行为与今天逐字一致；只有字符串
  `@eN` 走新解析器。旧的 inventory 消费方（模型、recipe 里的 `refFromSelector`、
  `shared/browser-relay/frames.ts:292` 的 `frameOfRef`）不需要改。
- **跨 frame**：`@eN` 的绑定自带 `frameId`，不再依赖「全 tab 唯一编号 → 反查 frame」
  那套（`frames.ts:238-303`）；但数字编号继续沿用那套。

### 4.3 许可与归属（Apache-2.0）

`vercel-labs/agent-browser` 0.45.0 是 Apache-2.0，与 `stream` 的 Apache-2.0 兼容。
B2 落地时：

- 在 `THIRD-PARTY-NOTICE` 增加一节（格式对齐既有条目）：

  ```md
  ## agent-browser — Apache-2.0

  The browser-process hit-testing approach (`DOM.getNodeForLocation`) and the durable
  element-ref invalidation model are adapted from Vercel Labs' agent-browser 0.45.0.
  Source and license: https://github.com/vercel-labs/agent-browser (Apache-2.0).
  ```

- 被改编的源文件头注明来源与许可证（与 `page-inventory.ts:4-5` 对 Lum1104/dsh-browser
  的做法一致）。
- **不新增依赖、不内嵌二进制**：只吸收思路与少量可改编代码；B0 不触碰
  `THIRD-PARTY-NOTICE`（B0 只写文档，归属条目是 B2 的交付项）。

---

### 4.4 B2 落地记录（2026-12-08）

**最终码表**（对外码不变，进程侧细码只进新字段）：

| 进程侧 `processCode` | 对外 `ActionFailure.code` | 判据 |
|---|---|---|
| `occluded` | `covered` | `DOM.getNodeForLocation` 命中到目标/子树/近祖先之外的节点；`reason` 带遮挡物描述 |
| `hidden` | `not-visible` | 目标自身 `display:none` / `visibility:hidden\|collapse` / `opacity:0`；或祖先 `display:none` / `opacity:0`（`visibility` 可被子元素覆盖，不沿祖先查） |
| `outside_viewport` | `outside-viewport` | 落点在视口外（发 `DOM.getNodeForLocation` 之前就短路） |
| `disabled` | `disabled` | `disabled`（表单控件）/ `aria-disabled="true"` |

`evidence`：

| 值 | 含义 |
|---|---|
| `process` | 浏览器进程侧命中校验给出的结论 |
| `page` | 页内探针给出的结论（进程侧不可用 / 命令报错 / 开关关闭 / 同进程 iframe） |

只增字段：失败带 `evidence` + `processCode`，页内说遮挡而进程侧放行时成功回执带
`pageOverride:true`；`ActResult.status` 仍是旧的稳定码（`covered` 等）。

**最终开关默认值**（开/关都有测试）：

| 开关 | 接线位置 | 默认 | 关闭后 |
|---|---|---|---|
| `actionability.process_hit_test` | `ExtDriveOptions.processHitTest` / `PrepareOptions.processHitTest` | `true` | 完整退回页内 `elementFromPoint` 结论 |
| `refs.durable` | `InteractiveLane` 构造第 5 个参数 `{ refsDurable }` | `true` | 只发数字 `ref`；字符串 `@eN` 直接被拒 |

**durable `@eN` 的最终行为**：

- `cdp_look({inventory:true})` 的每条 item 带 `n` 与 `ref:'@eN'`，顶层带 `documentToken`；
- 绑定存在且节点仍是同一个 → 直接动作；节点被轻度替换但 fingerprint **唯一**命中 → 重绑并标
  `rebound:true`；不唯一 / 找不到 → `ref-stale`（零输入）；
- `documentToken` 由页内 `performance.timeOrigin + href` 派生：导航（含同 URL 重载）必变、
  SPA 内部换 URL 与轻度 DOM 抖动不变。设计稿原本希望用 loaderId；页内拿不到它，这是等价的
  「每份文档一次」的强回退（比「首次快照时间」强）。
- 数字 `ref` 继续走 `expandRef` 的选择器展开，行为与 B1 逐字一致。

## 5. B3（预留）：可选 `--headless=new` 后台实例池

**目标**：纯公开网页的抓取、PDF、高质量截图，完全不碰用户的有头 Chrome、不产生任何窗口。

- **形态**：`src/cdp-binding` 已经证明「没有扩展也能当中继对端」——`CdpRelayOps`
  （`src/cdp-binding/ops.ts`）把同一套命令落到一条直连 CDP 上。B3 复用这条通路：
  按需 spawn `chrome --headless=new --remote-debugging-port=0
  --user-data-dir=<临时目录> --no-first-run`，连上后当作一台「临时设备」。
- **池化**：`max_instances`（默认 2）、空闲 5 分钟回收、实例崩溃即弃；临时 profile
  用完即删，**不携带任何用户 cookie**。
- **路由**：新增 target scheme（暂定 `headless` / `headless:<poolId>`），在
  `cdp-router.ts` 里与 chrome/device 同层；**绝不**把登录态页面路由到这条面。
- **能力**：`Page.captureScreenshot`（真帧，不受窗口遮挡影响）、`Page.printToPDF`、
  `Runtime.evaluate`、`Input.*`（无头输入不需要焦点，`Input.*` 天然可用）。
- **与 B1/B2 的关系**：互不阻塞。B1/B2 的共享层（`ext-page.ts`、`actionability.ts`、
  `hit-test.ts`）对 headless 同样成立；B3 只是多一个 transport 与生命周期管理。
- **不做的**：不用它承载用户的登录态、不把它当作 chrome lane 失败后的回落
  （那会变成「静默换一个没有登录态的浏览器」，比失败更坏）。

---

## 6. 向后兼容矩阵

### 6.1 协议层

| 场景 | 兼容策略 |
|---|---|
| 新后端 ↔ 旧扩展 | 新字段（`mode` / `foreground` / `ref:'@eN'`）未知即忽略，旧扩展行为不变；调用方拿到的是旧行为，不报错。 |
| 旧后端 ↔ 新扩展 | `newTab { background:false }` 仍映射为 `foreground`（§3.2），旧语义不变；`openTab` 无字段时按新默认后台——这正是本次决策要改的行为；确有旧调用方需要旧语义时，把扩展开关 `background.open_tab` 置 `false`（§7.2），不必回滚版本。 |
| 新后端 ↔ 新扩展 | 显式 `mode` / `foreground`，走新默认。 |
| 中继命令回执 | 只增字段（`mode`/`windowId`/`evidence`/`processCode`），不改既有字段的含义。 |
| `cdp-binding`（无扩展） | 同一套入站形状（`src/cdp-binding/ops.ts:41-55`）；`mode` 与 `foreground` 同步实现。 |

### 6.2 MCP 工具与 recipe

| 调用方 | B1 影响 | B2 影响 | 结论 |
|---|---|---|---|
| `cdp_look`（chrome，`url`，`interactive:false`） | 仍 `background-tab`（静默探针，不变） | inventory 增加 `ref`/`documentToken`（只增） | 兼容 |
| `cdp_look({interactive:true})` | 仍前台（调用方显式要求看见） | 同上 | 兼容 |
| `cdp_look({inventory:true})` | 不变 | 新增 `ref`；`n` 保留 | 兼容 |
| `cdp_act`（click/type/scroll/…） | 不变（标签落点由创建时决定） | 多一道进程侧命中；失败码不变，新增 `evidence`/`processCode` | 兼容 |
| `cdp_act({kind:'open'})` | **默认后台**；`foreground:true` 才前台 | 同左 | 兼容（回执形状不变） |
| `cdp_shot` | 后台标签可用 Agent Window 出帧；遮挡走 beyond-viewport | 命中校验不参与截图 | 兼容且更好 |
| `cdp_pages` | `active` 语义按窗口；新增 `windowId` | 不变 | 兼容 |
| `graph_*` | 走 AI 交互 lane；lane 默认 `agent-window`；不抢焦点 | 同左 | 兼容 |
| `run_action_recipe`（`visibility:'unattended'`） | 仍后台标签；不抢焦点 | 动作更准 | 兼容 |
| `run_action_recipe`（`visibility:'interactive'`） | 仍前台（recipe 明确说「用户要在上面动手」） | 同左 | 兼容 |
| `cdp_look` / `cdp_act`（`target:'desktop'`） | 完全不变 | 完全不变 | 兼容 |

### 6.3 `StreamLine` Action Recipes

| Recipe | 依赖的行为 | B1/B2 后 |
|---|---|---|
| `x-article-draft` | 打开 X 编辑页、填标题/正文、发草稿 | `openTab` 默认后台后不再抢 `javis` 的 VNC 前台；Agent Window 保证渲染与截图；动作成功与否仍由 `expect` 判定 |
| `x-post` | 发帖，可能点开新标签 | 同上；`opened:[{tabId,target}]` 语义不变（`tool-specs.ts:134`） |
| `wechat-gameclub-publish` | 公众号后台编辑/发布，可能需要素材渲染 | Agent Window 出帧；登录/扫码等人工步骤仍可 `foreground:true` 或走「带我去看登录页」 |
| 其他 `cdp_*` 调用方 | 工具入参/回执 | 只增字段；默认落点变化是本次决策的目标，不是副作用 |

**兼容验收**：B1 合入前用 `StreamLine` 的三条 recipe 各跑一次真机 smoke；任何一条
需要「必须前台」的，把它显式改成 `foreground:true`（而不是把全局默认改回前台）。

---

## 7. 风险、回滚与可量化验收

### 7.1 三平台差异（Chrome 行为）

| 平台 | 风险 | 对策 |
|---|---|---|
| **Windows** | 新建窗口可能在任务栏闪烁；`windows.create({focused:false})` 在有前台锁的情况下仍可能被系统拒绝激活（但不激活正是我们要的）；DPI 缩放下 workArea 与逻辑像素的换算 | 复用 `createUnfocusedFullscreenWindow` 的 `system.display` workArea；不传 `state`；用一张固定的 agent 窗口避免反复创建 |
| **macOS** | 新窗口可能落在当前 Space；`focused:false` 不激活应用，但窗口仍可能出现在前台 Space；`AXRaise` 只属于 desktop lane | 实测三档（可见/被遮挡/最小化）；必要时把 agent 窗口建在用户当前 Space 并接受「看得见但不聚焦」 |
| **Linux（X11/Wayland）** | WM 策略差异大：Wayland 下客户端无法保证「创建但不激活」；部分 WM 会把新窗口抬到最前 | 提供 `agent_window.prewarm`（启动时先建一扇，之后复用）；在 CI 的真实 Chromium 集成测试里只断言「没有调用 `windows.update({focused:true})`」，不假设 OS 一定不抬窗 |

### 7.2 回滚开关（按所在侧与绑定生效）

| 开关 | 侧 | 默认 | 作用 |
|---|---|---|---|
| `background.open_tab` | 扩展 | `true` | `false` = `openTab` 恢复前台（旧行为） |
| `background.agent_lane_placement` | 扩展 | `'background-tab'`（2026-12-19 修订；开独立窗时 `'agent-window'`） | 可设 `'foreground'` / `'agent-window'` / `'background-tab'` |
| `background.agent_window` | 扩展 | `'off'`（2026-12-19 修订；可在 Popup 切换） | `'off'` = 不建窗口，留在当前窗口 `Stream` 标签组；`'auto'` = 独立非聚焦 Agent 窗口 |
| `debugger.soft_detach` | 扩展 | `true` | `false` = 常驻 attach（旧行为） |
| `debugger.idle_ms` | 扩展 | `60000..75000` 随机 | 调大以排查重连相关问题 |
| `actionability.process_hit_test` | 后端（共享层入参） | `true`（B2 上线后） | `false` = 只用页内命中（旧行为） |
| `refs.durable` | 后端（共享层入参） | `true`（B2 上线后） | `false` = 只发数字编号 |

扩展侧按**浏览器 profile / 绑定**生效；后端侧按实例配置生效（与 `browser_lanes` 同样的
接线方式）。B1/B2 的每个任务都必须让这些开关在测试里各覆盖一次。

### 7.3 可量化验收指标

| 指标 | 目标 | 怎么量 |
|---|---|---|
| 默认流程的前台焦点变更次数 | **0**（`windows.update{focused:true}` / `tabs.update{active:true}` / `Page.bringToFront` 计数） | 扩展单测断言调用次数；真机 smoke 记录 |
| chrome lane 的物理输入次数 | **0**（无 `enigo` / `SetForegroundWindow` / `AXRaise`） | 静态边界测试 + 路由层测试 |
| 后台截图成功率 | ≥ 99%（Agent Window 可见时）；遮挡时 beyond-viewport 兜底 ≥ 95% | `src/cdp-binding/actionability-relay.test.ts` 同款真 Chromium fixture + 真机 |
| SoftDetach 重连延迟 | p50 < 150ms，p95 < 400ms | 真 Chromium soak（1000 次命令，间隔跨过 idle 阈值） |
| 黄条占用时间 | 空闲期 0；繁忙期只在命令窗口内出现 | 手工观察 + attach 状态日志 |
| 进程侧命中误杀率 | < 1%，且每条误杀都能复现 | overlay/state/viewport fixture 套件 |
| 动作延迟增量 | p50 < 10ms，p95 < 30ms | 同一 fixture 开/关 `process_hit_test` 对比 |
| 兼容性 | 既有 `pnpm typecheck` + 相关 vitest 全绿；`StreamLine` 三条 recipe smoke 通过 | CI + 真机 |

---

## 8. 未决问题（B1/B2 开工前需要拍板或实测）

1. **Agent Window 在 Wayland 下是否真的不抢焦点**：需要一台 Wayland 机器实测；
   若不可保证，默认退到「prewarm + 只保证不切活动标签」。
2. **`DOM.getNodeForLocation` 对 top layer（`<dialog>`、popover、文件选择器）的覆盖**：
   需要 fixture 实测；若不覆盖，遮挡判定对这几类退回页内结论并标 `evidence:'page'`。
3. **`@eN` 的「轻度 DOM 抖动」阈值**：fingerprint 匹配的唯一性标准（role+name 还是
   加上 DOM 路径）需要一组真实站的回归样本，避免误判「同一元素」。
4. **黄条在高频轮询下的观感**：如果每 30s 一次命令导致黄条反复闪现，是否把
   `debugger.idle_ms` 调大（例如 5 分钟）作为默认，需要真机体验后定。
5. **`openTab` 默认后台对旧调用方的实际影响**：`StreamLine` 三条 recipe 的 smoke
   结果决定是否需要在 B1 里给某一条显式加 `foreground:true`。
6. **一个绑定一扇 Agent 窗口是否够**：多 lane 并发（`browser_lanes` 每 facility 4 /
   全局 8）都会落进同一扇窗口；窗口内标签互相切换 `active` 会不会影响截图/输入，
   需要真机验证。若会，改成「每条 lane 一扇窗」或「每次截图前临时激活窗内标签」。

---

## 9. 参考

- `openspec/changes/browser-actionability/`（页内可操作性检查与回执契约，B2 的前置）。
- `openspec/changes/embeddable-engine/`、`openspec/changes/cdp-binding/`（无扩展的
  CDP 对端，B3 的模板）。
- `docs/superpowers/specs/2026-07-28-xhs-harvest-on-user-chrome-design.md`
  （后台标签可信输入 / 焦点仿真的活体数据）。
- `docs/superpowers/plans/2026-12-08-background-browser-agent.md`（本设计的实施计划）。
- `vercel-labs/agent-browser` 0.45.0（Apache-2.0）：`DOM.getNodeForLocation` 命中校验
  与 durable ref 失效模型的来源；归属条目在 B2 加入 `THIRD-PARTY-NOTICE`。
