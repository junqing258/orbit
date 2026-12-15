# Orbit 技术架构（TypeScript 后端）

| 项目 | 内容 |
|---|---|
| 项目名称 | Orbit (Agent Desktop) |
| 文档版本 | V0.3（独立 Agent 内核） |
| 技术栈 | Electron 45 + TypeScript 后端 + React 19 + SQLite（`node:sqlite`） |
| 关联文档 | `docs/superpowers/plans/prd.md`、`docs/superpowers/plans/independent-kernel-plan.md` |

> **2026-12-15 更新**：已移除旧 Codex app-server 引擎兼容层，所有会话统一由内置
> 独立 Agent 内核执行，不依赖外部 CLI。桌面启动、浏览器开发、测试和安装包全部使用
> 仓库内的 TypeScript 后端与 `testkit/mock-llm-server.ts`。历史计划保留在
> `docs/superpowers/plans/`。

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
        Agent["agent-service.ts：轮次编排 · 分支 · 审批"]
        Kernel["kernel/：独立 Agent 内核 · 多协议 · 工具/沙箱 · 压缩/Fork"]
        Store["storage/：SQLite · 锁 · 凭据"]
        Providers["providers/"]
        Workspace["workspace/：Git · 文件 · 搜索"]
        Static["static/：预览服务"]
        Bot["bot/：SessionToolService · 回执"]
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
    Agent --> Kernel
    Kernel -->|"HTTPS SSE（Responses / Chat / Anthropic）"| LLM["OpenAI / Anthropic / DeepSeek / Kimi / 本地网关"]
```

### 设计原则

1. **界面与业务解耦**：renderer 只通过 `POST /rpc` 和 WebSocket `/events` 访问业务；
   原生对话框、文件打开、剪贴板路径由 Electron preload 提供。
2. **进程边界清晰**：主进程只持有连接、令牌与窗口生命周期；TypeScript 后端作为独立进程
   运行，崩溃与重启不阻塞窗口，数据目录锁保证同一时刻只有一个写者。
3. **供应商隔离**：内核 runtime 为进程内逻辑 Runtime（`processId: null`），按
   `(providerId, configVersion)` 隔离配置快照；配置变更生成新 runtime，不打断正在执行的
   轮次。独立内核必须选择已配置 API 的供应商，不提供 CLI 默认环境。
4. **同协议双模式**：Electron 桌面通过 main 持有的 loopback 连接，浏览器开发与 E2E 直接
   连接同一后端协议；发布版不暴露测试路由。
5. **零外部依赖**：所有生产、开发、测试和打包步骤只需要 Node/pnpm、Electron、Swift
   （仅 macOS 原生 helper）和系统 Git，不依赖 Codex 或其他外部 CLI。

---

## 2. 仓库结构

```
backend/                  # TypeScript 业务后端
├── entry.ts              # CLI、桌面 sidecar、独立服务入口
├── transport.ts          # HTTP / WebSocket / 测试路由
├── commands.ts           # 全部 RPC 命令与参数校验
├── state.ts              # AppState、RuntimePool、内部事件总线
├── events.ts             # 内核事件桥、24ms 流式合帧
├── agent-service.ts      # 轮次编排、分支、审批
├── kernel/               # 独立内核：接口、Provider、Loop、Transcript、工具/沙箱、压缩、Trace
├── providers/            # CC Switch 只读读取（Codex / Claude Code）、连接测试、监听
├── storage/              # SQLite、迁移、锁、凭据
├── workspace/            # Git、结构化 diff、文件动作、搜索
├── static/               # 静态预览服务与站点目录
└── bot/                  # 微信 iLink、SessionToolService、任务回执
electron/                 # 主进程、preload、supervisor、测试控制
src/                      # React 19 工作台
e2e/                      # 浏览器端到端测试（真实后端 + mock LLM）
e2e-desktop/              # Electron 端到端测试
testkit/mock-llm-server.ts # 可编程三协议 SSE mock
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
5. 父进程关闭 stdin、SIGTERM/SIGINT 或子进程崩溃都会释放锁并清理内核运行、Bot、静态服务。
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

## 4.1 独立 Agent 内核（Orbit 引擎）

独立内核位于 `backend/kernel/`，是纯 TypeScript、进程内的 Agent 执行层，参考 FreeHand
的极简单循环设计，不依赖外部 CLI。

### 模块

