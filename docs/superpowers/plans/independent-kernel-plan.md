# Orbit 独立 Agent 内核重构规划（参考 FreeHand）

> **目标**：将 Orbit 当前基于外部子进程 `codex app-server` 的 Agent 内核，重构为内置、可控、多协议、零外部 CLI 依赖的独立 Agent 内核，核心设计参考 [FreeHand](file:///Users/zhangjunqing/git-bus/FreeHand)。

---

## 1. 现状分析与参考架构提炼

### 1.1 Orbit 现有 `codex app-server` 内核依赖盘点

Orbit 目前已是纯 Electron 45 + TypeScript 后端（`dist-electron/backend.cjs`）+ React 19 + SQLite 架构，但 Agent 执行层强绑定外部 `codex` CLI：

| 层次 | 关键文件 | 当前耦合点 |
|---|---|---|
| 适配器与协议 | [adapter.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/adapter.ts)、[detect.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/detect.ts)、[diagnostics.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/diagnostics.ts)、[model-catalog.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/model-catalog.ts) | 必须探测并 spawn `codex app-server --stdio`；走 stdio JSON-RPC（`thread/start`、`thread/resume`、`thread/fork`、`turn/start`、`turn/interrupt`、`model/list`）；仅支持 OpenAI Responses wire API |
| 轮次编排与状态 | [agent-service.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/agent-service.ts)、[state.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/state.ts) | `AppState` 直接持有 `codexAdapter`；发送轮次与分支前强校验 `detectCodexBinary`；通过 `nativeSessionId` / `nativeTurnId` 映射到 Codex thread/turn |
| 事件桥接 | [events.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/events.ts) | **天然解耦边界**：只消费抽象的 `AgentEvent`（`stream_delta`、`item_upsert`、`approval_requested`、`token_usage_updated`、`task_status_changed` 等），并做 24ms 合帧和落库 |
| Bot 与会话工具 | [coop.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/coop.ts)、[tools-server.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-server.ts)、[tools-spec.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-spec.ts) | 通过起本地 HTTP MCP 服务并将 `mcp_servers.orbit_sessions` 注入 Codex 配置，将 18 个 `orbit_*` 工具暴露给模型 |
| 供应商与设置 | [ccswitch.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/providers/ccswitch.ts)、[commands.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/commands.ts)、[SettingsDialog.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/settings/SettingsDialog.tsx) | CC Switch 只读取 `app_type='codex'`；`suggestNextStep` 硬编码 `/responses`；设置页依赖 `codex_detect` 和 `codexPath` |
| UI 展示契约 | [messagePresentation.ts](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/messagePresentation.ts)、[ApprovalPanel.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/ApprovalPanel.tsx) | 消费 `MessageItem`（`agentMessage`、`reasoning`、`commandExecution`、`fileChange`、`mcpToolCall` 等）及 `ApprovalRequestPayload`（`accept` / `accept_for_session` / `decline`） |

**核心痛点**：
1. 强依赖用户本机安装并维护 `codex` CLI 版本（如 `thread/fork` 边界行为受 Codex 版本牵制）。
2. 受限于 Codex 的协议支持，无法原生使用 Anthropic Messages、OpenAI Chat Completions（DeepSeek/Kimi/Qwen/GLM/Gemini/OpenRouter/Ollama 等）及跨模型热切换。
3. 进程隔离导致每个供应商快照需维护独立子进程，冷启动、writer 锁冲突（`already has an active writer`）、自调用 MCP 均增加复杂度。
4. 无法自主掌控上下文压缩、transcript 可编辑性、重试策略、stall 检测与模型元信息。

---

### 1.2 FreeHand 独立内核值得借鉴的核心设计

[FreeHand](file:///Users/zhangjunqing/git-bus/FreeHand) 是一个极简、生产级打磨的独立 Agent 内核，其关键设计集中在 [runtime/agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py)、[runtime/providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py) 和 [runtime/compaction.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/compaction.py)：

1. **极简单一 ReAct 主循环（[agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L1705-L1880)）**：
   - 职责边界极其清晰：同步/加载 transcript → 注入排队消息 → 检查/触发压缩 → 流式调用模型（双层重试 + stall 检测 + 即时中止）→ 记账 token/费用 → 执行工具调用 → 合并工具结果与中途编辑的 transcript → 追加简洁 `status_line` → 持久化；当模型不再调用工具且未截断时结束本轮。
2. **Provider 原生格式 Transcript + 自愈机制（[agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L969-L1095)）**：
   - `transcript.json` 直接以当前 API 的原生消息格式保存（避免无谓的中间抽象往返导致签名/加密思维链丢失）。
   - 支持模型/用户直接编辑 `transcript.json`，配套 `transcript.last_good.json`：一旦 API 因编辑返回 400/422 或流校验错误，自动回滚并向模型注入 `[harness]` 提示。
   - **崩溃/中断自动配对（`pair_calls` / `open_calls`）**：中断或崩溃后未闭合的 tool call 自动补齐错误/中断结果，会话永不“变砖”。
   - **毒化恢复（`strip_images` / `strip_reasoning`）**：API 拒绝损坏图片或跨模型失效的加密推理块时自动剥离并重试。
3. **三协议统一接口 + 跨协议热切换（[providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py)）**：
   - 10 个核心方法（另有 `image_part` 属性）（`user` / `note` / `add_note` / `tool_result` / `digest` / `open_calls` / `pair_calls` / `strip_images` / `strip_reasoning` / `send`）即可统一封装：
     - `openai-responses`（SSE + `store: false` + `reasoning.encrypted_content` + `prompt_cache_key` + 可选 WebSocket mid-turn steering）
     - `openai-chat`（SSE + 针对 DeepSeek/Kimi/GLM/MiniMax/Qwen/Gemini/OpenRouter/Mistral 的思考字段、effort 映射与 `reasoning_content` 回传适配）
     - `anthropic`（Messages API SSE + adaptive thinking + `cache_control: ephemeral` 4 断点策略 + `tool_result` 合并 + 图片延迟物化）
   - 内置 `convert(items, src, dst)` 实现会话中途切换不同协议/厂商模型。
4. **工业级网络韧性（[providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L526-L730)、[agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L1141-L1349)）**：
   - `_StallWatch`：区分真实回复数据与 SSE keepalive/ping，避免代理假死无限挂起。
   - `_SocketTracker` / 立即中止：取消时同时切断正在连接或读取的 socket 与杀掉 bash 进程组。
   - 双层重试（HTTP 请求级 + 流级 + 断网重连）+ `NON_RETRYABLE_CODES` 分类 + 嵌套网关错误解包（`_innermost`）。
5. **可选/兜底式上下文压缩（[compaction.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/compaction.py)）**：
   - 仅在合法边界（无未闭合 tool call、保持单轮 assistant 输出完整）切分历史，保留近期原生消息不做往返转换，将更早历史总结为结构化 checkpoint；支持阈值触发和溢出（413 / `context_length_exceeded`）自动兜底，并将旧历史归档到 `log/outputs/compaction-*.json`。
6. **轻量外围能力**：
   - `context_block`（[session.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/session.py#L1055-L1078)）：首轮注入 `<environment>`、`AGENTS.md`/`CLAUDE.md`、`<skills>` 索引、MCP 说明。
   - `shellenv.py`（[shellenv.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/shellenv.py)）：子进程环境变量过滤，防止 API Key 泄露给 bash 输出。
   - `calltrace.py`（[calltrace.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/calltrace.py)）：独立目录记录完整请求/响应/编辑轨迹，不污染模型可见工作区。
   - 本地确定性 Fork（[session.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/session.py#L696-L746)）：直接拷贝并截断 transcript 与元数据，零外部 RPC 依赖。

---

## 2. 核心架构决策

### 决策 1：实现语言与运行形态 —— 纯 TypeScript 进程内内核（强烈推荐）

| 维度 | 方案 A：TypeScript 移植 FreeHand 架构到 `backend/kernel/`（推荐） | 方案 B：内嵌 Python FreeHand 作为 sidecar |
|---|---|---|
| 打包与分发 | 与 [build-electron.mjs](file:///Users/zhangjunqing/git-bus/orbit/scripts/build-electron.mjs) 完全一致，单文件 `backend.cjs`，零外部运行时依赖 | 需打包独立 Python 运行时或要求用户装 Python 3.10+，macOS 签名/公证与包体积成本极高 |
| 进程与通信 | 直接运行在 Orbit Node 24 后端进程内，与 `AppState`/`OrbitDb`/`BotGateway` 零序列化直连 | 需额外维护 Node ↔ Python 协议层与子进程生命周期，回到类似 `codex app-server` 的双进程复杂度 |
| 生态能力 | Node 24 原生具备 `fetch`、`AbortController`、`ReadableStream`；项目依赖提供 `ws`、`node:child_process`、`node:sqlite` | 需维护双技术栈（TS + Python）及双套测试框架 |

**结论**：采用 **方案 A**，在 `orbit/backend/kernel/` 中用纯 TypeScript 完整实现 FreeHand 的核心设计，保持 Orbit 既有“无 Rust / 无 Python / 单 `backend.cjs`”的极简交付形态。

---

### 决策 2：内核边界抽象与平滑迁移策略

先在 `backend/kernel/interface.ts` 定义统一的 `AgentKernel` 接口（抽象现有 `CodexAppServerAdapter` 的全部对外能力），将 `AppState`、`agent-service.ts`、`events.ts`、`commands.ts` 改为面向 `AgentKernel` 编程：
- **过渡期（Phase 1–3）**：`OrbitKernelAdapter`（独立内核）与 `CodexAppServerAdapter`（旧内核）可并存，通过设置或引擎标识切换，确保全量回归测试持续绿灯。
- **目标态（Phase 4）**：默认全面切至 `OrbitKernelAdapter`，不再要求本机安装 `codex` CLI；根据用户决策决定彻底移除 `backend/codex/` 或保留为可选兼容引擎。

---

### 决策 3：工具体系设计（兼顾 FreeHand 极简哲学与 Orbit 业务特性）

FreeHand 坚持单工具 `bash`，但 Orbit 还有 **Bot 多会话协同**（[tools-spec.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-spec.ts) 中的 18 个 `orbit_*` 工具）与 **UI 结构化展示**：

1. **基础执行工具：`bash`（对齐 FreeHand）**
   - 参数：`command`（必填）、`description`（必填，用于 UI 活动行简洁描述）、`timeout_s`（可选）。
   - 执行：独立进程组（`detached: true`），实时流式输出 stdout/stderr → 触发 Orbit `command_output` 流式 delta；完整输出写入会话 `log/outputs/t{turn}_c{k}.txt`，回传给模型时按 `tool_output_max_chars`（默认 40,000）做中部截断并附完整路径。
   - **可选扩展**：是否补充专用轻量文件读写/Patch 工具，或严格保持 FreeHand 的单 `bash`（默认建议 **先严格对齐 FreeHand 单 `bash` + `orbit_*` 协同工具**，避免过早引入多余工具 schema 消耗上下文；Diff 面板本就由 [git.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/workspace/git.ts) 基于 Git 工作区驱动）。
2. **Orbit 会话/项目协同工具：`orbit_*`（原生直连）**
   - 直接复用 [tools-spec.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-spec.ts) 的 schema 与 [tools-server.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-server.ts) 的 `executeTool(state, scope, name, args)`，在进程内作为内核工具注册，**不再需要为自己起回环 HTTP MCP 服务**。
   - 根据会话角色（`botCoordinator` / `taskSession` / `reportOnly` / 普通项目会话）动态注入可见工具集合与指令。
3. **外部 MCP 服务器（后续可选）**
   - 可参考 FreeHand [mcp.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/mcp.py) 的“按需发现、不常驻污染工具列表”模式（CLI/tool wrapper 调用 stdio/streamable HTTP MCP），或按需接入原生 MCP 工具注册。

---

### 决策 4：权限审批与安全策略（保留 Orbit 完整能力）

FreeHand 主动放弃了审批与沙箱，但 Orbit 的桌面 UI（[ApprovalPanel.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/ApprovalPanel.tsx)、[ApprovalPolicyPicker.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/ApprovalPolicyPicker.tsx)）和微信 Bot（`orbit_approve` / `orbit_deny`）都完整依赖这套机制。

因此在独立内核的工具执行前插入 **`ApprovalGate` + `ExecutionPolicy`**（对应 FreeHand `pre_bash_hook` 的异步增强版）：
- **`approvalPolicy` 语义对齐**：
  - `never`：直接执行（等价 FreeHand 行为）。
  - `on-request`：只读/安全探测命令（如 `ls`, `cat`, `rg`, `git status`, `git diff`, `git log` 等可判定无副作用命令，且在工作区内）自动放行；写文件、破坏性命令、越界路径访问、网络写操作等挂起审批。
  - `untrusted`：除极少量白名单只读命令外均挂起审批。
- **挂起与恢复流程**：
  1. 工具调用命中审批条件 → 生成 `approvalId` → `emit("approval_requested", ...)` → `await pendingPromise`（支持同时监听 `AbortSignal`，用户中断任务时自动 reject 清理）。
  2. UI 或 Bot 调用 `respondApproval(runtimeId, approvalId, decision)`：
     - `accept`：放行本次调用。
     - `accept_for_session`：放行并将该命令模式/规则加入当前会话放行集合。
     - `decline`：不执行命令，向模型返回标准工具结果 `"[orbit] user declined this command; do not retry the same command without adjusting your approach"`，让模型优雅调整。
- **`sandboxMode` 分层支持**：
  - `danger-full-access`：直接执行，仅应用 `shell_environment_policy`。
  - `workspace-write` / `read-only`：
    - 第一层（跨平台）：`cwd` 约束、可写根目录集合（`workspaceRoot` + `staticServer.rootDir`）校验、敏感环境变量过滤（`shellenv`）。
    - 第二层（macOS 增强）：可选使用 macOS `sandbox-exec`（Seatbelt profile）包裹 bash 子进程，在 OS 层面限制写入范围与网络访问（`read-only` 禁止写入；`workspace-write` 仅允许写入 `writableRoots` + `/tmp`）。

---

### 决策 5：会话存储、可编辑 Transcript 与确定性 Fork

在 `<orbitDataDir>/sessions/<sessionId>/` 下建立与 FreeHand 一致的会话工作目录（同时保留 SQLite `orbit.db` 作为索引、UI 消息缓存和 Bot 状态主库）：

```text
<orbitDataDir>/
├── orbit.db                         # SQLite：workspaces / providers / sessions / tasks / message_cache / bot_*
├── sessions/<sessionId>/
│   ├── transcript.json              # Provider 原生格式上下文（内核内部文件，不开放直接编辑）
│   ├── config.json                  # 会话级运行时快照（providerFormat, model, effort, compaction 等）
│   ├── .state/
│   │   ├── meta.json                # turn 计数、累计 token/费用、transcript_sha、turn->itemIndex 边界表
│   │   └── transcript.last_good.json# 上次 API 接受的合法 transcript 快照（防编辑损坏自动回滚）
│   └── log/
│       ├── journal.jsonl            # 内核结构化事件日志（用于审计与排查）
│       └── outputs/                 # 超长 bash 输出全文 & compaction 归档快照
└── traces/<sessionId>/              # 隔离于模型工作区之外的请求/响应原始追踪（对应 FreeHand calltrace.py）
```

- **确定性分支（`session_fork`）**：
  - `meta.json` 记录每个 `taskId`（即 `nativeTurnId`）结束时对应的 `transcriptEndIndex`（以及压缩归档指针）。
  - 调用 `forkAtTurn(sessionId, turnId)` 时：直接把 `transcript.json` 切片到 `transcriptEndIndex` 并写入新会话目录，拷贝必要元数据，再执行现有 [db.forkSessionHistory](file:///Users/zhangjunqing/git-bus/orbit/backend/storage/db.ts#L535-L584)。**无需任何外部 RPC，采用下文可恢复提交协议，文件系统与 SQLite 不具备跨介质原子事务**。
- **历史旧 Codex 会话兼容**：
  - 打开旧版本留下的会话（SQLite 有 `message_cache` 但磁盘无 `transcript.json`）时，提供自动引导迁移器：从 `message_cache` 提取 user/assistant 文本与工具摘要生成初始 `transcript.json`，仅用于显式创建迁移副本，不承诺无损续聊。

---

### 决策 6：多协议 Provider 层与 CC Switch 扩展

扩展 `Provider` 模型（SQLite `providers.extra_json` 兼容存储，无需破坏现有表结构）：
- 新增 `apiFormat?: "openai-responses" | "openai-chat" | "anthropic"`（显式配置；旧记录按迁移规则固定为 `openai-responses`，不根据模型名猜测）。
- 新增可选 `headers`、`requestExtra`、`contextWindow`、`pricing` 等扩展字段。
- 扩展 [ccswitch.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/providers/ccswitch.ts)：
  - 除 `app_type = 'codex'`（映射到 `openai-responses`）外，支持读取 `app_type = 'claude'`（映射到 `anthropic`）以及 OpenAI-compatible 配置（`openai-chat`）。
- 改造 [commands.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/commands.ts#L362-L413) 中的 `suggestNextStep` 与 [test-conn.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/providers/test-conn.ts)，通过内核 Provider 统一发请求，不再硬编码 `/responses` 和 `Bearer`。

---

## 3. 目标架构与模块设计

### 3.1 架构总览

```mermaid
flowchart TB
    subgraph Renderer["React 19 Renderer (src/)"]
        UI["工作台 · 会话 · 审批 · Diff · 设置"]
    end
    subgraph Backend["TypeScript Backend (backend/)"]
        RPC["transport.ts · commands.ts"]
        AgentSvc["agent-service.ts（面向 AgentKernel 接口）"]
        Bridge["events.ts（AgentEvent → 24ms 合帧 & SQLite 持久化）"]
        Bot["bot/（微信 · 18个 orbit_* 工具 · 任务回执）"]
        Store["storage/（SQLite orbit.db）"]

        subgraph Kernel["独立 Agent 内核 (backend/kernel/)"]
            Adapter["OrbitKernelAdapter（实现 AgentKernel）"]
            Loop["AgentLoop（ReAct 主循环 · 中断 · 自愈 · 状态行）"]
            Transcript["TranscriptStore（原生格式 · last_good · pair_calls · fork）"]
            Compaction["Compaction（阈值/溢出滚动摘要 · 归档）"]
            Context["ContextBuilder（prompt.md · AGENTS.md · Skills · 附件）"]
            Providers["Providers（Responses · Chat · Anthropic · 跨协议转换 · 重试 · StallWatch）"]
            Tools["ToolRegistry（bash + ApprovalGate + Sandbox + orbit_* + 可选 MCP）"]
            Trace["CallTrace（请求路由与原始追踪）"]
        end
    end

    UI <-->|"HTTP /rpc + WS /events"| RPC
    RPC --> AgentSvc
    Bot --> AgentSvc
    AgentSvc --> Adapter
    Adapter --> Loop
    Loop --> Transcript
    Loop --> Compaction
    Loop --> Context
    Loop --> Providers
    Loop --> Tools
    Loop --> Trace
    Tools -.->|"进程内直连"| Bot
    Adapter -->|"AgentEvent"| Bridge
    Bridge --> Store
    Bridge -->|"WS 事件"| UI
    Providers -->|"HTTPS SSE / WS"| LLM["OpenAI / Anthropic / DeepSeek / Kimi / Gemini / 本地网关"]
```

### 3.2 `backend/kernel/` 模块规划（与 FreeHand 源码逐一映射）

| 新增文件 | 参考 FreeHand 源码 | 核心职责 |
|---|---|---|
| `backend/kernel/interface.ts` | Orbit [adapter.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/adapter.ts) 契约 | 定义 `AgentKernel` 接口与统一 `AgentEvent` 类型，解耦业务层与具体内核实现 |
| `backend/kernel/types.ts` | [agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py)、[providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py) | 内核配置、归一化 `NormalizedResponse`、usage/pricing、工具调用/结果、Provider 协议类型 |
| `backend/kernel/providers/base.ts` | [providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L1-L219) | `ModelProvider` 接口、SSE 解析器 `iterSse`、`StreamFailure`/`StreamInterrupted`/`StreamStalled`/`HttpStatusError`、`StallWatch`、图片 MIME 魔数嗅探 |
| `backend/kernel/providers/responses.ts` | [providers.py:Responses](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L221-L503) | OpenAI Responses API（SSE 流、`store: false`、`reasoning.encrypted_content`、`prompt_cache_key`、ID 清理、可选 WS steering） |
| `backend/kernel/providers/chat.ts` | [providers.py:Chat](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L881-L1182) | OpenAI Chat Completions API（SSE 流、`stream_options` 降级、多厂商 effort/thinking/`reasoning_content` 适配、Mistral ID 规整、OpenRouter cache breakpoint） |
| `backend/kernel/providers/anthropic.ts` | [providers.py:Anthropic](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L1252-L1631) | Anthropic Messages API（原生 `fetch` SSE 实现，零额外 SDK 依赖；adaptive thinking、signature 校验、`cache_control: ephemeral` 4 断点、`tool_result` 合并、图片物化） |
| `backend/kernel/providers/convert.ts` | [providers.py:convert](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py#L1683-L1894) | `openai-responses` ↔ `openai-chat` ↔ `anthropic` 双向 transcript 转换（安全丢弃不可迁移的加密推理签名、工具 ID 合法化） |
| `backend/kernel/retry.ts` | [agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L550-L675) & [L1113-L1349](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L1113-L1349) | 双层重试、指数退避+抖动、`Retry-After` 解析、`NON_RETRYABLE_CODES`、本地 refused 快速失败、嵌套错误解包、中文可读错误提示 |
| `backend/kernel/transcript.ts` | [agent.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L969-L1095) | 原子写入 `transcript.json` + `last_good.json`、SHA256 编辑检测、token 变更估算、图片查看识别、`pairCalls`、`stripImages`、`stripReasoning`、按 turn 切片 Fork |
| `backend/kernel/compaction.ts` | [compaction.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/compaction.py) & [agent.py:L1404-L1496](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L1404-L1496) | 估算上下文 token、合法切割点查找、结构化滚动摘要、溢出兜底压缩、并发编辑冲突保护、旧 transcript 归档 |
| `backend/kernel/tools/shellenv.ts` | [shellenv.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/shellenv.py) | `shell_environment_policy` 子进程环境变量过滤 |
| `backend/kernel/tools/approval-gate.ts` | Orbit 审批 + FreeHand [hooks.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/hooks.py) | `approvalPolicy` 判定、只读命令分类器、异步审批挂起/决策恢复、会话级放行缓存、可选用户本地 hook |
| `backend/kernel/tools/bash.ts` | [agent.py:tool_bash](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L1502-L1600) | `bash -lc` 进程组执行、实时流式 stdout/stderr 推送、超时与取消强杀、中部截断与 `log/outputs/` 落盘、可选 macOS `sandbox-exec` 包装 |
| `backend/kernel/tools/registry.ts` | Orbit [tools-spec.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/tools-spec.ts) | 工具注册与分发：固定内置 `bash`，按会话动态挂载 `orbit_*` 工具及可选外部 MCP 工具 |
| `backend/kernel/context.ts` | [prompt.md](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/prompt.md)、[session.py:context_block](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/session.py#L1055-L1078) | 系统提示词装配（核心指令 + 静态预览指令 + Bot 角色指令 + 进度提醒）、首轮 `<context>`（环境、`AGENTS.md`/`CLAUDE.md`、Skills）、用户附件（本地图片转 data URL、文件/Skill 引用） |
| `backend/kernel/pricing.ts` | [agent.py:PRICING](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L91-L193)、[session.py:CONTEXT_WINDOWS](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/session.py#L121-L143) | 内置主流模型上下文窗口与费率表，支持 Provider 元数据覆写 |
| `backend/kernel/trace.ts` | [calltrace.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/calltrace.py)、Orbit [diagnostics.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/diagnostics.ts) | 记录每轮请求路由与原始轨迹，兼容 `request_route_list` RPC 诊断接口 |
| `backend/kernel/loop.ts` | [agent.py:Agent](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/agent.py#L704-L1880) | 单会话 ReAct 执行引擎：串行会话锁、`submit` / `cancel` / `switchApi`、空回复重试、进度提醒（[progress.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/progress.py)）、自动恢复与事件发射 |
| `backend/kernel/adapter.ts` | Orbit [adapter.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/codex/adapter.ts) | `OrbitKernelAdapter`：实现 `AgentKernel`，管理逻辑 Runtime 与会话实例映射，将内核事件翻译为 Orbit `AgentEvent` |

---

## 4. 与 Orbit 现有系统的集成与事件映射

### 4.1 事件契约 100% 向后兼容映射

前端 [messagePresentation.ts](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/messagePresentation.ts) 和 [events.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/events.ts) 无需破坏性重写，独立内核直接发出与现有契约一致的 `AgentEvent`：

| 内核内部活动 | 发出的 `AgentEvent` | 落库/前端渲染效果 |
|---|---|---|
| 模型流式推理 delta | `stream_delta` (`kind: "reasoning"`) + `item_upsert` (`msgType: "reasoning"`, `summary`/`content`) | 思考过程折叠卡片实时流式展示 |
| 模型流式正文 delta | `stream_delta` (`kind: "text"`) + `item_upsert` (`msgType: "agentMessage"`, 末轮标 `phase: "final_answer"`) | Markdown 正文实时流式渲染，自动区分过程更新与最终答复 |
| `bash` 工具开始/输出/结束 | `item_upsert` (`msgType: "commandExecution"`, `command`, `description`, `cwd`, `status`, `exitCode`, `aggregatedOutput`) + 实时 `stream_delta` (`kind: "command_output"`) | 活动折叠行展示 `description`（或命令）+ 实时命令输出 + 退出码状态 |
| `orbit_*` / MCP 工具调用 | `item_upsert` (`msgType: "mcpToolCall"`, `server: "orbit_sessions"`, `tool`, `arguments`, `result`/`error`) | 工具活动卡片正常展示 |
| 上下文压缩 / Transcript 编辑通知 | `item_upsert` (`msgType: "status"`, `title`, `text`) | 轻量状态提示条（不干扰正文回答） |
| 命中 `ApprovalGate` | `approval_requested` (`kind: "commandExecution"` 等, `summary`, `detail`) | 复用现有 `ApprovalPanel` 与微信 Bot 审批转发 |
| 每次模型调用返回 usage | `token_usage_updated` (`usedTokens`, `contextWindow`, `inputTokens`, `cachedInputTokens`, `outputTokens`, `reasoningOutputTokens`, `totalTokens`) | `ContextUsageRing` 实时显示上下文占比与缓存命中 |
| 轮次完成 / 中断 / 失败 | `task_status_changed` (`completed` / `interrupted` / `failed`) | 驱动任务状态、队列续发、Bot 任务回执与清理 |

### 4.2 `agent-service.ts`、`commands.ts` 与 `bot/` 的关键改动

1. **[agent-service.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/agent-service.ts)**：
   - 移除 `sendTurn` 和 `forkSession` 中对 `detectCodexBinary` 的硬性依赖（仅当明确选择旧 `codex` 引擎时才检测）。
   - `RuntimePool` 对独立内核变为轻量级逻辑池（`processId: null`），保留按 `(agentType, providerId, configVersion)` 隔离快照的能力，确保修改配置不影响进行中的轮次。
   - 当会话在同一 session 内切换了 `providerId` / `apiFormat` 时，内核自动触发 `switchApi()` 转换 `transcript.json`。
2. **[bot/coop.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/bot/coop.ts)**：
   - 独立内核模式下，`configureSessionTools` 直接返回内存中的 `ToolScope` + 可见 `orbit_*` 工具定义绑定到当前会话，无需启动本地 HTTP MCP Server；所有 18 个 `orbit_*` 工具（含 `orbit_delegate_task`、`orbit_approve`、`orbit_deny` 等）行为完全不变。
3. **[commands.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/commands.ts)**：
   - `provider_list_models`：不再为获取默认模型而临时 spawn `codex app-server`，改为调用 Provider 的 `GET /models`（含 Anthropic `/v1/models` 与 OpenAI `/models`）+ 内置元数据表补全 `contextWindow` 与 `reasoningLevels`。
   - `session_suggest_next_step`：改用内核 Provider 的单次无工具调用能力，支持所有三类协议。
   - `codex_detect`：兼容保留（返回独立内核内置就绪状态，或按配置检测可选旧 Codex CLI）。
4. **前端（[SettingsDialog.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/settings/SettingsDialog.tsx)、[ProviderModelPicker.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/ProviderModelPicker.tsx)）**：
   - Provider 编辑/展示增加协议类型（`OpenAI Responses` / `OpenAI Chat` / `Anthropic Messages`）。
   - 设置页增加独立内核配置项（自动压缩开关与阈值、Shell 环境变量过滤策略、审批/沙箱模式），弱化或移除“Codex CLI 路径”强制校验提示。
   - [MessageActions.tsx](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/MessageActions.tsx) 分支条件保持兼容（新内核仍会写入 `nativeSessionId = sessionId` 和 `nativeTurnId = taskId`）。

---

## 5. 分阶段实施路线图

### Phase 0：内核接口抽象（零行为变更，预计 1–2 天）
- 新增 `backend/kernel/interface.ts`，提炼 `AgentKernel` 接口（`subscribeEvents`、`start`、`stop`、`createSession`、`resumeSessionWithOptions`、`sendTurn`、`interruptTurn`、`respondApproval`、`listModels`、`forkAtTurn`、`configureSessionTools`、`requestDiagnostics`）。
- 让现有 `CodexAppServerAdapter` 实现 `AgentKernel`。
- `AppState` 改为持有 `kernel: AgentKernel`（支持按 `engine` 解析），`agent-service.ts` / `events.ts` / `commands.ts` 消除对 `CodexAppServerAdapter` 具体类的直接引用。
- **验收标准**：`pnpm test:all` 全量通过，零功能回归。

### Phase 1：多协议 Provider 层 + Transcript + ReAct 核心循环（预计 4–6 天）
- 实现 `backend/kernel/providers/`（`base.ts`、`responses.ts`、`chat.ts`、`anthropic.ts`、`convert.ts`），完整迁移 FreeHand 的 SSE 解析、`StallWatch`、各厂商 reasoning/effort/cache 适配细节。
- 实现 `retry.ts`、`pricing.ts`、`transcript.ts`（含 `last_good` 回滚、`pairCalls`、`stripImages`、`stripReasoning`）。
- 实现 `loop.ts` 核心 ReAct 循环（支持流式输出、取消 `AbortController`、空回复重试、status line、进度提醒）。
- 搭建 `testkit/mock-llm-server.ts`（可编程 HTTP SSE Mock 服务，参考 FreeHand `fake_providers.py`，支持模拟 Responses / Chat / Anthropic 三协议、流中断、429/5xx 重试、413 溢出、tool_call、reasoning）。
- **验收标准**：`backend/kernel/*.test.ts` 覆盖三协议流式、重试、取消、transcript 编辑与回滚、崩溃配对、跨协议转换。

### Phase 2：工具执行、审批门控、上下文装配与事件桥接（预计 4–5 天）
- 实现 `tools/shellenv.ts`、`tools/bash.ts`（进程组隔离、实时输出流、截断落盘、可选 macOS `sandbox-exec`）、`tools/approval-gate.ts`（`never`/`on-request`/`untrusted`、会话放行、中断安全释放）。
- 实现 `tools/registry.ts`，进程内直连 `orbit_*` 工具（适配 `bot/coop.ts` 的角色权限控制）。
- 实现 `context.ts`（`prompt.md` 模板、`AGENTS.md`/`CLAUDE.md`、复用 [composer.ts](file:///Users/zhangjunqing/git-bus/orbit/backend/workspace/composer.ts) 的 Skills 发现、图片与文件附件注入）。
- 实现 `adapter.ts`（`OrbitKernelAdapter`）并接入 `events.ts`，完成从内核事件到 Orbit UI `MessageItem`、`StreamDelta`、`ApprovalRequestPayload`、`TokenUsagePayload` 的完整映射。
- **验收标准**：在独立内核模式下完成真实多轮对话、流式思考与命令输出、权限审批（允许/本会话允许/拒绝）、任务中断、Bot 派发与回执。

### Phase 3：上下文压缩、确定性 Fork、诊断与历史迁移（预计 3–4 天）
- 实现 `compaction.ts`（阈值压缩 + 溢出自动兜底 + 安全边界切分 + 旧 transcript 归档）。
- 实现 `forkAtTurn` 本地切片分支与 `meta.json` 轮次边界追踪；兼容旧 Codex 会话从 `message_cache` 冷启动重建 transcript。
- 实现 `trace.ts` 对接 `request_route_list` 路由诊断。
- 改造 `suggestNextStep` 与 `providerListModels` 走多协议内核 Provider，移除对 `/responses` 和临时 `codex app-server` 的硬编码。
- **验收标准**：长对话自动/溢出压缩验证通过；任意历史轮次 Fork 多次验证通过；中途切换模型/协议（如 GPT → Claude → DeepSeek）续聊通过。

### Phase 4：Provider/CC Switch 扩展、UI 适配与全链切换（预计 3–4 天）
- 扩展 `Provider` 模型与 `ccswitch.ts`（支持 `apiFormat` 及 CC Switch 的 Claude / Codex / OpenAI-compatible 供应商）。
- 更新前端设置页（移除强制 Codex CLI 门槛，新增独立内核设置与协议选择）、更新 [docs/architecture.md](file:///Users/zhangjunqing/git-bus/orbit/docs/architecture.md)。
- 扩展/迁移 `e2e/` 与 `e2e-desktop/` 使用 `mock-llm-server` 验证独立内核全链路。
- 清理或归档旧 `backend/codex/`（视是否保留兼容模式而定）。
- **验收标准**：无本机 `codex` CLI 环境下，`pnpm test:all` + `pnpm electron:build` + `pnpm electron:smoke` 全部通过。

---

## 6. 关键风险与应对

| 风险 | 影响 | 应对策略 |
|---|---|---|
| **各家 LLM 网关/中转站协议怪癖**（如 `stream_options` 报错、空 `content` 拒绝、DeepSeek/Kimi 强制回传 `reasoning_content`、Anthropic 连续 `tool_result` 校验） | 第三方供应商不可用或频繁 400 | 参考并逐条验证 FreeHand [providers.py](file:///Users/zhangjunqing/git-bus/FreeHand/src/freehand/runtime/providers.py) 已在真实生产中验证过的兼容处理，并写成离线契约测试 |
| **沙箱语义与 Codex 原生差距** | Codex 内置 Rust seatbelt/landlock，独立内核若无约束可能偏离 `sandboxMode` 预期 | 分层保障：跨平台实现路径/命令分类 + 审批兜底 + `shellenv`；macOS 提供 `sandbox-exec` 策略包裹，明确文档说明各平台边界 |
| **前端流式渲染细节不一致** | 若 `msgType`/`content` 结构有偏差，可能导致思考折叠、过程/正文分离或消息复制异常 | 严格对照 [messagePresentation.ts](file:///Users/zhangjunqing/git-bus/orbit/src/features/chat/messagePresentation.ts) 的字段读取逻辑编写事件映射与组件回归测试 |
| **旧版本升级与旧 Codex 会话数据** | 已有用户的 SQLite 数据中存在大量旧 `native_session_id` | 保持 SQLite schema 向后兼容（仅增量迁移或复用 `extra_json`）；旧会话首次续聊时自动从 `message_cache` 引导生成 `transcript.json` |
| **长命令输出与高频流式合帧压力** | 大量 stdout 刷屏导致内存或 WebSocket 拥塞 | 复用 Orbit 现有 24ms `agent:stream_batch` 合帧，并在 `bash.ts` 对前端推送做限流/尾部截断（对齐 FreeHand `OUTPUT_MAX = 20000`），全文落盘 |

---

## 7. 审核后实施基线（替代上文冲突描述）

本节为修订后的约束；第 2、4、5、6 节涉及自动迁移、审批分类、可编辑上下文、一次性三协议及固定工期的旧描述均以本节为准。审核的核心风险成立，但严重程度取决于启用阶段；未启用新内核时不构成现有产品缺陷。以下是设计决策，不代表功能已经实现。

### 7.1 接口、轮次与生命周期

- `sendTurn` 在注册 task、取消控制器和后台循环后立即 resolve `{nativeTurnId: taskId}`，不得 await 整轮或子会话完成。Orbit 引擎采用 nativeSessionId=sessionId、nativeTurnId=taskId 恒等映射；Codex 保持原生 ID，按 engine 分区映射。
- 服务层在调用 adapter 前登记 active task；终态可能先于返回到达，返回后只更新仍活跃且 taskId 匹配的记录，禁止复活已完成任务。中断按 sessionId/taskId 解析取消句柄，不依赖尚未返回的 nativeTurnId。
- 不同会话并发；同会话由 activeTasksBySession 和 FIFO 串行调度。工具内派发只等待入队确认；禁止持有会话锁等待本会话新轮次或子任务完成。
- 终态采用一次性状态转换。interrupt 取消 HTTP reader/连接、终止 shell 进程组、拒绝 pending approval、补 `[interrupted]` 工具结果并持久化，再发唯一 interrupted。完成与中断竞态由先提交的终态获胜。
- stop(runtimeId) 先停止接单，再取消并等待该 runtime 的循环与工具退出、清理审批，发 runtime_status_changed；shutdown 同样执行并有有界退出期限。晚到审批安全忽略，不再发 resolved。重启沿用 recoverInactiveSessions，并在 resume 前 pairCalls；用受控子进程所有权记录清理残留，禁止按复用 PID 误杀。
- Phase 0 接口包含现有 resumeSession、resumeSessionWithOptions；runtimeProcessId 对逻辑 runtime 返回 null。configureSessionTools 统一接收 runtimeId/sessionKey/config，返回 scope handle 与工具绑定；Codex 适配器内部转 MCP 配置。
- AgentEvent 与 MissingSession 类型化错误迁到 interface/error 模块；detectCodexBinary 只留 Codex 引擎。同步清理 agent-service、commands、events 的具体适配器导入及 diagnostics/stop 引用。

### 7.2 会话归属、存储、迁移与 Fork

- 增量新增 sessions.engine，旧行回填 codex；agentType 不承担引擎归属。新会话默认引擎设置只影响新建会话。AppState 使用 kernel registry；runtime pool key 加 engine，事件订阅两来源且只安装一次；审批、stop、diagnostics 按 runtime 所属引擎路由。
- 旧会话继续由 Codex 处理。不原地修改旧 native ID。显式“迁移为独立会话”创建副本：保留来源 session/turn 标记，从 message_cache 提取用户/助手文本及工具摘要，以普通历史文本导入，不伪造 call_id、reasoning 或 developer 上下文；提示这是有损迁移。原会话与 Fork 能力保留。
- 打开、续聊、Fork、Bot 操作均先解析 engine；旧会话首次打开之前 Fork 仍走 Codex。迁移副本仅支持迁移后的原生轮次边界，不能把旧 Codex turn ID 当 transcript 索引。
- transcript 是内核私有上下文，不向提示词宣传可编辑，不授予 bash 对数据目录的写权限。SQLite message_cache 是 UI/搜索历史来源；压缩、pairCalls、协议转换仅改变模型上下文，写状态提示和 journal，不回写伪造 UI 历史。last_good 用于内部恢复；SHA 校验失败停止提交并报错，不静默覆盖外部修改。
- 每轮记录不可变 transcript generation + taskId→边界。压缩前保存可校验归档，旧轮次 Fork 从对应 generation 重建，不能使用压缩后的旧 index；归档缺失时明确失败，不近似截断。
- 文件与 DB 使用 operation journal：先写临时目录及校验 manifest，再以 DB 事务写 pending 会话/历史/operation，再原子 rename，最后标 ready；pending 不可见。每个失败点可恢复或补偿，启动时对账孤儿目录与 pending 操作。不要宣称跨介质原子性。
- Fork 复制配置与所需归档，不复制凭据明文、运行中任务、审批许可；重置 runtime。删除先取消活跃任务，再事务标记 tombstone、清 scope/队列/延迟删除状态，最后可重试清目录与 trace；归档只改变可见性，不删除上下文。

### 7.3 安全与工具执行

- 选择“沙箱内执行 + 越权升级审批”。never 仅禁止审批，不解除 sandbox；on-request 允许工作区内构建、测试与写入，越权请求才审批。untrusted 的分类器仅优化提示，正则、cwd 和环境过滤均不是安全边界。
- workspace-write/read-only 必须有 OS 执行隔离，网络默认禁止，与现有 networkAccess:false 对齐；升级必须声明写根与网络能力。macOS profile 必须经过逃逸/符号链接/命令替换/网络测试。不可用时拒绝受限模式，绝不静默退化为全权限。
- 首期新引擎工具执行只验收 macOS；Windows/Linux 保留 Codex，平台能力查询显示不可用原因。后续分别验收 shell 与隔离实现；不能用 bash -lc 宣称 Windows 支持。danger-full-access 需明确配置才能启用。
- 审批 payload 固定 kind=commandExecution，detail 含 command/cwd/reason/requestedPermissions，summary 为显示文本。accept_for_session 仅授权明确能力范围，不以任意命令前缀放行；不跨 Fork/迁移继承。
- orbit_* 不进入 shell ApprovalGate，但必须执行现有 ToolScope 角色与目标权限校验。orbit_approve/deny 只允许可信协调者处理授权范围内其他会话审批，禁止模型批准自己；orbit_delete_session 保留本轮结束后删除语义。
- shell 默认超时 120 秒、上限 600 秒；超时终止进程组并返回明确 timeout 工具结果。校验 cwd 存在且路径合法；stdout/stderr 增量 UTF-8 解码，二进制转摘要，不向 JSON 直接塞原始字节。合并可信 staticContext.envOverrides 后再执行敏感环境过滤，禁止凭据传给 shell。
- 模型结果上限 40k 字符；UI 实时与 SQLite aggregatedOutput 各上限 20k 字符，背压丢弃展示片段而非全文；全文受磁盘配额与保留期限制。输出文件保持内核私有，通过受控读取接口按需取回，不扩大数据目录写权限。description 保留，UI 同时读取 command/cwd/status/exitCode/commandActions。
- 单 bash 首期接受没有 fileChange 卡片及 Codex 多 agent/web search 的能力差异；Diff 继续依赖 git。发布前检查相关组件和测试，并在兼容说明中列出差异。

### 7.4 Provider、认证与传输

- 默认 provider 的 Codex 托管 OAuth 不能直接移植。旧 default 会话保留 Codex；独立引擎必须选择已配置的 API provider，无凭据时返回可操作的配置错误。禁止冒充 codex_detect 成功；新增 kernel capabilities 查询，原命令继续反映 CLI 状态。
- Provider 协议显式配置，旧记录迁移为 responses；engine 与 apiFormat 独立。审计 state.resolveRuntimeProvider、agent-service pool key、commands 创建会话、bot runtime/tools-server 中 codex 过滤，改为能力判断。
- DB 必须补齐 extra_json 与 models 的读写往返；configVersion 包含规范化 apiFormat/baseUrl/model 元数据/headers 引用/requestExtra/密钥版本。凭据及敏感 header 值走 CredentialStore，extra_json 只存引用；diagnostics/trace 全部脱敏，文件按用户私有权限创建，并配置保留期。
- CC Switch Claude 显式读取 ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN，按配置区分 x-api-key/Bearer，不猜测认证方式；URL 构建统一去重 /v1。请求参数禁止覆盖安全字段或日志注入密钥。
- 独立 transport 模块统一负责显式代理 > 环境代理 > 系统代理 > 直连的选择，支持 HTTP(S)_PROXY、NO_PROXY（含 loopback/IPv6）与自定义 CA。Node/Electron 的实际代理行为按打包版本验证，不依赖默认 fetch 自动读取。代理实现允许增加适配依赖，不受“零 SDK”口号限制。
- 默认禁止跨源重定向携带认证；连接/首字节/有效数据 stall/总超时分开配置。abort 必须取消 reader、请求与代理连接，退避也响应取消。首期禁用 WebSocket steering；后续用 ws 验收自定义 header、代理、CA 后开放。
- Anthropic 原生 SSE 属于 TS 重新实现：覆盖 x-api-key、anthropic-version、显式 beta headers、message/content block 状态机、signature 保真传递、usage/cache、error/截断与取消；不宣称本地可验证服务端签名真实性。通过离线契约和真实端点冒烟后再启用。
- 模型/网关/凭据/协议变更均在轮次边界更新 session providerId 与 config 快照；剥离不可迁移 reasoning。签名相关 400 仅做一次受控 stripReasoning 重试，其他 400 不盲重试。
- provider_list_models 统一返回 ProviderModel[]，显式不支持时返回已配置目录及来源；Anthropic 支持分页与专属鉴权。provider_test 使用协议专属最小探测，不假定 GET /models 可用。suggestNextStep 使用无工具单次调用并返回统一文本，默认 provider 无凭据返回 unavailable，不再直接解析 Responses output_text。
- usage 区分本次调用与累计计费；usedTokens 采用最近一次 input+output，contextWindow 为当前模型窗口（缺失显示未知），上下文预算另用输入估计。映射 Anthropic cache read/write、Chat prompt_tokens_details、Responses input_tokens_details，避免缓存重复计费。

### 7.5 Bot 状态与事件契约

- 提取 SessionToolService，持有 ToolScopeRegistry、消息 FIFO、延迟删除管理器；HTTP MCP 仅为 Codex 传输适配。独立内核直接调用同一服务，不能只复用 executeTool。逐项替换 gateway.toolServer 在 gateway/service/reports/agent-service 中的业务访问。
- 保留 sendOrQueue/drainMessages/submitTaskReport/clearDeletedSession/finishDeletion 的行为与顺序。reportOnly/botCoordinator 的 schema 与指令同时过滤；删除清 scope。tools-server.test 保留 HTTP 契约，将状态机用例迁为传输无关测试，两种入口跑同一业务矩阵。
- tools-spec 转换为 Responses 顶层 function parameters、Chat function 嵌套 parameters、Anthropic input_schema；结果统一文本序列化，错误为结构化内部结果并转换成各协议工具错误，不破坏 call_id 配对。
- 每个逻辑条目的 delta.itemId 与 snapshot.nativeItemId 一致且跨会话不冲突。最终 snapshot 含 orbitStatus/orbitCompletedAt/status，final_answer 只用于最终答复；命令事件保留 command/cwd/exitCode/commandActions。
- 流重试不得直接追加第二次尝试：先 flush 旧 delta、发布旧尝试终结快照，创建新 attempt itemId，再开始新流；失败尝试显示为“重试前的未完成输出”，不合入成功正文或 transcript。不能仅依赖既有 mergeSnapshot 清空旧内容。
- 保留 runtime_status_changed、task_files_updated 契约；单 bash 无结构化文件变更时 files 为空，不能伪造。标题首期使用 DB 自动标题，模型标题更新暂不发；session_title_updated 类型保留。RequestDiagnostics UI 同步新增 kernel_config 来源与字段映射。

### 7.6 修订阶段与验收门槛

取消原 4–6 天完整移植承诺；按以下依赖分批估算，完成单协议纵向切片后再评估工期。Phase 4 不自动删除 Codex，移除须另行满足旧数据、认证与所有正式平台兼容门槛。

| 阶段 | 必须交付 | 放行条件 |
|---|---|---|
| 0 | 接口/错误抽象、engine 持久化及 registry、生命周期契约 | 现有 Codex 全量回归通过，零行为变更 |
| 1a | Provider 持久化/认证、transport、Responses、私有 transcript、后台循环与 mock | 代理/CA/NO_PROXY/取消、ID 与终态竞态、重试测试通过 |
| 1b | macOS shell 沙箱、审批、完整事件桥、Bot service 拆分 | 可执行的单协议纵向对话；嵌套派发、排队、审批中断与延迟删除通过 |
| 2 | Chat、模型目录/探测/建议、切换与 usage | 两协议契约与全链回归通过；不调用 CLI 获取独立引擎模型 |
| 3 | 压缩 generation、Fork journal、显式迁移、恢复 | 归档前后 Fork、每个提交故障点恢复、413/context overflow、SHA 冲突测试通过 |
| 4a | Anthropic TS 实现与转换 | SDK 行为对照契约、流状态机/签名/缓存与真实冒烟通过 |
| 4b | UI/诊断、桌面与平台发布收尾 | 配置 API provider 且无 CLI 的受支持平台通过 test:all、electron:build、electron:smoke；代理场景必须覆盖 |

测试矩阵必须包括：

- mock-codex 原套件继续覆盖旧引擎；新 mock 服务将 [SLOW]/[DELAY] 映射延迟及取消，[REPLY]/[MARKDOWN] 映射正文，[APPROVAL] 映射 shell 工具往返，[ONE_MODEL_TURN] 映射轮次数断言，[CRASH] 映射连接失败/后端恢复，[ENV] 映射受控环境读取。marker 仅限测试 fixture。
- SSE 分片/半个 UTF-8、keepalive stall、流中断与 UI 尝试隔离、429/5xx/Retry-After、413、reasoning、tool_call、多会话并发与命令输出；不能仅实现成功 HTTP SSE。
- MOCK_WRITER_DIR 仍测 Codex writer 锁；独立引擎新增会话串行断言。thread/fork 改测 generation 边界；MCP URL/multi_agent 保留在 Codex 套件，独立引擎改测 scope 与可见工具。
- harness 按 engine 配置 provider/凭据/endpoint；独立引擎不设置 codexPath。diagnostics 不再硬编码 gpt-5.3-codex，按 fixture 验证协议、路由及来源。
- 对照 FreeHand test_providers/test_retry/test_compaction/test_progress_updates 的行为清单，覆盖合法压缩边界、prepare/validate/usage checkpoint 等价语义、配对修复、毒化恢复、取消进程组与 shutdown；不机械照搬 Python 测试。

以上门槛未完成前，仅作为实验引擎，不承诺默认替换或跨平台等价。
