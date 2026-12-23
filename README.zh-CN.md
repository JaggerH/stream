# Stream

[English](README.md) | **简体中文**

**Stream —— 面向 AI Agents 的 Headless 数据与知识中台（L1–L5）。**

> *Horizon 给你发日报，WorldMonitor 给你看地缘战情大屏，TrendRadar 给你推热搜；Stream 不做任何给人类刷的时间线、Tab 或监控墙——它是专为 AI Agents 打造的 Headless 采集、清洗与结构化知识数据中台。*

Stream 采集公开源与登录态站点，经清洗与溯源后把结构化知识持久化，通过 MCP / HTTP 提供给下游
Agent 检索与订阅。采集路径被固化成可执行的 **recipe**——是可执行的数据，不是提示词——由调度器定时
重放，全程零 Token；只有路径失效时才叫回 AI。

## 三仓生态中的分工

| 层次 | 项目 | 职责 |
|---|---|---|
| 设备执行手脚（L0） | **[`any-use`](https://github.com/JaggerH/any-use)** | Browser / Desktop / Android / iOS 原生控制——零配方、零数据 |
| 数据中台（L1–L5） | **`Stream`**（本仓库） | Headless 采集、L0–L3 清洗与溯源漏斗、Graphiti 双时态图谱 + 用户自定义 JSON Schema 存储、L4 反茧房与盲区标注、L5 贝叶斯信源声誉与沙盒扩源，以及 MCP / HTTP CaaS API |
| 消费层 Agent（L6） | **`StreamLine`**、**Orca 垂直 Bots**、外部 Agent | 订阅并查询 Stream 的个人 Agent 与垂直 Bot |

```mermaid
flowchart LR
    AU["any-use\nBrowser / Desktop / Android / iOS"] -->|登录态采集| L1
    subgraph Stream["Stream · Headless 数据中台 (L1–L5)"]
        L1["L1 原始采集\n公开源兼容 + any-use Recipe"] --> L2["L2 清洗与溯源\nL0 过滤 → 72h 聚类 → 一手溯源"] --> L3["L3 双引擎存储\n双时态图谱 + 自定义 Schema"] --> L4["L4 视角标注\n阵营标签 · 桥接 · 盲区"] --> L5["L5 信源进化\nBeta(α,β) 声誉 · 沙盒扩源"] --> API["MCP Server + HTTP CaaS API"]
    end
    API --> APP["StreamLine · Orca Bots · 外部 Agent"]
    APP -.->|反馈回流| L5
```

完整设计、L1–L5 对外契约与迁移路线见：
**[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**（中文）。

## 为什么 Stream 不一样

| 维度 | **Stream** | **Horizon** | **WorldMonitor** | **TrendRadar** | **RSSHub / FreshRSS** | **Graphiti** |
|---|---|---|---|---|---|---|
| **第一服务对象** | **AI Agents**（多 Bot / 多租户共享中台） | 个人人类读者（每日简报） | 人类分析员（3D 大屏） | 人类运营（热搜推送） | 人类 RSS 阅读器 | 开发者记忆库 SDK |
| **交互形态** | **纯 Headless**——MCP + HTTP CaaS API，零消费前端 | 静态 Markdown / Pages / 邮件 | Tauri + WebGL 地球 + Redis | 网页 + 聊天机器人推送 | XML / Web UI | 仅 SDK |
| **穿透登录态 / 动态站点** | **支持**——`any-use` recipe 定时零 Token 重放 | 公开源 + 付费抓取（Apify） | 公开 RSS / OSINT API | 公开榜单接口 | 脆弱的 Cookie 路由 | 无 |
| **存储模型** | **双引擎**：Graphiti 风格双时态图谱 **+** 用户自定义 Schema 表 | 无状态每日文件 | Redis 热缓存 + 固定地缘/宏观字段 | 榜单快照表 | 扁平文章列表 | 双时态图谱（无采集） |
| **客观清洗与溯源（L2）** | L0 确定性过滤 + 72h 跨日事件聚类 + 一手溯源 / 二手回声折叠 | 当日 URL/主题去重 + LLM 打分 | Tier 1–4 标注 + 地理聚类 | 关键词匹配 | 无 | 仅实体合并 |
| **反茧房（L4）** | 跨阵营桥接分 + 盲区雷达 | 无（按个人 Rubric） | 官媒 / 宣传标签 | 无 | 无 | 无 |
| **信源自进化（L5）** | `Beta(α,β)` 声誉 + 动态调频 + 7–14 天沙盒扩源 | 手动维护 `config.json` | 社区 PR 手动增删 | 手动维护平台清单 | 手动订阅 | 无 |
| **协议姿态** | 商业友好，洁净室兼容（零 AGPL/GPL 源码污染） | MIT | **AGPL-3.0**（仅洁净室协议兼容） | **GPL-3.0**（仅洁净室协议兼容） | MIT / AGPL | Apache-2.0 |

Stream 直接兼容 Horizon 的源配置格式（MIT），并对 WorldMonitor 的公开 OSINT 源清单与
TrendRadar 类公开热榜覆盖只做**洁净室协议兼容**——不拷贝任何 AGPL-3.0 / GPL-3.0 项目的源码。

## 数据源全兼容矩阵

所有外部数据源在 L1 统一转为标准 `RawSignal` 契约，L2–L5 与存储层完全不感知源差异。

| 兼容生态 / 源类型 | 接入方式 | 典型数据源 | 采集通道 |
|---|---|---|---|
| **Horizon** | `stream import horizon <config.json>` | `rss`、`github`（releases / user_events）、`hackernews`、`reddit`、`telegram`、`twitter` 及 Profile 规则 | 原生 HTTP / RSS Connector |
| **WorldMonitor 公开源**（洁净室） | `stream import opml` + 内置公开 OSINT / 宏观适配器 | Tier 1–4 国际通讯社 RSS、GDELT、USGS、FRED / 央行公开数据、CoinGecko、CelesTrak / ADS-B | 原生 HTTP / JSON / RSS Connector |
| **Substack / 播客 / 专栏** | 订阅 `<domain>/feed` + 播客转写门控 | Substack 专栏、Apple/Spotify 公开播客 RSS | 原生 RSS + 转写门控 |
| **RSSHub / 标准 OPML** | 挂载 RSSHub 路由或导入任意 `.opml` | 数千条社区路由、博客、期刊 | 原生 HTTP / RSS Connector |
| **公开热榜**（TrendRadar 类洁净室兼容） | 公开热榜 Connector 模板 | 华尔街见闻、财联社、知乎 / B 站 / 微博等公开热榜（经 L0/L2 强降噪） | 原生 HTTP Connector |
| **美股监管与一手披露** | SEC EDGAR 官方 API + 可选可插拔 `local-duckdb` / `warehouse` 只读 Connector | `data.sec.gov` companyfacts / submissions（10-Q、10-K、8-K、12b-25、13F-HR、13D/G、Form 4、Form D、N-PORT）、IAPD ADV、可选本地分析仓 | 原生 HTTP / JSON + 可插拔本地 / 仓库 Connector |
| **一级市场 VC / 大厂战投组合** | 公开 JSON / WP REST / Sitemap + JS 渲染页走 `any-use` | NVentures、M12、a16z、Sequoia、Founders Fund、Lightspeed、GV、CapitalG、AWS、Meta、SoftBank Vision Fund、Coatue（周度 `is_first_seen` 增量 diff） | 原生 HTTP / JSON / RSS + `any-use` |
| **AI 产业链、大厂 IR、买方研究与宏观信用** | 官方 IR / 研究页、RSS + `any-use` 兜底 | OpenAI、Anthropic、NVIDIA IR、TSMC 月度营收与法说会、Microsoft IR；SemiAnalysis、Stratechery、Fabricated Knowledge、Dwarkesh；Oaktree、Bridgewater、AQR、GMO、BVP；Fed、Commerce BIS、评级快讯、Google News RSS 兜底 | 原生 HTTP / RSS + `any-use` |
| **X.com 登录态监测** | `any-use` Harvest Recipe + 公开 `api.fxtwitter.com` 补全 | `x.com/home`、中英文关键词轮巡、Watchlist 账号、自有主页与回复流；单帖正文 / 引用 / 互动指标补全 | **`any-use` 零 Token 重放** + 原生 HTTP 辅助 |
| **音视频与口播转写** | 播客 / YouTube RSS + 登录态分享视频 Recipe + 字幕 / 转写管线 | 公开长访谈播客与 YouTube（Dwarkesh 等）；抖音 / B 站分享视频经 `any-use` 接入 | 原生 RSS / 转写门控 + `any-use` |
| **登录态 / 动态页 / 私有站点** | **Harvest Recipe** | 小红书、抖音、微信公众号、雪球、闲鱼、Vulbox、企业内网门户 | **`any-use` 原生执行**（AI 探路一次 → 零 Token 定时重放） |

## 双引擎结构化存储（L3）

- **模式 A（默认）——Graphiti 风格双时态知识图谱。** 严格区分有效时间（`valid_from` /
  `valid_to`）与录入时间（`recorded_at` / `last_verified_at`），用 `superseded_by` 作废链替代
  静默删库，并应用三档遗忘半衰期（`ephemeral` 3 天、`tactical` 60 天、`structural` 365 天）与
  `0.25` / `0.10` 激活度阈值。
- **模式 B（按需）——用户自定义 JSON Schema 表。** 注册 Schema（主键、去重键、字段类型、
  `upsert | append | versioned` 更新策略）后，Stream 自动校验并落库。适用于安全众测项目 diff、
  宏观 / 财报信号、电商价格快照等垂直业务。生产 Schema 示例包括 `sec_filing_event`（SEC EDGAR /
  IAPD / 13F / Form 4 / Form D / N-PORT）、`primary_investment`（VC / 大厂战投组合增量）、
  `industry_supply_signal` / `macro_credit_doc`（AI 产业链、大厂 IR、买方研究与宏观信用）、
  `x_social_signal`（X.com 登录态监测 + fxtwitter）、`media_transcript`（播客 / 视频转写）。每个
  Schema 自动获得过滤查询、增量 diff（`since`）与 MCP 工具暴露；完整字段定义见
  [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)。

## 架构演进说明

Stream 正在从可自托管的信息流应用演进为**纯 Headless 数据中台**。旧 Web 时间线 UI、多 Tab
阅读器与内置 Chrome 扩展中继已在 M1-B 移除；浏览器与动态页采集统一
移交 [`any-use`](https://github.com/JaggerH/any-use)，面向人的交互与审批交由 `StreamLine` / Orca。迁移完成前，下文现有的运行时、
API 与上手步骤仍描述当前随包发布的行为。目标架构与里程碑见
**[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**。

## 一段话讲清架构

当前版本中，你订阅的是**频道（Channel）**（时间线 / 搜索 / 音频）。一个频道聚合若干条
**流（Stream）**——按计划抓取的成员，每条流从一个或多个**源（Source）**取数（`strategy: fanout`
全部合并；`strategy: exclusive` 只取第一个健康的）。每个源只属于一个**插件（Plugin）**（适配器 +
展示器 + 可选的托管后端容器），源就是靠它执行的。无状态的按需能力（搜索、音频下载）是
**Provider**——全局、带参数、内部在它的几个源之间互斥。权威定义、不变量与数据流见
**[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。

## 快速上手

```bash
npx @streamapp/stream                    # 试一下
npm i -g @streamapp/stream && stream     # 长期用
```

需要 **Node 20+**，除此之外什么都不用装——不需要 git、Docker 或编译器。装完打开
<http://127.0.0.1:8900>；网页界面、`/api/*`、`/ws`、MCP 都走这一个端口。数据全在 `~/.stream`
（卸载 = 删掉它 + `npm rm -g @streamapp/stream`）。

**已经在用 Claude Code / Codex / OpenClaw？** 把这段话贴给它，它自己装、自己接上：

```text
Install Stream with `npm i -g @streamapp/stream`, start it with `stream`, verify
`curl -s 127.0.0.1:8900/api/health` returns ok:true, then register it as an MCP server
(`claude mcp add stream -- stream mcp`, or the equivalent one line for this host) and install its
skills with `curl -s -X POST 127.0.0.1:8900/api/skills/install`. If the browser extension is not
connected (`/api/browser-capability` is not "ready"), walk me through loading it.
```

从「装上了」到「它真的在替我干活」，这条路上每一种坏法都是安静的，所以按顺序以副作用为准：

| 问 | 命令 | 绿的样子 |
|---|---|---|
| 后端活着吗 | `curl -s 127.0.0.1:8900/api/health` | `{"ok":true}` |
| 浏览器后端已配置吗 | `curl -s 127.0.0.1:8900/api/health` | `"browserBackend":"any-use"` |
| 这条流在调度里吗 | `curl -s 127.0.0.1:8900/api/streams` | 看得到你建的那个 id |
| 它真采到东西了吗 | `POST /api/streams/<id>/refresh` | `fetched > 0` **且** `written > 0` |
| 这个能力现在能用吗 | `curl -s 127.0.0.1:8900/api/conversion-kinds` | 那条的 `available` / `branches.*` 为 true |

- **没配置 `any-use` relay，要登录的站点只回游客看得见的内容——而且不报错。** 采集经 [`any-use`](https://github.com/JaggerH/any-use) 借的是你自己浏览器的
  登录态；Stream 不自带浏览器，也不存你的密码。
- **建流时带上 `channel_id`。** 不属于任何频道的流这次会跑，重启之后就没了。
- **`fetched: 0` 不等于「没有新内容」**——更常见的是源解析不到、参数不对、或者缺登录态。

**完整的分步指南**——装扩展、订第一条流、打开转写、接对话宿主、装 skill、从命令行跑 recipe——在
**[cli/README.zh-CN.md](cli/README.zh-CN.md)**（npm 页上那份的中文版）。

## 接入 MCP

Stream 用**两种传输提供同一套工具**，按客户端挑：

| 传输 | 哪里有 | 什么时候用 | 要后端常驻吗 |
|---|---|---|---|
| **stdio** —— `stream mcp` | 每一份 npm 安装 | 默认选它。一行搞定，后端在不在都能用 | **不用**——它替你起一份 |
| **HTTP**（streamable）—— `http://127.0.0.1:8900/api/mcp` | 每一份安装 | 后端本来就常驻，想让客户端直连 | **要** |
| **stdio** —— `src/mcp/stdio-entry.ts` | 只有源码检出 | 在仓库里干活，想让只读工具在没有后端时也能答 | **不用** |

**Claude Code**
```bash
claude mcp add stream -- stream mcp                                     # stdio —— 普通安装
claude mcp add --transport http stream http://localhost:8900/api/mcp    # HTTP —— 后端已在跑
# 源码检出，没有后端也能用只读工具
claude mcp add stream --env STREAM_DATA_DIR=<abs>/stream/data \
  -- npx tsx --tsconfig <abs>/stream/tsconfig.json <abs>/stream/src/mcp/stdio-entry.ts
```

**Codex**（`~/.codex/config.toml`）
```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
# HTTP 形式（后端在跑）：把 command/args 换成 `url = "http://localhost:8900/api/mcp"`，
# 前提是你的 Codex 版本支持 streamable-HTTP 的 MCP server。
```

**antigravity / Gemini CLI**（`~/.gemini/settings.json`）与 **Claude Desktop**（同一个形状）
```json
{ "mcpServers": { "stream": { "command": "stream", "args": ["mcp"] } } }
```
HTTP 形式把 `command`/`args` 换成 `"httpUrl": "http://localhost:8900/api/mcp"`。

- HTTP 形式只有设了 `api_token` 才需要加 `Authorization: Bearer <api_token>`。
- 源码检出那一种**别丢 `--tsconfig`**：tsx 读的是客户端*工作目录*的 `tsconfig.json`，不是 Stream 的；
  碰上一份它解析不了的，server 一启动就死，客户端只报 `CONNECTION_CLOSED`。
- **工具列表的变化在服务端。** 工具变了不用重装任何东西——各客户端重连 / 重启，重新拉一次
  `tools/list` 即可。

两种传输各自怎么工作（探测规则、没有后端时哪些工具降级、环境变量）见
[docs/ARCHITECTURE.md → *MCP over stdio*](docs/ARCHITECTURE.md)。

## 登录态

要 cookie 的源（B 站、微博、小红书、夸克……）需要你浏览器里的登录态。**没有任何东西要配，也不涉及
容器**：装上扩展，后端在需要的时候自己去你的 Chrome 里取它要的 cookie——取哪些域名由你装了什么、
订了什么推出来。它们按设备落在 `data/cookies/<设备>.json`（本机是 `data/cookies/local.json`），权限 0600。插件后端容器从不持有凭证。
细节见 [docs/PACKAGE.md](docs/PACKAGE.md) §5。

## 当前限制

- Linux 没有 Stream Desktop 可执行文件。要登录态浏览器的源在那里仍然能跑，但只看得到游客可见的
  内容，而且不一定把这个限制报成错误。
- 原生桌面控制只在 Windows 上可用。macOS 只支持浏览器配对那一部分，不能控制任意桌面窗口。
- 写 recipe 的闭环还没有端到端打通：录制、审核、发布一份稳健的 recipe 仍然需要手工开发。
- 动作 recipe 用漂移检查保护每一步，但界面变了仍可能让一个动作只完成一部分；不核对目标就重试，
  可能把副作用再做一遍。
- 很老的本地数据库升级时可能需要手工恢复，而不是自动迁移。
- 需要托管容器的内置包随主发行包一起安装，目前不能事后用 `stream add` 补装。

## 从源码跑

给要改代码、或者自己写 RSSHub 路由的人。需要 Node 20+ 和 pnpm 10+。

```bash
git clone <this-repo-url> stream && cd stream
pnpm install
cp config.example.yaml config.yaml           # 改路径
pnpm test && pnpm typecheck
pnpm dev                                     # 后端 :8900
curl -s http://127.0.0.1:8900/api/health     # 起来了就是 {"ok":true}
```

插件后端（pansou、AList、Douyin……）是可选的容器，另外起：
`pnpm plugins compose > docker-compose.yml && docker compose up -d`。完整的前置条件、可选的 RSSHub
克隆、老数据库怎么升、日志、自托管的整套容器形态见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)；
贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)（英文）。

## 文档

`docs/` 下的文档是英文的（`docs/design/stream-data-middleware.md` 为中文）。

| 文档 | 回答什么 |
|---|---|
| [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md) | 目标 Headless 数据中台定位、L1–L5 设计、与 Horizon / WorldMonitor / TrendRadar / RSSHub / Graphiti 的对比及路线图 |
| [cli/README.zh-CN.md](cli/README.zh-CN.md) | 完整的使用指南：安装、第一条流、各项能力、接 agent |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 模型（Channel / Stream / Source / Plugin / Provider）、配置分层、调度、对外服务、广告过滤、代码里各样东西在哪 |
| [docs/PACKAGE.md](docs/PACKAGE.md) | 加一个源或插件：清单、recipe、代码、容器、凭证各槽位 |
| [docs/API.md](docs/API.md) | HTTP API：流、频道、转换、包、访问控制 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 从源码跑、日常运维、发布形态 |
| [docs/GATEWAY.md](docs/GATEWAY.md) | 插件网关与端口规则 |
| [docs/AGENT-TOOLING.md](docs/AGENT-TOOLING.md) | 给对话 agent 加工具，并验证它真的照做 |
| [docs/changes/stream-m1b-headless-omni.md](docs/changes/stream-m1b-headless-omni.md) | M1-B Headless 去壳与 omni-use 迁移报告 |

## 状态

每天自用。Stream 以 [Apache License 2.0](LICENSE) 授权。
