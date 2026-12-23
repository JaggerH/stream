# Stream：面向 AI Agents 的 Headless 采集与结构化知识数据中台

> **一句话定位**
> **Horizon 给你发日报，WorldMonitor 给你看大屏，TrendRadar 给你推热搜；`Stream` 不做任何给人类刷的时间线、Tab 或监控墙——它是专为 AI Agents 打造的 Headless 采集与结构化知识数据中台（L1–L5）。**
>
> 上游**兼容主流开源情报源清单（Horizon / WorldMonitor / OPML / RSSHub / Substack）并直连 [`any-use`](https://github.com/JaggerH/any-use) 打穿登录态站点**；内部将原始流清洗、去重、溯源，按 **Graphiti 风格双时态知识图谱** 或 **用户自定义 Schema** 持久化；对外只暴露标准 **MCP / HTTP Context API**，一次采集，同时喂饱 `StreamLine`、Orca 垂直 Bot 及任意外部 Agent。

---

## 1. 在三仓终态架构中的位置

```mermaid
flowchart LR
    subgraph L0["执行手脚 · any-use"]
        AU["Browser / Desktop / Android / iOS\n零扩展原生控制 · 0 数据 · 0 配方"]
    end

    subgraph MID["Headless 数据中台 · Stream (L1–L5)"]
        L1["L1 原始采集接入\n公开源兼容 + any-use 登录态 Recipe"]
        L2["L2 清洗与溯源\nL0 确定性过滤 → 72h 聚类 → 一手溯源"]
        L3["L3 双引擎结构化存储\nGraphiti 双时态图谱 + 用户自定义 Schema"]
        L4["L4 视角与反茧房标注\n阵营标签 · 跨阵营桥接 · 盲区雷达"]
        L5["L5 信源声誉自进化\nBeta(α,β) 声誉 · 动态调频 · 沙盒扩源"]
        API["对外唯一界面\nMCP Server + HTTP CaaS API"]
        L1 --> L2 --> L3 --> L4 --> L5 --> API
    end

    subgraph APP["通用 Agent 与业务消费层 (L6)"]
        SL["StreamLine\n个人对话 · 审批 · 人设 · 兴趣漂移 · 写动作"]
        BOTS["Orca 垂直 Bots\n自媒体 / 交易 / Bug Hunter"]
        EXT["外部 Agent / CaaS 客户"]
    end

    AU -->|"登录态/动态页采集"| L1
    API --> SL
    API --> BOTS
    API --> EXT
    SL -.->|"有用 / 跳过 / 引用反馈"| L5
```

- **彻底砍掉旧 `stream` 的历史包袱**：删除时间线 UI、多 Tab 阅读器、内置 Chrome 扩展中继与个人消费外壳；浏览器/桌面动态采集统一交给 [`any-use`](https://github.com/JaggerH/any-use)，面向人的交互与审批统一交给 `StreamLine` / Orca。
- **单一事实源**：任何采集任务只跑一次、只清洗一次，所有下游 Agent 通过同一套结构化接口按需订阅或检索。

---

## 2. 核心差异化：Stream vs Horizon / WorldMonitor / TrendRadar / RSSHub / Graphiti

> **核心分水岭**：市面上的开源情报项目 90% 都在做**「给人类看的终端壳」**（日报网页、3D 战情大屏、飞书热搜推送），而不是**「给 Agent 用的可演进结构化数据中台」**。

| 维度 | **Stream（数据中台）** | **Horizon** (`Thysrael/Horizon`) | **WorldMonitor** (`koala73/worldmonitor`) | **TrendRadar** (`sansan0/TrendRadar`) | **RSSHub / FreshRSS** | **Graphiti** (`getzep/graphiti`) |
|---|---|---|---|---|---|---|
| **开源协议** | 商业友好（洁净室，零 AGPL/GPL 源码污染） | MIT | **AGPL-3.0**（强传染） | **GPL-3.0**（强传染） | MIT / AGPL | Apache-2.0 |
| **第一服务对象** | **AI Agents（多 Bot / 多租户共享中台）** | 个人人类读者（每日简报） | 人类分析员（3D 地球 / 战情大屏） | 人类运营（热搜关键字推送） | 人类 RSS 阅读器 | 开发者底层记忆库 |
| **交互形态** | **纯 Headless**（MCP + HTTP CaaS API，零前端消费壳） | 静态 Markdown / GitHub Pages / 邮件 | Tauri 桌面 + WebGL 地球 + Redis 缓存 | 网页 + 企微/飞书/钉钉推送 | XML Feed / Web UI | Python/图数据库 SDK |
| **能否穿透登录态/反爬站点** | **原生支持**（底层接 `any-use`，AI 探一次路固化零 Token Recipe 定时重放） | 仅公开源 + 第三方付费抓取（Apify） | 仅公开 RSS / 公开 OSINT API | 仅公开榜单接口 | 依赖脆弱 Cookie 路由 | 无采集能力 |
| **存储与数据模型** | **双引擎**：Graphiti 风格双时态图谱 **+** 用户自定义 Schema 落库 | 无状态批处理文件（按天出日报） | Redis 热缓存 + 固定地缘/宏观字段 | 榜单快照 + 关键词命中记录 | 扁平文章列表 | 通用双时态图谱（无采集/清洗） |
| **客观清洗与去重（L2）** | L0 零 Token 过滤 + 72h 跨日事件聚类 + **一手源溯源与二手回声折叠** | URL/主题级当日去重 + LLM 打分 | 信源 Tier 1–4 标注 + 地理聚类 | 标题关键词匹配 | 无 | 仅实体合并 |
| **反茧房与盲区（L4）** | 内置跨阵营桥接分 + 盲区雷达（客观事件属性） | 无（纯按个人 Rubric 过滤，易强化茧房） | 标注官媒/宣传风险标签 | 无 | 无 | 无 |
| **信源自进化（L5）** | 贝叶斯声誉 `Beta(α,β)` + 动态调频 + **7–14 天沙盒滚雪球扩源** | 手动维护 `config.json` | 社区 PR 手动增删清单 | 手动维护 35 个固定平台 | 手动订阅 | 无 |

### 一句话打出三个最直观的区隔
1. **对比 Horizon**：Horizon 是「批处理 AI 日报机」，每天算完发一封 Markdown 就结束，既不沉淀跨周/跨月的双时态事实图谱，也不能自定义业务 Schema（如漏洞表、商品价目表），更抓不了小红书/抖音/Vulbox 等登录态站点；`Stream` 把它升级成**持续运行的双时态知识中台**，同时**直接兼容 Horizon 的源配置**。
2. **对比 WorldMonitor**：WorldMonitor 是「重前端 3D 地缘战情大屏」（且受 AGPL-3.0 协议限制），所有数据结构围绕地缘/航运/宏观固定写死；`Stream` 去掉大屏与领域锁定，**只吸收它经过验证的公开 OSINT / 宏观 / Tier 1–4 新闻源生态（洁净室接口兼容）**，服务任意垂直领域（AI 产业链、量化交易、安全众测、电商选品）。
3. **对比 TrendRadar**：TrendRadar 是「中文热搜关键词推送器」（GPL-3.0），缺乏一手溯源、事实沉淀与登录态深采；`Stream` 可将其覆盖的公开平台热榜作为 L1 信号源之一接入，再经 L2–L5 过滤水帖与二手回声。

---

## 3. 数据源全兼容矩阵（最大程度复用开源生态 + 严守合规红线）

> **开源合规红线（Clean-Room Interop）**：
> - `Thysrael/Horizon`（MIT）可直接兼容其配置格式与源清单规范；
> - `koala73/worldmonitor`（AGPL-3.0）与 `sansan0/TrendRadar`（GPL-3.0）**严禁拷贝一行源码**，仅做**公开数据格式 / 公开 API 端点 / OPML / RSS 列表**的洁净室协议兼容。

所有外部数据源进入 `Stream` 后，在 L1 统一转为标准 **`RawSignal`** 契约，下游 L2–L5 与存储层完全不感知源差异：

| 兼容生态 / 源类型 | 接入方式（Importer / Connector） | 覆盖的典型数据源 | 采集执行通道 |
|---|---|---|---|
| **Horizon 生态** | `stream import horizon <config.json>` | `rss` / `github`（releases & user_events）/ `hackernews` / `reddit` / `telegram` / `twitter` 及 Profile 规则 | 原生 HTTP / RSS Connector |
| **WorldMonitor 公开源生态** | `stream import opml` + 内置公共 OSINT/宏观 Connector 适配器 | Tier 1–4 国际通讯社 RSS、**GDELT**、**USGS**、**FRED / 央行公开数据**、**CoinGecko**、**CelesTrak / ADS-B** 等公开只读端点（自带信源 Tier 与立场元数据） | 原生 HTTP / JSON / RSS Connector |
| **Substack / 播客 / 专栏生态** | 一键订阅 `<domain>/feed` + 播客音频转写门控 | 所有 Substack 专栏（`oneusefulthing`、`interconnects`、`Ahead of AI` 等）、Apple/Spotify 公开播客 RSS | 原生 RSS + 音频转写门控 |
| **RSSHub / 标准 OPML** | 直接挂载 RSSHub 路由或导入任意标准 `.opml` | 数千条开源社区路由与传统博客/期刊 | 原生 HTTP / RSS Connector |
| **TrendRadar 类公开热榜** | 公开热榜 Connector 模板 | 华尔街见闻、财联社、知乎/B站/微博等公开热榜（经 L0/L2 强降噪） | 原生 HTTP Connector |
| **登录态 / 动态页 / 私有站点（独家壁垒）** | **Harvest Recipe（数据化配方）** | 小红书、抖音、微信公众号、雪球、闲鱼、Vulbox 漏洞盒子、企业内网/登录态门户 | **`any-use` 零扩展原生执行**（AI 探路一次 → 零 Token 定时重放） |

### 垂直生产场景：Self-Media Bot (`@capitalgradient`) 的 6 类真实数据源

以下 6 类生产源全部按同一套 L1 `RawSignal` → L3 自定义 Schema 管线接入；内部 DuckDB / 本地分析仓统一视为**可插拔的 `local-duckdb` / `warehouse` 只读 Connector**（通过部署侧连接配置注入，不写死在公开文档或代码中）。

| 生产源家族 | 接入方式 | 覆盖入口与数据 | 对应 Schema | 执行通道 |
|---|---|---|---|---|
| **1. 美股监管与一手披露（Regulatory & Filings）** | 官方公开 API + 可选本地分析 Connector | **SEC EDGAR** 官方 API（`data.sec.gov/api/xbrl/companyfacts`、`submissions`，覆盖 **10-Q / 10-K / 8-K / 12b-25 / 13F-HR / 13D / 13G / Form 4 / Form D / N-PORT**）、**IAPD ADV**；可选插拔的本地/私有 DuckDB 只读分析仓（13F/13D/13G 联合申报人、Form 4、Form D、N-PORT 未上市股权估值、议员 PTR、ARK 持仓变动） | `sec_filing_event` | 原生 HTTP / JSON Connector + 可插拔 `local-duckdb` / `warehouse` Connector |
| **2. 一级市场 VC / 大厂战投组合与增量源（Primary Market Portfolio & Delta）** | 公开结构化 JSON / WP REST API / Sitemap（高优先自动源）+ `any-use` 渲染页 | **NVIDIA NVentures**（`companies.json` + newsroom RSS）、**Microsoft M12**（`wp-json/wp/v2/portfolio`）、**a16z**（`data-companies` / `sitemap_index.xml`）、**Sequoia**（Framer `searchIndex` JSON）、**Founders Fund**（`wp-json/wp/v2/company`）、**Lightspeed**（`company-sitemap.xml`）；以及 **GV / CapitalG / AWS / Meta / SoftBank Vision Fund**（JS 渲染走 `any-use`）/ **Coatue** 等官方组合页与新闻室（周度 `is_first_seen` 增量 diff） | `primary_investment` | 原生 HTTP / JSON / RSS / Sitemap Connector + `any-use` |
| **3. AI 产业链与大厂 IR（Industry, Supply Chain & IR）** | 官方 IR 页面 / 月度披露 / 公开 RSS + `any-use` 兜底 | **OpenAI / Anthropic / NVIDIA IR / TSMC 月度营收与法说会 / Microsoft IR**；**SemiAnalysis / Stratechery / Fabricated Knowledge / Dwarkesh** 逐字稿与 RSS | `industry_supply_signal` | 原生 HTTP / RSS + `any-use` |
| **4. 买方研究与宏观信用（Buy-Side Research & Credit/Macro）** | 公开研究页 / 官方公告 / RSS 聚合 | **Oaktree / Bridgewater / AQR / GMO / BVP** 买方研究；**Federal Reserve / Commerce BIS**、信用评级快讯、**Google News RSS** 兜底 | `macro_credit_doc` / `industry_supply_signal` | 原生 HTTP / RSS + `any-use` |
| **5. X.com 实时社媒、名单监测与自账号同步** | 登录态 Harvest Recipe + 公开辅助 API | 登录态（走 `any-use`）：`x.com/home`（For You / Following）、`x.com/search` 中英文关键词轮巡、重点监控账号 Watchlist、自有账号主页与回复流同步；免登录辅助：`api.fxtwitter.com` 单帖正文/引用与互动指标补全 | `x_social_signal` | **`any-use` 零 Token 定时重放** + 原生 HTTP 辅助 |
| **6. 音视频与口播转写源（Audio / Video Transcripts）** | 公开播客/YouTube RSS + 登录态分享视频 Recipe + 字幕/转写管线 | 公开播客 / YouTube 长访谈（Dwarkesh 等），以及需登录态/去重转写的抖音 / B 站分享视频（走 `any-use` + 字幕/转写管线） | `media_transcript` | 原生 RSS / 音频转写门控 + `any-use` |

### 统一的 L1 `RawSignal` 最小契约
```ts
export interface RawSignal {
  signalId: string;           // 确定性幂等主键（sourceId + canonicalUrl/externalId）
  sourceId: string;           // 注册源标识（如 "@streamapp/vulbox/vulbox-projects" 或 "rss:interconnects"）
  adapter: "rss" | "api" | "horizon" | "osint" | "omni-recipe" | "local-duckdb" | "warehouse";
  title?: string;
  bodyText: string;
  canonicalUrl?: string;
  author?: string;
  publishedAt: string;        // 事件/发布时间（有效时间 t_valid）
  ingestedAt: string;         // 中台采集时间（录入时间 t_ingested）
  credibilityTier?: 1 | 2 | 3 | 4;  // 吸收 WorldMonitor 的信源分层元数据
  campTag?: string;           // 可选阵营/立场标签（供 L4 桥接与盲区计算）
  rawPayload?: Record<string, unknown>; // 保留原始结构化字段，供自定义 Schema 抽取
  targetSchema?: string;      // 指定落库目标："graphiti"（默认）或自定义 Schema ID
}
```

---

## 4. 核心创新：通用双引擎结构化存储（L3）

传统工具把抓回来的数据直接塞进「文章表」或「日报文本」，导致既不能做时序事实推理，也不能支撑交易/漏洞/选品等结构化业务。`Stream` 的 L3 提供**「一源双落 / 按需路由」的双模式存储引擎**：

### 模式 A（默认）：Graphiti 风格双时态知识图谱（面向事实、观点与情报演进）
与我们已在 `StreamLine` / `brain-wiki` 锁定的 `intel_beliefs` 100% 同构，确保零翻译互通：
- **双时间轴**：严格区分 **事件发生时间（`valid_from` / `valid_to`）** 与 **系统录入时间（`recorded_at` / `last_verified_at`）**，支持“回溯某天我们当时知道什么”以及“新事实自动覆盖旧结论”。
- **三元组 + 矛盾作废链**：`Entity —[Relation / Claim]→ Entity`，当 L3 增量判别发现新证据推翻旧信念时，**绝不静默删库**，而是写入 `superseded_by` 并将旧节点标为失效，完整保留证据链。
- **三档遗忘曲线**：
  - `ephemeral`（突发快讯，半衰期 **3 天**）
  - `tactical`（阶段性趋势/财报/版本周期，半衰期 **60 天**）
  - `structural`（长期架构/格局判断，半衰期 **365 天**）
  - 统一激活度衰减阈值：`0.25`（降权归档）/ `0.10`（休眠），彻底杜绝知识库越积越脏。

### 模式 B（按需）：用户自定义 Schema 结构化表（面向垂直业务与精准查询）
用户或任意 Agent 只需注册一份 **JSON Schema**（声明主键、去重键、字段类型、更新策略 `upsert | append | versioned`），`Stream` 在采集后直接做结构化映射与校验落库：
- **安全众测（Bug Hunter）**：`vulbox_project` Schema（项目名、最高奖金、状态、范围、开放时间）→ 按奖金排序与新开项目 diff。
- **投研 / 交易（交易开发 Bot）**：`macro_event` / `filing_signal` Schema（标的、指标值、预期值、发布时间、信源 Tier）。
- **电商 / 竞品监控**：`product_snapshot` Schema（SKU、价格、销量、差评聚类、抓取时间）。
- **通用查询能力**：所有自定义 Schema 自动获得 **SQL/过滤查询 + 变更流订阅（diff since timestamp） + MCP 工具暴露**，无需为每个业务手写一套后端 CRUD。

#### Self-Media Bot (`@capitalgradient`) 生产 Schema 字段示例

```ts
// 1. 美股监管与一手披露：SEC EDGAR / IAPD / 本地分析仓
interface SecFilingEvent {
  event_id: string;                 // 幂等主键（accession / 源内 ID）
  form_type: string;                // 10-Q | 10-K | 8-K | 12b-25 | 13F-HR | 13D | 13G | Form 4 | Form D | N-PORT | ...
  is_amendment: boolean;
  filer_name: string;
  cik: string;
  reporting_persons: string[];
  issuer_name?: string;
  ticker?: string;
  cusip?: string;
  filed_at: string;
  period_end?: string;
  index_url: string;
  amount_usd?: number;
  shares?: number;
  percent_of_class?: number;
  prev_percent?: number;
  is_10b5_1?: boolean;
  non_marketable_equity_usd?: number; // N-PORT 未上市股权估值
  key_facts: string[];
}

// 2. 一级市场 VC / 大厂战投组合：周度 is_first_seen 增量 diff
interface PrimaryInvestment {
  investor_slug: string;
  vehicle: string;                  // NVentures | M12 | a16z | Sequoia | GV | ...
  company_name: string;
  company_domain?: string;
  sector: string;                   // 12 类标准 taxonomy
  round_stage?: string;
  announced_at?: string;
  total_amount_usd?: number;
  equity_amount_usd?: number;
  debt_amount_usd?: number;
  role?: string;
  valuation_usd?: number;
  co_investors: string[];
  source_url: string;
  is_first_seen: boolean;
}

// 3 & 4. AI 产业链 / 大厂 IR / 买方研究与宏观信用
interface IndustrySupplySignal {
  source_domain: string;
  camp_tag: "bigtech_labs" | "primary_vc" | "wallstreet_credit" | "supply_chain";
  pillar_id: string;
  key_metrics: string[];
  credit_signals?: {
    cds_5y_bps?: number;
    debt_issuance_usd?: number;
    collateral_terms?: string;
  };
  outbound_primary_links: string[];
  delta_claims: string[];
}
type MacroCreditDoc = IndustrySupplySignal;

// 5. X.com 登录态监测 + fxtwitter 补全
interface XSocialSignal {
  tweet_id: string;
  tweet_url: string;
  author_handle: string;
  is_verified?: boolean;
  lang?: string;
  created_at_utc: string;
  kind: "post" | "reply" | "quote" | "article";
  text: string;
  quoted_tweet?: Record<string, unknown>;
  media_urls: string[];
  outbound_links: string[];
  metrics: Record<string, number>;  // views / likes / reposts / replies / ...
  discovery_source: string;         // home | search | watchlist | self_account | fxtwitter
}

// 6. 音视频与口播转写
interface MediaTranscript {
  platform: string;                 // youtube | podcast | douyin | bilibili | ...
  video_id: string;
  duration_sec: number;
  transcript: string;
  key_takeaways: string[];
}
```

---

## 5. L1–L5 中台对外接口契约（Headless Only）

`Stream` 不提供给人类刷屏的 Feed UI，只通过 **MCP（stdio / Streamable HTTP）** 与 **REST / Webhook** 对外提供 5 组极简原语：

1. **数据源管理（Sources & Packs）**：
   - `stream_source_import`：一键导入 OPML / Horizon `config.json` / Starter Pack / 自定义 `any-use` Harvest Recipe。
   - `stream_source_health`：查看所有源的贝叶斯声誉 `Beta(α, β)`、当前轮询频率、沙盒候选源与待淘汰源。
2. **Schema 注册（Schemas）**：
   - `stream_schema_register`：注册/更新自定义业务 Schema（或绑定默认 Graphiti 图谱模式）。
3. **结构化检索与图谱查询（Query / CaaS）**：
   - `stream_query_graph`：按实体、时间窗、阵营/盲区过滤、最低激活度查询双时态事实与演化脉络。
   - `stream_query_records`：按自定义 Schema 做精准过滤、排序、增量 diff（`since`）。
4. **事件流订阅（Subscribe / Push）**：
   - `stream_subscribe`：按 Schema / 实体 / 阈值 / 盲区触发推送增量事件给下游 Agent（`StreamLine`、Orca Automations、外部 Webhook）。
5. **反馈回流（Feedback Loop）**：
   - `stream_feedback`：下游 Agent 回传 `engage | save | cite | quick_skip | false_positive`，驱动 L5 贝叶斯声誉与动态调频自进化（中台本身不存个人隐私画像，只消费脱敏质量信号）。

---

## 6. 演进与瘦身路线（严守先脚手架、后中台的节奏）

1. **前置里程碑（当前进行中）**：完成 [`any-use`](https://github.com/JaggerH/any-use) 内置上游引擎收编 + `tab`/`eval`/`upload` 3 原语与安全门禁，打通零扩展 Browser 采集。
2. **Stream M1（去壳 + 切 `any-use`）**：
   - 彻底剥离 `JaggerH/stream` 的 Web 时间线 UI、Tab 界面与旧 Chrome 扩展中继；
   - 将现有 50+ 站点中有价值的核心 Harvest Recipes（如 `vulbox`、抖音、小红书等）的底层 `PageDriver` 切到 `any-use`。
3. **Stream M2（L1 兼容导入器 + L3 双存储引擎）**：
   - 落地 `OPML` / `Horizon config.json` / `WorldMonitor 公开源清单` / `Substack RSS` 导入器；
   - 落地 Graphiti 风格双时态存储 + 用户自定义 JSON Schema 注册与落库引擎。
4. **Stream M3（L2/L4/L5 完整归位与多 Bot 接入）**：
   - 将已在 `StreamLine` 验证通过的 L0–L3 漏斗、反茧房（L4）与信源声誉/沙盒（L5）平滑平移进 `Stream` 中台；
   - 让 `StreamLine`、Orca 自媒体 Bot、交易 Bot、Bug Hunter Bot 全部统一从 `Stream` MCP / CaaS API 消费数据，`StreamLine` 彻底瘦身为纯粹的通用 Personal Agent。
