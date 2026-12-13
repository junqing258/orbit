# Orbit 技术架构（TypeScript 后端）

| 项目 | 内容 |
|---|---|
| 项目名称 | Orbit (Agent Desktop) |
| 文档版本 | V0.2 |
| 技术栈 | Electron 45 + TypeScript 后端 + React 19 + SQLite（`node:sqlite`） |
| 关联文档 | `docs/prd.md`、`docs/packaging.md` |

> **2026-12-13 更新**：Rust daemon、Cargo workspace 与 Tauri 宿主已移除。桌面启动、
> 浏览器开发、测试和安装包全部使用仓库内的 TypeScript 后端和 Node mock Codex。
> 历史迁移计划保留在 `docs/superpowers/plans/`，不再描述当前生效的步骤。

---

## 1. 架构总览

```mermaid
flowchart TB
    subgraph Renderer["React renderer (Vite / dist)"]
        UI["三栏工作台 · 会话 · Diff · 静态预览 · Bot 设置"]
        Client["src/lib/ipc/client.ts"]
    end
    subgraph Host["Electron host"]
        Preload["preload.cjs：传输与原生桥"]
        Main["electron/main.ts · app.ts"]
        Supervisor["supervisor.ts：后端生命周期"]
        Transport["daemon.ts：HTTP + WebSocket 传输"]
    end
    subgraph Backend["TypeScript backend (backend/)"]
        Entry["entry.ts"]
        Http["transport.ts：POST /rpc · GET /events"]
        Dispatch["commands.ts：统一命令分发"]
        Agent["agent-service.ts · codex/"]
        Store["storage/：SQLite · 锁 · 凭据"]
        Providers["providers/"]
        Workspace["workspace/：Git · 文件 · 搜索"]
        Static["static/：预览服务"]
        Bot["bot/：微信 · MCP 工具 · 回执"]
    end
    UI --> Client
    Client -->|"Electron preload IPC"| Preload
    Client -->|"浏览器直连 loopback"| Http
    Preload --> Main
    Main --> Transport
    Supervisor -->|"spawn ELECTRON_RUN_AS_NODE"| Entry
    Transport --> Http
    Http --> Dispatch
    Dispatch --> Agent
    Dispatch --> Store
    Dispatch --> Providers
    Dispatch --> Workspace
    Dispatch --> Static
    Dispatch --> Bot
    Agent -->|"stdio JSON-RPC"| Codex["codex app-server"]
```

### 设计原则

1. **界面与业务解耦**：renderer 只通过 `POST /rpc` 和 WebSocket `/events` 访问业务；
   原生对话框、文件打开、剪贴板路径由 Electron preload 提供。
2. **进程边界清晰**：主进程只持有连接、令牌与窗口生命周期；TypeScript 后端作为独立进程
   运行，崩溃与重启不阻塞窗口，数据目录锁保证同一时刻只有一个写者。
3. **供应商隔离**：每个供应商配置快照对应独立 `codex app-server` 子进程；配置变更生成新
   runtime，不打断正在执行的轮次。
4. **同协议双模式**：Electron 桌面通过 main 持有的 loopback 连接，浏览器开发与 E2E 直接
   连接同一后端协议；发布版不暴露测试路由。
5. **无 Rust 构建**：所有生产、开发、测试和打包步骤只需要 Node/pnpm、Electron、Swift
   （仅 macOS 原生 helper）和系统 Git/Codex CLI。

---

## 2. 仓库结构

```
backend/                  # TypeScript 业务后端
├── entry.ts              # CLI、桌面 sidecar、独立服务入口
├── transport.ts          # HTTP / WebSocket / 测试路由
├── commands.ts           # 全部 RPC 命令与参数校验
├── state.ts              # AppState、RuntimePool、内部事件总线
├── events.ts             # Codex 事件桥、24ms 流式合帧
├── agent-service.ts      # 轮次编排、分支、审批
├── codex/                # app-server 适配、检测、诊断、模型目录
├── providers/            # CC Switch 读取、连接测试、监听
├── storage/              # SQLite、迁移、锁、凭据
├── workspace/            # Git、结构化 diff、文件动作、搜索
├── static/               # 静态预览服务与站点目录
└── bot/                  # 微信 iLink、会话工具 MCP、任务回执
electron/                 # 主进程、preload、supervisor、测试控制
src/                      # React 19 工作台
e2e/                      # 浏览器端到端测试（真实后端）
e2e-desktop/              # Electron 端到端测试
testkit/mock-codex.mjs    # 确定性 Codex app-server mock
native/macos/             # Keychain 与 flock helper（Swift）
scripts/                  # 开发、构建、签名与验证脚本
assets/icons/             # 应用与 DMG 图标
```

---

## 3. 后端进程生命周期

### 桌面模式（sidecar）

1. Electron main 的 `DaemonSupervisor` 用 `process.execPath` +
   `ELECTRON_RUN_AS_NODE=1` 启动 `dist-electron/backend.cjs`（安装包中位于
   `Contents/Resources/backend.cjs`）。
