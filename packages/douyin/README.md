## 说明（迁自 manifests.yaml 注释）

抖音 — replay 源（跑在用户自己的 Chrome 上）。三个：`douyin-search`（关键词搜索）、
`douyin-collection`（我的收藏，采集）与 `douyin-collect`（收藏/取消收藏，写动作）。
搜索用默认 lane，收藏采集声明 `laneKey: "collection"`，写动作声明 `laneKey: "collect"` —— 因为
**一个 facility 一个 tab 且独占**，同一条 lane 上的话，定时跑的收藏会把用户刚发起的那次搜索的
feed 冲掉，反过来也一样；写动作还会把正在跑的采集冲掉。

### 我的收藏（`douyin-collection`）

入口直接落收藏页，它自己会发一发 `/aweme/v1/web/aweme/listcollection/`（network observer 拦它当
第一批），其余批次由 evaluate step 在页内调站点自己的签名客户端翻页。两处参数是活体标定出来的，
**动了就回到 403/-404，而且失败长得像「没抓到」不像「被拒了」**：必须走 **POST**（GET → `-404`
risk-verify），抄来的参数模板必须**删掉 `timestamp` 和 `x-secsdk-web-signature`**（每请求一次性
的值，留着 GET 连 `status_code` 都不回，只回一个 bdturing 挑战信封）。细节写在 recipe 的
`_why_calibrated_params` 里。

**条目按收藏顺序排，不按视频发布时间**（`output.timestampFrom: "harvest-order"`）：listcollection
只给 `create_time`，没有收藏时间；照发布时间排，昨天收藏的一条老视频会沉到底，表现成「采集漏了」。
时间戳 = 采集时刻 − 序号秒，由 adapter 统一盖，发布时间仍在 `douyin.create_time`。

（站外 HTTP 那条路已死：`Douyin_TikTok_Download_API` 容器打这个端点恒 403
`Blocked by ArgusSecurityPlugin`——端点挪到 Argus 签名头后面了，**和 bogus 无关**，
上游那个库至今没有任何 Argus 实现。）

**搜索走拟人输入，不拼 URL 直达**：从首页（自己会跳 `/jingxuan`）点搜索框 → 打字 → 点「搜索」
按钮 → 点「视频」筛选 tab，然后拦页面自己发的 `/aweme/v1/web/search/item/`。**别改回把关键词
拼进 `/search/{keyword}?type=video`**——那条路在高频使用下反复触发风控挑战（冷却十几分钟），
而人肉路径活体全链零验证码。
（站外 HTTP 搜索端点被风控门挡着——无 cookie 返回 status_code 2483「请先登录」，
而登录 cookie 有 7KB+、塞进 query 会被上游拒；所以这条只能在浏览器里走。）

**搜完即关**（`lifecycle:'one-shot'`）：搜索没有常驻的必要——没有定时流骑这个 tab、也没有
detail recipe 骑它的账本，留着只是风控的活靶子。

**它比默认的并发成员闸慢**：拟人路径全程 30–40s，而扇出层默认 25s 就把成员判超时。所以
manifest 自己申报 `member_timeout_ms: 60000`——只放宽自己这一格，别去抬全局闸让所有搜索陪等。

`provides:[search-content]` —— content-search Provider 的 {mode:auto, provides:search-content}
扇出成员（沿用旧 plugin 源的成员资格）。

免扫码：登录态由后端去用户自己的 Chrome 里取（`src/credentials/cookie-puller.ts` 的 `cookiePull`），
签名（a_bogus 等）由页面自己算，我们一行都不实现。cookie 失效时用户在自己 Chrome 重登即可，
stream 侧零操作（不进扫码面板）。

### 收藏 / 取消收藏（`douyin-collect`）

**这是一条写动作**（`meta.action: true`、`effects: ["write"]`、`pick_in: []`）：跑完不产内容，
只是把用户账号里的收藏状态改了。它**只能**经 `run_action_recipe`（MCP）或
`POST /api/recipes/action` 跑，且必须二次确认；`stream_read` / 定时调度碰不到它。二次确认回执里
的 `targetSite` 会如实说明「会在你自己的 Chrome 里、用你当前的登录态真的写」。

**参数**

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `aweme_ids` | string | 是 | 1~100 个抖音作品 ID，或 `douyin.com/video/<id>` / `share/video/<id>` 链接；逗号、空白或换行分隔，按原顺序去重。 |
| `action` | string | 否 | `uncollect`（取消收藏，默认）或 `collect`（收藏）；其它值直接报错。 |
| `dry_run` | boolean | 否 | 默认 `false`。为 `true` 时只解析参数并确认站点收藏接口可用，**不发任何写请求**，直接返回每条 `status:"dry_run"` 的回执。 |

```json
{ "sourceId": "@streamapp/douyin/douyin-collect",
  "params": { "aweme_ids": "7123456789012345678 https://www.douyin.com/video/7234567890123456789",
              "action": "uncollect", "dry_run": true },
  "confirmed": true }
```

**它是怎么写的**：入口落收藏页（与 `douyin-collection` 同一页），evaluate step 在
`webpackChunk*` 里按**语义特征**找模块——源码同时包含 `/aweme/v1/web/aweme/collect/` 与
`collectAction`——再按「导出函数的源码包含那个端点」找到站点自己的收藏函数，调
`fn({ awemeId, collectAction })`（`collectAction`：`0` 取消收藏、`1` 收藏）。签名（a_bogus /
msToken / X-Argus 那一套）全由站点自己的 axios 拦截器现算，**我们一行都不实现，也永远不要抄进来**。
不硬编码模块 id，也不硬编码导出字母——webpack 重新压缩后它们都会变。

**节奏与等待**：每次 evaluate 只写 1 条，两条之间由 runner 在页外睡
`policy.minActionIntervalMs`（1500ms）——页内一个 `setTimeout` 都不用（后台标签的 setTimeout
会被钳到约 1 秒一跳），也不会并发撞风控。模块还没加载好时，前 4 轮返回
`{ pending: true, cursor: "w<n>" }` 把这一轮让掉，第 5 轮仍未找到就抛错（`pendingField` 让
runner 不把等待轮当成空结果静默收工）。

**错误语义**：`aweme_ids` / `action` 这类调用方输入错误带 `input-error: ` 前缀，runner 判
`EvaluateInputError` 而不是 drift；站点返回非 0 `statusCode` 时显式抛错（带 awemeId / code /
statusMsg），绝不静默吞掉——「被拒了」必须看起来像被拒了。

**别在定时任务里调它**：写腿有独立的 `rateLimit` 桶（`douyin-collect`），但更重要的是它的
调用方是人（或经人确认的 agent），不是采集调度。