| 文件 | 职责 |
|---|---|
| `interface.ts` / `errors.ts` | `AgentKernel` 统一契约、`AgentEvent`、`MissingSessionError` 等类型化错误 |
| `adapter.ts` | `OrbitKernelAdapter`：逻辑 Runtime、会话映射、Fork、事件翻译、route 诊断 |
| `loop.ts` | 单会话 ReAct 循环：流式输出、双层重试、空回复重试、取消、进度提醒、自愈、事件映射 |
| `providers/*.ts` | Responses / Chat Completions / Anthropic 原生协议、SSE 解析、跨协议 `convert`、`StallWatch` |
| `transport.ts` | 统一 HTTP(S) 传输：显式代理 > 环境代理 > macOS 系统代理 > 直连、`NO_PROXY`、自定义 CA、重定向脱敏、超时/取消 |
| `retry.ts` / `pricing.ts` | 错误分类、可读错误提示；内置上下文窗口与费用表 |
| `transcript.ts` | 私有 `transcript.json` 原子写入、SHA 冲突检测、`last_good`、不可变 generation 归档、按轮次 Fork |
| `compaction.ts` | 阈值/溢出滚动摘要、合法切分点、归档旧历史 |
| `context.ts` | 系统提示、首轮 `<context>`（环境、AGENTS.md/CLAUDE.md、Skills）、附件（图片 data URL） |
| `tools/*.ts` | `bash` 进程组执行、macOS `sandbox-exec` 沙箱、`shellenv` 过滤、`ApprovalGate`、ToolRegistry（bash + 进程内 `orbit_*`） |
| `catalog.ts` / `oneshot.ts` | 多协议模型目录与连接探测；无工具单次调用（下一步建议） |
| `trace.ts` | 私有请求/响应/编辑轨迹（`traces/<sessionId>/`，0600 文件） |

### 协议与认证

- Provider 显式配置 `apiFormat`：`openai-responses`（旧记录默认）、`openai-chat`、`anthropic`；
  独立于供应商配置。`authMode` 区分 `bearer` 与 `x-api-key`（Anthropic 默认 `x-api-key`）。
- CC Switch 同步 `app_type = codex` 与 `app_type = claude`（Claude Code）的供应商配置，
  其它应用类型（Pi、OpenCode、Claude Desktop 等）默认忽略。Codex TOML 的
  `wire_api = "responses"` 映射为 `openai-responses`，`wire_api = "chat"` 映射为
  `openai-chat`，缺失时按 `openai-responses` 处理；OpenAI 官方 Codex 供应商没有
  `modelCatalog` 时，从 `$CODEX_HOME/models_cache.json`（默认 `~/.codex/models_cache.json`）
  读取可见模型，按 `priority` 排序并映射显示名、推理档位与上下文窗口。Claude Code
  供应商映射为 `anthropic` 协议，认证方式区分 `ANTHROPIC_API_KEY`（`x-api-key`）与
  `ANTHROPIC_AUTH_TOKEN`（`bearer`），并从 `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL`
  与 `CLAUDE_CODE_SUBAGENT_MODEL` 汇总去重模型列表及其显示名；模型名中的 `[1M]`/`[1m]`
  上下文后缀会解析为 1M 上下文窗口并在请求时剥离（官方 `claude-*` 模型附加
  `context-1m-2025-08-07` beta 头）。
- 会话中途切换协议（如 GPT → Claude → DeepSeek）时，`switchApi` 把当前 transcript 归档为
  旧 generation 并转换为目标协议原生格式，丢弃不可迁移的加密推理块。
- 请求实现基于 Node 原生 HTTP(S)，不依赖 LLM SDK；Anthropic 的 SSE 状态机、thinking
  signature 保真、cache_control 4 断点、tool_result 合并与原生物化图片均在 TS 中实现。
- `provider_test` 使用协议专属最小探测（先 `GET /models`，不支持时回退最小 completion）；
  `provider_list_models` 合并已配置目录与远端模型；`session_suggest_next_step` 使用无工具
  单次调用。平台沙箱与工具能力由 `kernel_capabilities` 查询。

### 会话存储与生命周期

`<dataDir>/sessions/<sessionId>/`：

