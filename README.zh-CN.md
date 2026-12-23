# Stream

[English](README.md) | **简体中文**

**Stream —— 面向 AI Agents 的 Headless 数据与知识中台（L1–L5）。**

> *Horizon 给你发日报，WorldMonitor 给你看地缘战情大屏，TrendRadar 给你推热搜；Stream 彻底移除所有给人类刷的时间线、Tab 与监控墙——它是专为 AI Agents 打造的纯 Headless 采集、清洗与结构化知识数据中台。*

Stream 采集公开源与登录态站点，经清洗与一手溯源后，将结构化知识持久化在单文件零外部依赖的 SQLite
数据库（`knowledge.db`）中，通过 MCP、HTTP CaaS API（`/api/v1/*`）或统一的 `stream` CLI 供下游
Agent 检索与订阅。采集路径被固化为可执行 **recipe**——数据而非提示词——定时零 Token 重放。

## 三仓生态架构

| 层次 | 项目 | 职责 |
|---|---|---|
| 设备执行手脚（L0） | **[`any-use`](https://github.com/JaggerH/any-use)** | Browser / Desktop / Android / iOS 原生执行手脚——零配方、零数据 |
| 数据中台（L1–L5） | **`Stream`**（本仓库） | Headless 采集、L0–L2 清洗与一手溯源、L3 双引擎存储（双时态图谱 + 自定义 JSON Schema 表）、L4 带护栏反茧房与盲区雷达、L5 贝叶斯信源声誉与沙盒扩源、签名 Webhook、MCP 与 HTTP CaaS API |
| 消费层 Agent（L6） | **`StreamLine`**、**Orca Bots**、**任意 Agent**（Claude Code / Codex / Cursor / Shell Agent） | 订阅并查询 Stream 的个人 Agent 与垂直 Bot |

```mermaid
flowchart LR
    AU["any-use (L0)\nBrowser / Desktop / Android / iOS"] -->|登录态采集| L1
    subgraph Stream["Stream · Headless 数据中台 (L1–L5)"]
        L1["L1 原始采集\nHorizon / OPML / Substack / OSINT + any-use Recipe"] --> L2["L2 清洗与溯源\nReadability + boilerplate-guard → 一手溯源"] --> L3["L3 双引擎存储 (SQLite)\n双时态图谱 + 自定义 JSON Schema"] --> L4["L4 视角标注\n带护栏桥接 · 盲区雷达"] --> L5["L5 信源进化\nBeta(α,β) 声誉 · 7–14 天沙盒"] --> API["MCP (/api/mcp/v1) · HTTP (/api/v1/*) · Webhooks · CLI"]
    end
    API --> APP["StreamLine · Orca Bots · 任意 Agent (L6)"]
    APP -.->|匿名反馈回流| L5
```

完整架构与 L1–L5 契约见 **[docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md)**。

## 实测基准数据

| 能力模块 | 实测指标 | 说明 |
|---|---|---|
| **正文抽取（M1-A）** | **AEB 181 F1 `0.9517`**（`± 0.0045`），Recall `0.9880`，Precision `0.9179`，中位延迟 **`34.1ms`** | 纯 Node `@mozilla/readability` + `linkedom` + `boilerplate-guard`（0 / 181 误拒；较原 Defuddle 378ms 提速 >10×；支持可选 Python `trafilatura` 后端） |
| **反茧房桥接（M3-A）** | **Community Notes 护栏 Precision `1.00`** | 已声明阵营与桥接对获得跨阵营加权（`1.15×` / `1.35×`）；低样本刷票与未声明开放池保持中性（`1.0×`，零误报） |
| **双引擎知识存储（L3）** | **单文件零依赖 SQLite（`knowledge.db`）** | 双时态信念图谱（`valid_from`/`valid_to`、`recorded_at`、`superseded_by`、遗忘半衰期）+ 自定义 JSON Schema 表 + L5 声誉/沙盒 + 签名 Webhook —— 无需 Neo4j 或外部图数据库集群 |

## 为什么 Stream 不一样

| 维度 | **Stream** | **Horizon** | **WorldMonitor** | **TrendRadar** | **Graphiti** |
|---|---|---|---|---|---|
| **第一服务对象** | **AI Agents**（多 Bot 共享 Headless 中台） | 个人人类读者（每日简报） | 人类分析员（3D 大屏） | 人类运营（热搜推送） | 开发者记忆库 SDK |
| **交互形态** | **纯 Headless** —— MCP（`/api/mcp/v1`）、HTTP（`/api/v1/*`）、签名 Webhook、CLI | 静态 Markdown / Pages / 邮件 | Tauri + WebGL 地球 + Redis | 网页 + 群聊推送 | 仅 SDK |
| **存储运行时** | **零依赖单文件 SQLite**（`knowledge.db`） | 无状态每日文件 | Redis 缓存 + 固定字段 | 快照表 | 需部署 Neo4j / 图库 + Docker |
| **穿透登录态 / 动态页** | **支持** —— `any-use` recipe 定时零 Token 重放 | 公开源 + 付费抓取 | 公开 RSS / OSINT API | 公开榜单接口 | 无 |
| **反茧房（L4）** | 带护栏跨阵营桥接（Precision `1.00`）+ 盲区雷达 | 无 | 官媒标签 | 无 | 无 |
| **信源自进化（L5）** | `Beta(α,β)` 声誉 + 自适应调频 + 7–14 天沙盒扩源 | 手动维护 `config.json` | 社区 PR 增删 | 手动维护平台清单 | 无 |
| **协议姿态** | Apache-2.0 洁净室兼容（零 AGPL/GPL 源码） | MIT | AGPL-3.0（仅协议兼容） | GPL-3.0（仅协议兼容） | Apache-2.0 |

## 快速上手

### 1. 本地初始化并启动（Node 20+）

```bash
npm i -g @streamapp/stream
stream init --preset ai-investing        # 生成 config.yaml、0600 权限 api-token、starter-pack.json 与 MCP 配置片段
stream serve                             # 在 :8900 启动 Headless HTTP CaaS API（/api/v1/*）与 MCP（/api/mcp/v1）
stream doctor                            # 检查 Node 20+、/api/health、knowledge.db、api-token 与 any-use relay
```

`stream init --preset` 内置三套起步预设：`ai-investing`（`ai_investing_signal`）、`osint-core`（`osint_event`）、`security-bounty`（`bounty_program`）。

### 2. 或使用 Docker Compose 一键部署

```bash
export STREAM_API_TOKEN="$(openssl rand -hex 32)"
docker compose up -d
curl -s http://127.0.0.1:8900/api/health
# → {"ok":true,...,"browserBackend":"any-use"}
```

根目录 `docker-compose.yml` 启动单个 Headless 容器，映射 `8900:8900`，绑定 `STREAM_HOST=::`，持久化卷
`stream-data:/data`，透传 `STREAM_API_TOKEN` 与 `ANY_USE_RELAYS`，并内置 `/api/health` 健康检查。

### 3. 接入 AI Agent（MCP + Skills）

**Claude Code**
```bash
# HTTP 中台档（后端常驻时推荐）
claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1

# stdio 转发壳（后端未起时自动拉起；默认连 /api/mcp/v1，遇旧版后端 404 自动降级到 /api/mcp）
claude mcp add stream -- stream mcp

# 安装 Stream Agent Skills 到 ~/.claude/skills/ 与 ~/.agents/skills/
stream skills install
```

**Codex**（`~/.codex/config.toml`）
```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
```

**Cursor**（`.cursor/mcp.json`）/ **Gemini CLI**（`~/.gemini/settings.json`）
```json
{
  "mcpServers": {
    "stream": {
      "url": "http://127.0.0.1:8900/api/mcp/v1"
    }
  }
}
```

- 非本机（非 loopback）访问 HTTP/MCP 端点时需附带 `Authorization: Bearer $STREAM_API_TOKEN`。
- 如需旧版工具面，可运行 `stream mcp --profile legacy`（指向 `/api/mcp`）。

## 统一中台 CLI

以下命令均已内置于 `stream`（源码目录可用 `pnpm stream <cmd>`）：

```bash
# 初始化 config.yaml、0600 权限 api-token 与可选 starter-pack.json
stream init --preset ai-investing [--dir ~/.stream] [--force]

# 启动 Headless 中台服务
stream serve [--port 8900] [--host ::] [--data ~/.stream]

# stdio MCP 转发壳（--profile middleware 默认指向 /api/mcp/v1；--profile legacy 指向 /api/mcp）
stream mcp [--profile middleware|legacy]

# 导入数据源（默认本地离线 dry-run；加 --apply 提交到运行中服务的 POST /api/v1/sources/import）
stream import horizon ./horizon-config.json
stream import horizon ./horizon-config.json --apply
stream import opml ./feeds.opml --apply
stream import substack stratechery --apply
stream import osint --apply

# 一行正文抽取（AEB 181 F1 0.9517，34.1ms 中位耗时，纯 Node）
stream read https://example.com/post --format markdown
stream read https://example.com/post --format json

# Shell 友好的结构化知识查询（零 MCP 配置即可在脚本或任意 Shell Agent 中使用）
stream query graph --entity nvidia --as-of 2026-06-01T00:00:00Z --format markdown
stream query records --schema ai_investing_signal --since 2026-06-01T00:00:00Z --json

# 环境、守护进程、数据库、Token 与 any-use relay 诊断
stream doctor [--json]

# 安装 Stream Skills 到 Claude Code / Codex
stream skills install

# 能力包与动作 Recipe 管理
stream add @streamapp/netdisk
stream remove @streamapp/netdisk
stream update [--yes]
stream restart [--force]
stream recipe run <id> --param key=value --yes
stream recipe contribute <id>
```

## 数据源兼容矩阵

所有数据源在 L1 统一规整为标准 `RawSignal` 契约，L2–L5 与存储层完全不感知源差异：

| 兼容生态 / 源类型 | 接入方式 | 执行路径 |
|---|---|---|
| **Horizon** | `stream import horizon <config.json> --apply` | 原生 HTTP / RSS Connector |
| **OPML 与 RSSHub** | `stream import opml <file.opml> --apply` | 原生 HTTP / RSS Connector |
| **Substack 与播客** | `stream import substack <url-or-slug> --apply` | 原生 RSS + 转写门控 |
| **公开 OSINT / 宏观源**（洁净室） | `stream import osint --apply` | 原生 HTTP / JSON / RSS Connector |
| **SEC EDGAR、VC 组合、IR 与宏观信用** | Mode B Schema + 定时 Connector | 原生 HTTP / JSON + `any-use` 兜底 |
| **登录态 / 动态站点**（X.com、小红书、抖音、公众号、Vulbox、内网门户） | 通过 [`any-use`](https://github.com/JaggerH/any-use) 执行 Harvest Recipe | **`any-use` relay**（`ANY_USE_RELAYS` 或 `~/.config/any-use/relays.json`） |

### 配置 `any-use` 以采集登录态站点

公开源与 `stream read <url>` 无需配置浏览器 relay。需要登录态或动态渲染的站点，通过
[`any-use`](https://github.com/JaggerH/any-use) relay 复用你的浏览器会话（Stream 不自带浏览器，也不保存密码）：

```bash
export ANY_USE_RELAYS='{"default":{"url":"http://127.0.0.1:8766","token":"<relay-token>"}}'
# 或将同结构 JSON 写入 ~/.config/any-use/relays.json
stream doctor   # 验证后端 browserBackend=any-use 与 relay 连通性
```

## 双引擎存储（L3）

两套引擎共驻于单文件 `<dataDir>/knowledge.db`：

- **模式 A（默认）—— 双时态知识图谱（`/api/v1/graph/beliefs`）。** 严格区分有效时间（`valid_from` / `valid_to`）与录入时间（`recorded_at` / `last_verified_at`），以 `superseded_by` 保留矛盾替换链，并应用三档遗忘半衰期（`ephemeral` 3 天、`tactical` 60 天、`structural` 365 天）。
- **模式 B（按需）—— 用户自定义 JSON Schema 表（`/api/v1/schemas`、`/api/v1/schemas/:id/records`）。** 注册 Schema（`primaryKey`、`dedupKey`、`updatePolicy: upsert | append | versioned`、`jsonSchema`）后，自动获得严格校验、`--since` 增量 diff、签名 Webhook 推送及 MCP/CLI 查询。

## 从源码运行

需要 **Node 20+** 与 **pnpm 10+**：

```bash
git clone https://github.com/JaggerH/stream.git && cd stream
pnpm install
pnpm stream init --preset ai-investing --dir ./data
pnpm typecheck && pnpm test
pnpm stream serve --data ./data
pnpm stream doctor --data ./data
```

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/design/stream-data-middleware.md](docs/design/stream-data-middleware.md) | Headless 数据中台设计（L1–L5）与路线图 |
| [cli/README.zh-CN.md](cli/README.zh-CN.md) | 完整 CLI 使用指南（随 npm 包发布） |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 内部域模型、调度、存储与库嵌入 API |
| [docs/API.md](docs/API.md) | HTTP CaaS API 文档（`/api/v1/*`、Webhook、访问控制） |
| [docs/PACKAGE.md](docs/PACKAGE.md) | 编写能力包与 Harvest Recipe |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 源码开发与日常运维 |

## 许可

[Apache License 2.0](LICENSE)。所有数据均保存在你自己的基础设施上。
