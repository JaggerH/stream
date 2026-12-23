# Stream (`@streamapp/stream`)

[English](https://github.com/JaggerH/stream/blob/main/cli/README.md) | **简体中文**

**Stream —— 面向 AI Agents 的 Headless 数据中台（L1–L5）。**

Stream 采集公开源与登录态站点，完成正文抽取与去噪（`AEB 181 F1 0.9517`，中位耗时 `34.1ms`），并将
结构化知识持久化在单文件零外部依赖的 SQLite（`knowledge.db`）中——双时态信念图谱 + 自定义 JSON
Schema 表 + 带护栏 L4 反茧房（`Community Notes Precision 1.00`）+ L5 贝叶斯信源声誉——统一经
MCP（`/api/mcp/v1`）、HTTP CaaS API（`/api/v1/*`）、签名 Webhook 与 `stream` CLI 暴露给下游 Agent。

- **L0 设备执行**：[`any-use`](https://github.com/JaggerH/any-use)（Browser / Desktop / Android / iOS 登录态采集手脚）
- **L1–L5 数据中台**：`Stream`（本包 —— 纯 Headless，无消费级 Web UI）
- **L6 消费层 Agent**：`StreamLine`、Orca Bots、Claude Code、Codex、Cursor 或任意 Shell Agent

---

## 安装与快速上手

需要 **Node 20+**（`node -v`）。无需 Neo4j 或外部图数据库，无需编译器。

```bash
npm i -g @streamapp/stream
stream init --preset ai-investing        # 生成 config.yaml、0600 权限 api-token、starter-pack.json 与 MCP 配置片段
stream serve                             # 在 :8900 启动 Headless HTTP（/api/v1/*）与 MCP（/api/mcp/v1）
stream doctor                            # 检查 Node 20+、/api/health、knowledge.db、api-token 与 any-use relay
```

或在[源码仓库](https://github.com/JaggerH/stream)下用 Docker Compose 启动：

```bash
export STREAM_API_TOKEN="$(openssl rand -hex 32)"
docker compose up -d
```

**已经在用 Claude Code / Codex？** 把下面这段提示词直接贴给它：

```text
Install Stream with `npm i -g @streamapp/stream`, run `stream init --preset ai-investing`, start it
with `stream serve`, verify `stream doctor` passes (`/api/health` returns ok:true and
browserBackend:"any-use"), connect MCP via
`claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1` (or `stream mcp` over stdio),
and run `stream skills install`.
```

---

## CLI 命令总览

```text
stream init [--preset ai-investing|osint-core|security-bounty] [--dir <path>] [--force]
stream serve [--port <n>] [--host <addr>] [--data <dir>]
stream mcp [--profile middleware|legacy]
stream import <horizon|opml|substack|osint> [fileOrSlug] [--apply] [--url <baseUrl>] [--token <tok>] [--json]
stream read <url> [--format markdown|json]
stream query <graph|records> [options] [--url <baseUrl>] [--token <tok>] [--json]
stream doctor [--url <baseUrl>] [--token <tok>] [--json]
stream skills install [--url <baseUrl>] [--token <tok>] [--hosts claude-code,codex] [--json]
stream add <包名>[@<版本>] [--restart|--no-restart]
stream remove <包名> [--restart|--no-restart]
stream update [<包名>…] [--yes] [--restart|--no-restart]
stream restart [--force]
stream recipe run <id> [--param k=v]… [--yes] [--json]
stream recipe contribute <id> [--step <label> | --area <名字>]
stream cdp-bind --server <url> --state <file> [--cdp <url>]
```

- 裸命令 `stream` 等同于 `stream serve`。
- 所有可写状态保存在 `--data` 目录（默认 `~/.stream`：`config.yaml`、`api-token`、`knowledge.db`、`data/items.db`、`recipes/`、`skills/`）。删掉它即重置；卸载为删除该目录 + `npm rm -g @streamapp/stream`。

---

## 分步验证

每一步都按副作用核验，不要靠“看起来好了”判断：

### 1. 初始化并核验服务健康状态

```bash
stream init --preset ai-investing
stream serve
stream doctor
```

手工核验：

```bash
curl -s 127.0.0.1:8900/api/health
# → {"ok":true,...,"browserBackend":"any-use"}
```

### 2. 配置 `any-use` relay（仅登录态 / 动态渲染站点需要）

公开源与 `stream read <url>` 开箱即用，无需配置浏览器 relay。需要登录态的站点（X.com、小红书、抖音、
微信公众号、Vulbox 等）通过 [`any-use`](https://github.com/JaggerH/any-use) relay 复用你的浏览器会话（Stream 不自带浏览器，也不保存密码）：

```bash
export ANY_USE_RELAYS='{"default":{"url":"http://127.0.0.1:8766","token":"<relay-token>"}}'
# 或将同结构 JSON 写入 ~/.config/any-use/relays.json
# （同时兼容回退旧的 OMNI_USE_* 环境变量与 ~/.config/omni-use/relays.json）
stream doctor
```

### 3. 导入数据源或订阅定时流

支持导入 Horizon、OPML、Substack 或内置 OSINT 预设（默认本地离线 dry-run；加 `--apply` 提交至 `POST /api/v1/sources/import`）：

```bash
stream import horizon ./horizon-config.json --apply
stream import opml ./feeds.opml --apply
stream import substack stratechery --apply
stream import osint --apply
```

通过 HTTP 建定时流时，**必须在创建请求里直接带上 `channel_id`**（不属于任何频道的流只在本次会话生效，重启后会消失）：

```bash
curl -s -X POST 127.0.0.1:8900/api/streams -H 'content-type: application/json' -d '{
  "id": "my-feed",
  "label": "我的订阅",
  "strategy": "fanout",
  "cadence_seconds": 3600,
  "options": {},
  "channel_id": "default-timeline",
  "members": [{ "plugin": "rsshub", "source": "<source-id>", "params": {} }]
}'
curl -s -X POST 127.0.0.1:8900/api/streams/my-feed/refresh   # → {"fetched":...,"written":...}
```

### 4. 在命令行抽取正文与查询结构化知识

```bash
# 一行正文抽取（Readability + boilerplate-guard）
stream read https://example.com/article --format markdown

# 查询模式 A 双时态信念图谱（GET /api/v1/graph/beliefs）
stream query graph --entity nvidia --as-of 2026-06-01T00:00:00Z --format markdown

# 查询模式 B 自定义 JSON Schema 记录（GET /api/v1/schemas/:id/records）
stream query records --schema ai_investing_signal --since 2026-06-01T00:00:00Z --json
```

### 5. 接入 MCP 并安装 Agent Skills

**HTTP MCP（后端常驻时推荐）：**

```bash
claude mcp add --transport http stream http://127.0.0.1:8900/api/mcp/v1
```

**stdio MCP 转发壳（后端未起时自动拉起）：**

```bash
claude mcp add stream -- stream mcp                   # 默认 middleware 档（/api/mcp/v1，404 自动降级 /api/mcp）
claude mcp add stream -- stream mcp --profile legacy  # 显式使用 legacy 档（/api/mcp）
```

**Codex**（`~/.codex/config.toml`）：

```toml
[mcp_servers.stream]
command = "stream"
args = ["mcp"]
```

**将 Stream Skills 安装进 Claude Code（`~/.claude/skills/`）与 Codex（`~/.agents/skills/`）：**

```bash
stream skills install
curl -s 127.0.0.1:8900/api/skills   # 核验 hosts[].landings[].mode
```

### 6. 运行动作 Recipe 与管理能力包

```bash
stream add @streamapp/netdisk
stream update --yes --restart
stream recipe run <recipe-id> --param key=value        # 仅预览会做什么（退出码 2）
stream recipe run <recipe-id> --param key=value --yes  # 真正执行并输出回执
```

---

## 排查速查表

| 问题 | 命令 | 正常的绿灯样子 |
|---|---|---|
| 一键环境自检 | `stream doctor` | 退出码 0（`node_version`、`daemon_health`、`knowledge_db`、`api_token`、`any_use_relay`） |
| 后端活着吗 | `curl -s 127.0.0.1:8900/api/health` | `{"ok":true,...,"browserBackend":"any-use"}` |
| 流真采到东西了吗 | `curl -s -X POST 127.0.0.1:8900/api/streams/<id>/refresh` | `fetched > 0` 且 `written > 0` |
| 转换能力可用吗 | `curl -s 127.0.0.1:8900/api/conversion-kinds` | 对应 `available` / `branches.*` 为 `true` |
| Agent Skills 装好了吗 | `curl -s 127.0.0.1:8900/api/skills` | `hosts[].landings[].mode` 为 `"link"`（或 `"copy"`） |

完整仓库与 API 文档：<https://github.com/JaggerH/stream>。

Apache-2.0 · 所有数据均保存在本机。