```
transcript.json                  # 内核私有上下文（不宣传可编辑，SHA 被外部修改时停止提交）
config.json                      # 会话级 providerFormat/model/审批/沙箱快照
.state/meta.json                 # turn 计数、token/费用、generation 清单、taskId→边界
.state/transcript.last_good.json # 上次被 API 接受的快照
.state/generations/<n>.json      # 不可变、带 SHA 校验的上下文 generation 归档
.state/children/<pid>.json       # 受控子进程所有权记录（崩溃恢复校验启动时间后清理）
log/journal.jsonl                # 结构化审计日志
log/outputs/                     # 完整 bash 输出与 compaction 归档
traces/<sessionId>/              # 隔离于模型工作区的原始请求/响应追踪
```

- Orbit 引擎使用 `nativeSessionId = sessionId`、`nativeTurnId = taskId` 恒等映射。
  `sendTurn` 注册任务、取消控制器与后台循环后立即返回；终态只发出一次，完成/中断竞态
  由先提交者获胜。
- 中断会取消 HTTP 连接、终止 shell 进程组、拒绝待审批请求、补齐 `[interrupted]` 工具
  结果并持久化，再发出唯一 `interrupted` 终态。`stop(runtimeId)` 停止接单、取消并等待
  循环退出（有界 3 秒）、清理审批后发出 `runtime_status_changed`。
- 重启时 `recoverInactiveSessions` 清理运行中任务；恢复会话前执行 `pairCalls` 修复未闭合
  工具调用；删除会话写入 tombstone 并在删除/启动时重试清理会话目录与 trace。
- Fork：每轮记录 `generation + endIndex` 边界；Fork 从当前或归档 generation 切片并写入
  临时目录 + manifest，随后 DB 插入会话/历史并提交 operation journal；启动时对账孤儿
  目录与 pending 操作。旧 generation 缺失或校验失败时明确报错，不近似截断。Fork 不复制
  凭据、运行中任务或审批许可。
- 历史 `sessions.engine` 列在旧数据库中保留但不再参与路由；所有会话统一由内置内核执行。

### 安全与工具执行

- 首期内核只启用 macOS（`kernel_capabilities` 在其他平台报告不可用原因）。
- `workspace-write` / `read-only` 使用 macOS seatbelt (`sandbox-exec`) 做 OS 级隔离：
  `workspace-write` 仅允许可写根目录与 `/tmp`，默认禁止网络；`read-only` 禁止写入；
  Orbit 数据目录被拒绝写入（若 Bot 工作区位于数据目录内则单独重新放行）。沙箱不可用时
  拒绝受限模式，绝不静默退化为全权限；`danger-full-access` 需显式配置。
- 审批采用“沙箱内执行 + 越权升级审批”：`never` 不解除沙箱；`on-request` 允许工作区内
  构建/写入，越权（网络、外部写入、危险命令）才挂起审批；`untrusted` 仅白名单只读命令
  自动放行。审批 payload 固定 `kind=commandExecution`，`detail` 含
  `command/cwd/reason/requestedPermissions`；`accept_for_session` 仅授权该次请求的能力
  范围（网络/工作区写/写根目录），不按命令前缀，不跨 Fork/迁移继承。
- `bash` 以独立进程组执行（`bash -lc`），默认超时 120 秒、上限 600 秒；实时流式输出
  UI 展示上限 20,000 字符，完整输出落盘，模型结果按 40,000 字符中部截断；二进制输出转
  摘要。默认环境变量策略过滤含 `KEY/SECRET/TOKEN/PASSWORD/CREDENTIAL/AUTH` 的变量；
  合并可信 `staticContext.envOverrides` 后才执行过滤。
- `orbit_*` 工具在进程内直连 `SessionToolService`，不走 HTTP MCP。`orbit_approve/deny`
  仅允许可信协调者处理授权范围内其他会话的审批，禁止模型批准自己的会话。

### 工具执行差异

- 内置工具为 `bash`、可选的 `web_search`（及 `orbit_*` 协同工具），不提供独立
  `fileChange` 结构化卡片与多 agent 工具；Diff 面板继续基于 Git 工作区状态驱动。
