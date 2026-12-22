# 漏洞盒子（vulbox.com）只读项目列表 Recipe 与后续扩建设计

状态：Phase 1 已落地；Phase 2 / 补天为设计留档。

## 1. Phase 1：`vulbox-projects` 只读项目监听

### 1.1 包与命名

| 项 | 值 |
|---|---|
| 包目录 | `packages/vulbox/` |
| npm 包名 | `@streamapp/vulbox` |
| package.json `stream.facility` | `vulbox` |
| recipe 局部 sourceId | `vulbox-projects` |
| 注册全名 | `@streamapp/vulbox/vulbox-projects` |
| 承载类型 | Harvest / Source Recipe：`kind: "browser"`，**不设 `meta.action`** |
| 会话 | `facility: "vulbox"`、`lifecycle: "one-shot"`、`visibility: "unattended"`、`placement: "background-tab"` |
| 认证声明 | `meta.auth: { type: "session", facility: "vulbox", login: "cookie", cookieDomain: "vulbox.com" }` |

- 按需调用：`stream_read({ id: "@streamapp/vulbox/vulbox-projects", params: {} })`（实时抓取，不落库；裸名 `vulbox-projects` 在无歧义时也可解析）。
- 定时监听：`subscribe_source({ source_id: "@streamapp/vulbox/vulbox-projects", params: {...}, cadence_seconds: 3600 })`。
- 普通采集路径只用 Chrome 扩展中继（ext-cdp）在用户自己的 Chrome 中开后台标签，默认加入当前窗口的 Stream Tab Group，不抢焦点、不抢鼠标。
- 只读边界：只向 `vulbox.com` / `vapi.vulbox.com` 发起只读 GET；不打开、不扫描、不探测任何项目范围内的第三方业务目标资产，不写任何接口，不提交表单。

### 1.2 入口与接口

1. 入口页面：`https://www.vulbox.com/projects/list`（仅作为页面上下文；做 URL/DOM 登录与挑战初检）。
2. 登录态校验：`GET https://vapi.vulbox.com/web/account/basic-info`（`credentials: "include"`）
   - 仅 `code === 200 && data.logged === true` 视为已登录；否则立即 `needs-login`，不继续访问列表接口。
3. 项目大厅：
   `GET https://vapi.vulbox.com/web/project/projects?type=-1&status=0&flag=0&search=<q>&page=<p>&page_size=<n>&direction=desc&order_by=<normal|time|bounty>&limit=`
   - 参数 `order_by: "bonus"` 是 `"bounty"` 的别名，两者都映射为 `bounty` 发往该接口（生产实测 `order_by=bonus` 会返回 `code=400 The selected order by is invalid.`，绝不透传 `bonus`）。
4. 闪测大厅：
   `GET https://vapi.vulbox.com/web/project/flash/projects?search=<q>&page=<p>&pageSize=<n>`
5. 企业 SRC：
   `GET https://vapi.vulbox.com/web/project/enterprise/src?activity=0&order_by=<normal|latest|hot>&page=<p>&page_size=<n>`
   - `order_by: "time"` 自动映射为 `"latest"`，`"normal"` / `"bonus"` / `"bounty"` 映射为 `"normal"`。
   - `page_size` 无论调用方传什么，都钳位在 `10..50`（接口要求 `page_size >= 10`），默认 `20`。
   - `max_pages` 钳位在 `1..3`，默认 `1`，保持克制低频。
   - 生产实测 `status=1` 且 `task_status=1` 的企业 SRC 为「暂停中」（页面上不可提交漏洞），`status=0` 且 `task_status=0` 才是真实开放；`task_shelf=0` 表示已下架，`src_cant_submit_vul=true` 表示不可提交。