2. 父进程向 stdin 写入 `{ version: 1, token }`；令牌只经 stdin 传递。
3. 后端强制随机端口、空 Origin 白名单、关闭 `/test/*`，并获取数据目录 `flock`。
4. 后端在 stdout 打印 `{"type":"ready","version":1,"url":...}`；main 校验 loopback 后
   建立共享 HTTP/WebSocket 连接。
5. 父进程关闭 stdin、SIGTERM/SIGINT 或子进程崩溃都会释放锁并清理 Codex、Bot、静态服务。
   意外退出后 supervisor 自动重启一次；再次退出等待用户显式重试。

### 独立模式

`node dist-electron/backend.cjs --port <端口> --token <令牌>
--allow-origin <来源> [--data-dir <目录>] [--test-api]` 用于浏览器开发与 E2E。
未提供令牌时随机生成并打印一次；E2E 通过 `--test-api` 获得事件注入、命令记录和种子数据。

---

## 4. 传输契约

- `POST /rpc`：`{ cmd, args }` → `{ ok: true, data }` 或 `{ ok: false, error }`；
  未知命令返回 `未知命令: <cmd>`。
- `GET /events`：WebSocket。首帧必须在 5 秒内发送 `{ token }`；随后服务端发送
  `stream:ready`（当前序号），每条消息为 `{ event, payload, seq }`。拥塞时发送
  `stream:lagged`，客户端重新拉取持久状态。
- Host 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`；Origin 只允许配置的开发来源；
  HTTP 请求（除 OPTIONS 与 `/events`）要求 `Authorization: Bearer <token>`。
- CORS 响应只回显已允许的 Origin，并设置 `Vary: Origin`。

事件名与负载保持既有契约：`agent:stream_batch`、`agent:item_upsert`、
`agent:approval_requested`、`agent:approval_resolved`、`agent:token_usage_updated`、
`task:status_changed`、`runtime:status_changed`、`session:*`、`provider:config_refreshed`、
`static_server:status_changed`、`diff:task_files_updated`、`bot:*`。

---

## 5. 数据与凭据

- 默认数据库：macOS `~/Library/Application Support/Orbit/orbit.db`（WAL）。
- 迁移 1–5 与旧 Rust 版本逐字等价，保证双向可读：工作区、供应商、会话、任务、消息缓存、
  任务文件变更、设置、会话标题来源、Bot 渠道/绑定/日志、任务会话关系。
- 数据目录锁：`orbit.lock`。发布版通过 Swift helper 持有 `flock`，与旧 Rust
  `try_lock_exclusive()` 互斥；helper 缺失时回退到 PID 文件（仅开发兜底）。
- 凭据：服务名 `com.orbit.desktop`，账号为 `orbit:provider:<id>` 或
  `orbit:bot:<channel>:token`。发布版通过签名 Swift helper 读写 Keychain，秘密只走 stdin
  管道；开发实例可使用 `--fallback-credentials` 的 0600 文件。

---

## 6. 主要业务流

- **会话与历史**：会话创建、标题回填、归档/删除、历史分页、分支（`session_fork`）
  只在所选轮次处复制历史，并保留原生 turn ID 供再次分支。
- **轮次编排**：`agent_send_turn` 解析供应商快照，复用或启动 runtime，创建/恢复原生线程，
  配置 MCP 会话工具，写入 task 与用户消息，随后流式落库助手项、审批、token 用量与任务状态。
- **审批**：服务端请求携带 `id + method`，后端生成 `approvalId` 并保留原始 RPC id；
  审批结果通过同一 runtime 回写。断线可通过 `approval_list_pending` 恢复。
- **Provider**：CC Switch 只读读取 `~/.cc-switch/cc-switch.db` 或 `config.json`；
  配置版本由 base URL、模型、Key 和模型窗口元数据哈希得出，用于 runtime 隔离。
- **工作区**：Git status、HEAD 内容对比、结构化 hunk、路径解析、另存为、文件搜索、
  `.codex/prompts` 与 skills 发现。
- **静态预览**：内置 HTTP 服务支持目录索引、307 重定向、隐藏/穿越/symlink 拦截、
  端口回退、LAN 候选探测和站点发布/删除。
- **Bot**：微信 iLink 扫码、长轮询、白名单、会话绑定、命令、审批桥接、队列、
  MCP 会话工具（列表/创建/切换/删除/模型/派发/发消息/停止/审批）和任务结果回执。

---

## 7. 测试

| 层次 | 命令 | 范围 |
|---|---|---|
| 前端单元/组件 | `pnpm test` | stores、组件、IPC 客户端 |
| 后端单元/集成 | `pnpm test:backend` | SQLite、迁移、锁、凭据、Codex mock、Git、静态服务、RPC/WS |
| Electron 单元 | `pnpm test:electron:unit` | supervisor、transport、native、URL 策略 |
| 浏览器 E2E | `pnpm test:e2e` | 真实后端 + Node mock Codex + Vite |
| 桌面 E2E | `pnpm test:e2e:electron` | 真实 Electron 主进程、sidecar、重启与崩溃 |

`pnpm test:all` 覆盖上述全部层次。