- `web_search` 默认关闭，在设置中启用并配置搜索 API Key 后才注册给模型；支持 Tavily
  （`https://api.tavily.com/search`）与 DeepSeek（`https://api.deepseek.com/v1/tools/search`）。
  Key 保存在系统凭据存储（`orbit:websearch:<provider>`），不写入 settings；DeepSeek 未保存
  专用 Key 时复用已配置的 `api.deepseek.com` 供应商 Key，但自定义搜索 endpoint 指向其他主机时
  绝不复用。搜索请求由内核后端复用 `transportRequest` 发出（遵循代理/CA 配置），不依赖也不
  开放 bash 沙箱网络，仅在 `reportOnly` 汇报轮次隐藏；返回归一化
  `{ title, url, snippet }` 并限制结果数与输出长度（DeepSeek 的 query 限 128 字符、count 限
  1–50，本项目统一上限 10），活动记录为 `webSearch` item，结果按不可信数据处理。
- 模型标题更新暂不发出；`session_title_updated` 类型保持兼容，标题使用 DB 自动生成。

---

## 5. 数据与凭据

- 默认数据库：macOS `~/Library/Application Support/Orbit/orbit.db`（WAL）。
- 迁移 1–5 与旧 Rust 版本逐字等价；迁移 6–8 增加 Bot 归属/访问/路由；迁移 9 新增
  `session_operations` 操作日志表并保留旧 `sessions.engine` 列以兼容既有数据库。
- 供应商扩展字段（`apiFormat`、`authMode`、`headers`、`requestExtra`、`models`）存入既有
  `providers.extra_json`，不破坏旧表结构。
- 独立内核数据：`sessions/<id>/`、`traces/<id>/`，文件 0600、目录 0700。
- 数据目录锁：`orbit.lock`。发布版通过 Swift helper 持有 `flock`，与旧 Rust
  `try_lock_exclusive()` 互斥；helper 缺失时回退到 PID 文件（仅开发兜底）。
- 凭据：服务名 `com.orbit.desktop`，账号为 `orbit:provider:<id>` 或
  `orbit:bot:<channel>:token`。发布版通过签名 Swift helper 读写 Keychain，秘密只走 stdin
  管道；开发实例可使用 `--fallback-credentials` 的 0600 文件。

---

## 6. 主要业务流

- **会话与历史**：会话创建、标题回填、归档/删除、历史分页、分支（`session_fork`）只在
  所选轮次处复制历史；内核使用 taskId 边界与 generation 归档供再次分支。
- **轮次编排**：`agent_send_turn` 解析供应商快照，复用或启动 runtime，创建/恢复会话，
  配置进程内 ToolRegistry，写入 task 与用户消息，随后流式落库助手项、审批、token 用量
  与任务状态。
- **审批**：`ApprovalGate` 挂起 Promise，通过 `agent_respond_approval` RPC 恢复，晚到审批
  安全忽略。断线可通过 `approval_list_pending` 恢复。
- **Provider**：CC Switch 只读读取 `~/.cc-switch/cc-switch.db` 或 `config.json` 中的
  Codex 与 Claude Code 供应商配置，并按 `wire_api` / 应用类型映射 Responses、Chat
  Completions 或 Anthropic Messages 协议；配置版本由 base URL、模型、Key、模型窗口
  元数据与协议/认证方式哈希得出，用于 runtime 隔离。
- **工作区**：Git status、HEAD 内容对比、结构化 hunk、路径解析、另存为、文件搜索、
  `.codex/prompts` 与 skills 发现（兼容既有自定义提示词目录）。
- **静态预览**：内置 HTTP 服务支持目录索引、307 重定向、隐藏/穿越/symlink 拦截、
  端口回退、LAN 候选探测和站点发布/删除。
- **Bot**：微信 iLink 扫码、长轮询、白名单、会话绑定、命令、审批桥接、队列、
  内置会话工具（列表/创建/切换/删除/模型/派发/发消息/停止/审批）和任务结果回执。

---

## 7. 测试

| 层次 | 命令 | 范围 |
|---|---|---|
| 前端单元/组件 | `pnpm test` | stores、组件、IPC 客户端 |
| 后端单元/集成 | `pnpm test:backend` | SQLite、迁移、锁、凭据、内核三协议/重试/沙箱/审批/压缩/Fork/传输代理、Git、静态服务、RPC/WS |
| Electron 单元 | `pnpm test:electron:unit` | supervisor、transport、native、URL 策略 |
| 浏览器 E2E | `pnpm test:e2e` | 真实后端 + Node mock LLM + Vite |
| 桌面 E2E | `pnpm test:e2e:electron` | 真实 Electron 主进程、sidecar、重启与崩溃 |

`pnpm test:all` 覆盖上述全部层次。