### 1.3 参数（全部可选，`{}` 可直接跑）

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `halls` | 逗号分隔字符串或数组 | `projects,flash,src` | 取值集合 `projects` / `flash` / `src`；非法值在任何网络请求前报 `input-error` |
| `search` | string | `""` | 关键词；透传项目/闪测接口的 `search`，并在本地按名称/摘要/技能/标签/ID 统一再过滤 |
| `only_open` | boolean | `true` | `projects` 保留 `status === 0`；`flash` 过滤掉 `status === 3`；`src` 要求 `status === 0 && task_status === 0 && task_shelf !== 0 && src_cant_submit_vul !== true`（`status`/`task_status`/`task_shelf` 缺失时按未提供处理，只校验存在的字段）；`status=1` 或 `task_status=1` 的「暂停中」企业 SRC 会被排除 |
| `focus_only` | boolean | `false` | 仅保留 `focus_matched === true` 的项目 |
| `min_max_bounty` | number | 无 | 仅保留 `max_bounty_cny >= min_max_bounty`；`max_bounty_cny` 为 `null` 的项目会被排除 |
| `order_by` | `normal` / `time` / `bonus` / `bounty` | `time` | `bonus` 为 `bounty` 别名；项目大厅将 `bonus`/`bounty` 映射为 `order_by=bounty`（绝不发送 `bonus`）；企业 SRC 自动映射 `time→latest`、`normal`/`bonus`/`bounty`→`normal` |
| `page_size` | integer | `20` | 自动钳位 `10..50` |
| `max_pages` | integer | `1` | 自动钳位 `1..3` |

### 1.4 输出字段

每条 item 同时满足 Stream Item 的 `title` / `link` / `description` / `pubDate` / `guid` 等投影要求，并在 `raw` 中完整保留：

| 字段 | 类型 | 说明 |
|---|---|---|
| `guid` | string | 稳定去重键：`vulbox:src:<id>` / `vulbox:project:<id>` / `vulbox:flash:<id>` |
| `hall` | `projects` / `flash` / `src` | 主来源大厅 |
| `project_id` | number | 项目/SRC/闪测 id |
| `name` / `title` | string | 项目名 |
| `max_bounty_cny` | number \| null | 最高赏金（人民币元）；项目大厅取 `bonus_range.*_max` 最大值；企业 SRC 取 `reward_range` 上限；闪测为 `null` |
| `min_bounty_cny` | number \| null | 最低赏金（附加字段，便于筛选） |
| `bounty_range_text` | string | 可读赏金区间，如 `￥10000-￥45000`；闪测为 `碎银` |
| `remaining_days` | number \| null | `task_etime` 距当前时间的剩余天数，向上保留 1 位小数；`task_etime === 0`、无截止或非时间型（闪测）为 `null`；已过期为 `0` |
| `end_time` | string \| null | 截止时间 ISO 串；无截止为 `null` |
| `start_time` | string \| null | 开始时间 ISO 串（附加字段） |
| `scope_summary` | string | 由 `task_desc`、`business_type`、`skills`/`task_skill`、`tags`、站点组成的一句话范围摘要（截断至 500 字） |
| `url` / `link` | string | 规范详情/SRC 链接；无故缺失时回落到大厅锚点链接 |
| `difficulty` | string \| null | 难度名（`difficult_name` / `difficulty_name`） |
| `status_label` | string | 项目/闪测按状态值（`open` / `ended`）；企业 SRC：`src_cant_submit_vul === true` 为 `paused`，`status === 1` 或 `task_status === 1` 为 `暂停中`，`status === 2` 或 `task_status === 2` 为 `已结束`，`task_shelf === 0` 为 `已下架`，其余为 `进行中` |
| `is_src` | boolean | 是否企业 SRC（`hall === "src"` 或 `task_is_src === 1`） |
| `focus_matched` | boolean | 命中高优信号 |
| `focus_reasons` | string[] | 具体命中理由，如 `命中关键词：开源`、`最高赏金≥￥10000` |
| `source_halls` | string[] | 合并后的全部来源大厅；跨大厅去重时至少两项 |
| `dual_source` | boolean | 是否由多个大厅合并而来（用于标注双来源） |
| `summary` / `description` / `content` / `publishedAt` / `pubDate` | string | 供 Stream 标准项与展示使用 |
| `business_type` / `skills` / `tags` / `task_website` | 附加 | 归一化后的范围信息 |
| `is_joined` / `join_available` / `audit_application` | boolean \| null | 闪测条目的报名/资格字段；非闪测为 `null` |

高优信号（`focus_matched`）：标题/摘要/业务类型/技能/标签包含 `开源`、`白盒`、`代码审计`、`GitHub`、`AI`、`大模型`、`赛博`、`专属`，或 `max_bounty_cny >= 10000`。

跨大厅去重：同一个企业 SRC `id` 同时出现在 `projects` 与 `src` 时合并为一条，优先保留含完整分档 `bonus_range` 的条目，`source_halls` 记录双来源，`dual_source: true`。

### 1.5 登录失效与风控快停语义

- **登录失效 → `needs-login`**：以下任一条命中即停，且不访问任何列表接口、不重试：
  - 入口/运行中页面 URL 跳到 `/login`、`passport` 等登录路径；
  - 页面本身命中登录墙（`loginCheck` 结构占位 + 运行期 URL/DOM 检查）；
  - `basic-info` 返回 HTTP 401、业务码 401、`code !== 200` 或 `data.logged !== true`；
  - 任意列表接口返回 HTTP 401 或业务码 401。
- **验证码 / 滑块 / WAF / 403 / 429 → `blocked`**：以下任一条命中即停，**零点击、零绕过、零重试**：
  - 页面出现 GeeTest / Aliyun `#nc_1_wrapper` / Cloudflare Turnstile 等验证组件；
  - 页面可见文本或标题含「人机验证 / 滑块验证 / 安全验证 / 请完成验证 / 访问验证」且位于弹窗/短页面；
  - URL 进入 `/captcha`、`/verify`、`/challenge`、`/waf` 路径；
  - 接口返回 HTTP 403 / 429，或业务码 403 / 429；
  - 接口返回非 JSON 的 HTML 挑战页（含验证码/WAF 特征）。
- 内部映射：
  - 页内 evaluate 以 `needs-login: ...` 抛出 → `WalledError` → `RecipeRunOutcome.outcome = "needsLogin"` → 采集层 `NeedsLoginError`；
  - 页内以 `blocked: ...` 抛出 → `ChallengedError` → `RecipeRunOutcome.outcome = "challenged"`（Action 层状态为 `blocked`，采集层为 `SiteChallengeError`，并进入 facility 冷却）；
  - 两者都保留明确原因，绝不落成 `drift`，不会被 `RepairLedger` 误隔离。
- 结构化输出中的 `items` 为空仅在过滤条件确实筛空时合法（recipe 设 `allowEmpty: true`，且响应形状/业务码已先校验）。

### 1.6 调用示例

```jsonc
// 按需直采全部三个大厅，默认仅进行中项目
stream_read({ id: "@streamapp/vulbox/vulbox-projects", params: {} })

// 只看高优 / 高赏金开源、白盒、代码审计项目
stream_read({
  id: "@streamapp/vulbox/vulbox-projects",
  params: {
    halls: "projects,flash,src",
    focus_only: true,
    min_max_bounty: 10000,
    only_open: true,
    order_by: "bonus",
    page_size: 20,
    max_pages: 1
  }
})

// 定时监听（每小时一次）
subscribe_source({
  source_id: "@streamapp/vulbox/vulbox-projects",
  params: { only_open: true, focus_only: false },
  cadence_seconds: 3600,
  title: "漏洞盒子项目列表"
})
```

---

## 2. Phase 2：表单草稿预填 Action Recipe `vulbox-report-draft`

Phase 2 必须是独立的浏览器 Action Recipe，不能混进 `vulbox-projects`，也不能设置成可被定时调度静默触发的普通采集源。

- 建议路径：`packages/vulbox/vulbox-report-draft.recipe.json`，局部 id `vulbox-report-draft`，全名 `@streamapp/vulbox/vulbox-report-draft`。
- `kind: "browser"`，`meta.action: true`，`effects: ["write"]`（保守申报：预填会改变用户表单状态，站点也可能自动保存草稿）；`meta.pick_in: []`、`capabilities: []`、`discoverable: false`。
- 入口：漏洞提交草稿页；`loginCheck` 与实际 evaluate 检查同 Phase 1：录登录页/`basic-info` 未登录即 `needs-login`，验证码/滑块/WAF 即 `blocked`，零绕过。
- 二步确认：
  1. 第一次 `run_action_recipe` 不带 `confirmed` → 返回 `{ status: "needs-confirmation", sourceId, params, description, targetSite }`（`targetSite` 由 `src/mcp/action-recipe.ts` 统一生成，说明会在用户自己的 Chrome 里用真实登录态操作）；
  2. 用户确认后带 `confirmed: true` 再调用才执行。`POST /api/recipes/action` 同逻辑；**不得为此 recipe 配置定时任务**。
- 参数（`params_schema` 只支持 string / number / boolean，对象用 JSON 字符串）：
  - `projectId` / `projectUrl`：目标项目；
  - `title`：审核后的漏洞标题；
  - `vulnType`：漏洞类型；
  - `description`：漏洞描述/复现步骤；
  - `fixSuggestion`：修复建议；
  - 可选 `severity` / `affectedAsset` 等，全部作为草稿文本框内容。
- 硬边界：
  - **严禁封装最终提交**：recipe 中不得出现 `{ kind: "submit" }`，不得点击「提交 / 发布 / 确认提交」按钮，不得调用任何提交写接口，不得提供 `submit: true` 之类的开关；如果表单支持回车提交，填充时禁止按 Enter。
  - 不静默点击「保存草稿」等会写服务端的按钮；若产品确实需要服务端保存草稿，应拆成明确申报 `effects: ["write"]` 的独立确认步骤/recipe，而不是藏在预填中。
  - 纯 DOM 预填需保留页面让用户审阅与手动提交：用 `lifecycle: "persistent"` + `keepAlive: true` 的专用 lane（如 `laneKey: "report-draft"`），默认 `background-tab`；`one-shot` 会在运行结束关闭标签导致草稿丢失。
  - 每步回读字段值并断言「提交成功态/URL 跳转未出现」，失败即 abort；成功返回 `done` + `items` 收据（如 `{ projectId, filledFields, submitted: "false", url }`），绝不把预填说成已提交。

---

## 3. 补天（butian.net）扩展规划

待主人登录 `butian.net` 后，按与漏洞盒子相同的契约和合规红线扩展：

- `butian-projects`：`kind: "browser"` 只读 Harvest/Source Recipe，不设 `meta.action`；沿用相同输出字段（`hall` 可映射补天列表分类，`project_id`、`max_bounty_cny`、`bounty_range_text`、`remaining_days`、`end_time`、`scope_summary`、`url`、`difficulty`、`status_label`、`is_src`、`focus_matched`、`focus_reasons` 等）与跨列表去重规则；页面/API 登录检查、`needs-login` / `blocked` 快停、`background-tab`、GET 只读、不访问第三方目标资产。
- `butian-report-draft`：独立 Action Recipe，`meta.action: true`、二步确认、`targetSite`、只填草稿、绝不提交；同样保留持久标签页并做字段回读。
- 先以实机只读探测确认补天的登录态接口、各列表接口、字段映射、挑战页特征和 DOM/URL 信号，再落对应的 `packages/butian/` 包、纯 mock 单测与设计更新；未确认前不猜接口或选择器。

---

## 4. 验证与守卫

- 单测：`packages/vulbox/vulbox-projects.test.ts` 用 fake `fetch` / 假 PageDriver 覆盖 3 大厅解析、过滤、钳位、去重、赏金/剩余天数、登录失效、403/429/挑战页、runner 前缀映射；零真实 Chrome、零外网。
- 核心前缀合同：`src/replay/recipe-runner.test.ts` 与 `packages/vulbox/vulbox-projects.test.ts` 共同覆盖 `needs-login:` / `blocked:` 到 `needsLogin` / `challenged` 的映射。
- 守卫：`src/replay/recipe-package.real.test.ts`、`src/no-facility-names.guard.test.ts`、`shared/browser-relay/closure.test.ts`、`src/mcp/tool-catalog.symmetry.test.ts`、`src/packages/self-contained.guard.test.ts` 等随 `pnpm test` 通过；`pnpm typecheck` 通过。
