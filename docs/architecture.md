# Orbit 技术架构设计文档

| 项目 | 内容 |
|---|---|
| 项目名称 | Orbit (Agent Desktop) |
| 文档版本 | V0.1 |
| 技术栈 | Tauri v2 + Rust Workspace + React 19 + TypeScript |
| 关联文档 | `docs/prd.md` |

> **2026-12-12 更新**：已按 `docs/daemon-split-plan.md` 完成本地服务拆分。界面业务调用改为 `POST http://127.0.0.1:<port>/rpc`，事件改为单条 WebSocket `/events`；Tauri IPC 只保留 dialog、opener 等原生能力。下文涉及 `invoke` / `listen` 和 `src-tauri` 承载业务代码的描述属于拆分前的历史架构；命令名、参数和返回值约定仍然适用。


> **2026-12-13 更新**：Electron 迁移候选版已具备窗口、preload 传输桥、原生文件/对话框、
> daemon sidecar 生命周期和桌面 E2E。发布版由 Electron main 持有 loopback 连接与令牌，
> renderer 经 `window.orbitDesktopTransport` 调用 RPC，经 `window.orbitDesktopNative`
> 执行原生操作；浏览器工作流继续直连 daemon。Tauri 入口保留至升级与回退验证完成。

---

## 1. 架构总览与设计目标

Orbit 的核心定位是**轻量、高性能、供应商开放、支持多会话的原生桌面 Coding Agent 工作台**。架构设计遵循以下原则：

1. **UI 与核心完全解耦**：所有业务逻辑、Agent 进程调度、供应商配置读取、SQLite 存储与 Git Diff 均位于纯 Rust 的 `crates/` 中，`src-tauri` 仅作为极薄的桌面宿主与 IPC 适配层。
2. **轻量化与性能可控**：复用系统原生 WebView（macOS WKWebView / Windows WebView2），严控前端重型依赖（不引入 Monaco Editor），通过 Rust 侧流式合帧、虚拟列表与大日志按需加载，满足 PRD 设定的**冷启动 <3s、空闲内存 <150MB、会话切换 <200ms、流式延迟 <100ms** 目标。
3. **内核复用与多 Agent 可扩展**：通过统一的 `AgentAdapter` trait 封装协议细节，第一阶段接入 Codex App Server，后续可平滑接入 Claude Code、Gemini CLI、OpenCode。
4. **运行时隔离与故障边界**：不同供应商配置对应独立的配置快照与子进程 Runtime，单进程崩溃不影响桌面主进程与其他并行会话。

### 1.1 系统分层架构

```mermaid
flowchart TB
    subgraph UI["Desktop UI (WebView / React 19 + Zustand + Tailwind 4)"]
        Layout["三栏布局 (导航 / 会话 / 辅助面板)"]
        Chat["流式 Markdown + 虚拟列表 + 工具/审批卡片"]
        DiffUI["轻量 Diff 视图 (结构化 Hunk 渲染)"]
        Stores["分级 Zustand Stores"]
        IPCClient["强类型 IPC Client"]
    end

    subgraph Host["Tauri v2 Host (src-tauri)"]
        Commands["Tauri Commands (请求/响应)"]
        EventBridge["Event Bridge & Stream Coalescer (16-30ms 合帧)"]
        Plugins["OS Plugins (Dialog / Opener / Notification / Tray)"]
    end

    subgraph Core["Rust Core Workspace (crates/)"]
        OrbitCore["orbit-core (领域模型 / AgentAdapter / RuntimePool / 编排服务)"]
        CodexRT["orbit-runtime-codex (Codex App Server JSON-RPC 子进程管理)"]
        CCSwitch["orbit-provider-ccswitch (CC Switch 只读解析 + notify 监听)"]
        Storage["orbit-storage (SQLite WAL + OS Keyring)"]
        GitMod["orbit-git (Git 状态 + 结构化 Diff + 变更基线隔离)"]
    end

    subgraph External["外部进程与本地资源"]
        CodexProc["Codex App Server 子进程池 (stdio JSON-RPC)"]
        CCFiles["CC Switch 配置/数据库 (只读)"]
        SQLiteDB["Orbit SQLite (应用索引与缓存)"]
        Keychain["OS Keyring (macOS Keychain / Win Credential)"]
        Repo["本地 Git 项目目录"]
    end

    UI <--> Host
    Commands --> OrbitCore
    OrbitCore --> EventBridge
    OrbitCore --> CodexRT
    OrbitCore --> CCSwitch
    OrbitCore --> Storage
    OrbitCore --> GitMod
    CodexRT <--> CodexProc
    CCSwitch --> CCFiles
    Storage --> SQLiteDB
    Storage --> Keychain
    GitMod --> Repo
```

---

## 2. 仓库与目录结构

采用**单仓扁平结构**：根目录承载前端 Vite + React 工程与 Cargo Workspace，`src-tauri` 为桌面入口，`crates/` 存放纯 Rust 业务模块，降低构建与调试复杂度。

```text
orbit/
├── docs/
│   ├── prd.md
│   └── architecture.md
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── vite.config.ts
├── Cargo.toml                        # Rust Workspace 根配置
├── Cargo.lock
├── src/                              # React 19 前端应用
│   ├── main.tsx
│   ├── App.tsx
│   ├── styles/
│   │   └── globals.css               # Tailwind v4 入口与主题变量
│   ├── components/
│   │   ├── ui/                       # Radix UI + CVA 基础组件
│   │   └── markdown/                 # 流式 Markdown + 代码块高亮组件
│   ├── features/
│   │   ├── workspace/                # 左侧项目列表与切换
│   │   ├── session/                  # 会话列表、状态徽标、创建/归档
│   │   ├── chat/                     # 虚拟列表消息流、工具/审批卡片、输入框
│   │   ├── provider/                 # 供应商选择器、CC Switch 同步状态、自定义配置
│   │   ├── diff/                     # 右侧文件变更列表与结构化 Diff 视图
│   │   └── settings/                 # Codex 路径、权限沙箱、主题、日志查看
│   ├── stores/                       # 按更新频率拆分的 Zustand Stores
│   │   ├── workspaceStore.ts
│   │   ├── sessionStore.ts
│   │   ├── chatStore.ts
│   │   ├── providerStore.ts
│   │   ├── diffStore.ts
│   │   └── uiStore.ts
│   └── lib/
│       ├── ipc/                      # Tauri invoke / listen 强类型封装
│       └── utils.ts                  # cn() 等工具函数
├── src-tauri/                        # 极薄 Tauri v2 宿主层
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/
│   │   └── default.json
│   └── src/
│       ├── main.rs
│       ├── lib.rs                    # 应用初始化、State 注入、Plugin 注册
│       ├── commands/                 # workspace / session / agent / provider / diff / settings
│       └── events.rs                 # orbit-core 事件转 Tauri Event + 流式合帧
└── crates/
    ├── orbit-core/                   # 领域模型、错误定义、AgentAdapter trait、RuntimePool、服务编排
    ├── orbit-runtime-codex/          # Codex CLI 检测、App Server 协议适配与子进程生命周期
    ├── orbit-provider-ccswitch/      # CC Switch 配置发现/解析、文件监听与供应商聚合
    ├── orbit-storage/                # SQLite 连接池/迁移 + Keyring 凭证管理
    └── orbit-git/                    # Git 状态、Task 变更隔离、结构化 Diff 计算
```

---

## 3. 前端技术栈与性能优化设计

### 3.1 前端依赖清单

参考项目既有前端规范并针对 Tauri v2 与长会话场景微调：

| 分类 | 依赖包 | 说明 |
|---|---|---|
| 框架与构建 | `react` 19, `react-dom` 19, `vite` 6, `@vitejs/plugin-react`, `typescript`, `vitest` | 现代轻量构建与类型检查 |
| 样式体系 | `tailwindcss` 4, `@tailwindcss/vite`, `class-variance-authority`, `clsx`, `tailwind-merge` | 零运行时样式、深浅色主题切换 |
| 基础组件与图标 | `@radix-ui/react-{collapsible,dialog,popover,scroll-area,select,separator,slot,switch,tabs}`, `lucide-react` | 无障碍交互、键盘导航与弹窗/折叠卡片 |
| 状态管理 | `zustand` 5 | 轻量订阅，支持细粒度 selector 避免整树重渲染 |
| 内容与长列表 | `react-markdown` 10, `remark-gfm`, `remark-breaks`, `rehype-highlight`, `@tanstack/react-virtual` | 流式 Markdown、语法高亮与万级消息虚拟滚动 |
| Tauri 宿主能力 | `@tauri-apps/api`, `@tauri-apps/plugin-dialog`, `@tauri-apps/plugin-opener` | IPC 调用、本地目录选择、外部文件打开 |

### 3.2 Zustand 状态分级设计

为防止高频流式输出拖慢整个界面，前端 Store 按**更新频率**严格隔离：

- **`workspaceStore`（低频）**：项目列表、当前激活项目、最近打开记录。
- **`sessionStore`（中频）**：按项目分组的会话列表、会话运行状态（`idle` / `running` / `waiting_approval` / `error`）、各会话最后滚动锚点。
- **`chatStore`（高频）**：
  - 仅在内存中保留**当前可见会话**的完整渲染窗口，切换会话时从 Rust/SQLite 按页快速载入（目标 <200ms）。
  - 消息列表按 `itemId` 归一化存储（`ids: string[]` + `entities: Record<string, MessageItem>`），流式追加仅更新末尾正在生成的单条消息，历史已完成消息通过 `React.memo` 零重渲染。
- **`providerStore`（低频）**：供应商列表（含来源 `ccswitch` / `custom`）、当前默认供应商、`config_version`、同步与连接检测状态。
- **`diffStore`（按需）**：当前任务变更文件摘要（文件名、增删行数），具体文件 Diff Hunk 在用户点击文件时再通过 IPC 懒加载。
- **`uiStore`（低频）**：主题（深/浅/跟随系统）、左侧与右侧面板折叠状态、右侧当前 Tab。

### 3.3 关键 UI 性能策略

1. **流式 Markdown 增量渲染**：
   - 将正在流式输出的消息按块（段落 / 围栏代码块）切分，已闭合的前置块缓存不再重解析，仅对末尾活跃块执行 Markdown 渲染。
   - 代码块未闭合时延迟执行 `rehype-highlight`，闭合或流式节流间隔到达后再高亮，防止闪烁与 CPU 飙升。
2. **10,000 条动态高度虚拟列表**：
   - 使用 `@tanstack/react-virtual` 的 `measureElement` 动态测量高度，配合 `overscan` 缓冲。
   - 维护 `isPinnedToBottom` 状态：用户主动向上滚动时关闭自动滚底，并显示“回到底部”轻量悬浮按钮；切换会话时缓存并恢复精确 `scrollOffset`。
3. **大日志与大 Diff 裁剪**：
   - 单条命令输出超过阈值（如 8KB 或 200 行）时，默认仅传输头部 + 尾部摘要，完整输出保存在 Rust 侧按需分页展开。
4. **中文输入法（IME）安全发送**：
   - 输入框监听 `compositionstart` / `compositionend` 与 `event.nativeEvent.isComposing`，确保中文拼写回车选词不会误触发消息发送。

---

## 4. Rust 核心模块（Crates）设计

### 4.1 `orbit-core`

负责定义全应用共享的领域模型、跨 Agent 协议抽象与业务编排服务，**不依赖 Tauri 或任何 GUI 库**。

#### 核心抽象：`AgentAdapter`

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCapabilities {
    pub supports_resume: bool,
    pub supports_interrupt: bool,
    pub supports_approval: bool,
    pub supports_reasoning_effort: bool,
    pub supports_dynamic_config_reload: bool,
    pub supports_attachments: bool,
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn agent_type(&self) -> AgentType;
    fn capabilities(&self) -> AgentCapabilities;

    async fn start(&self, spec: RuntimeSpawnSpec) -> Result<RuntimeHandle>;
    async fn stop(&self, runtime_id: &str) -> Result<()>;

    async fn create_session(&self, runtime_id: &str, req: CreateSessionReq) -> Result<NativeSessionInfo>;
    async fn resume_session(&self, runtime_id: &str, native_session_id: &str) -> Result<NativeSessionSnapshot>;

    async fn send_turn(&self, runtime_id: &str, req: SendTurnReq) -> Result<TurnStarted>;
    async fn interrupt_turn(&self, runtime_id: &str, turn_id: &str) -> Result<()>;
    async fn respond_approval(&self, runtime_id: &str, req: ApprovalDecision) -> Result<()>;

    fn subscribe_events(&self) -> broadcast::Receiver<AgentEvent>;
}
```

#### 核心组件：`RuntimePool`

- **池化键（Pool Key）**：`(agent_type, provider_id, config_version, workspace_root_or_shared)`。
- **配置快照隔离**：每个 Runtime 启动时固化一份 `ProviderSnapshot`（包含 `base_url`、`default_model`、脱敏凭证句柄、`config_version`）。
- **零重启切换语义**：
  - 供应商配置刷新后，如果 Adapter 支持原生热更新且无冲突，则调用原生更新接口；否则 `config_version` 递增。
  - **正在执行的任务继续运行在旧 Runtime 上**，不被打断。
  - **新建会话自动绑定新 `config_version` 的 Runtime**；旧 Runtime 在所有关联任务结束后进入 `Idle`，超时自动回收（如空闲 5 分钟）。
- **状态机**：`Created -> Starting -> Ready <-> Running -> Idle -> Stopped` / `Failed`（对应 PRD 9.2）。

### 4.2 `orbit-runtime-codex`

负责与本地 Codex CLI 及其 `app-server` 子进程进行结构化协议交互：

- **可执行文件检测与版本校验**：自动探测 `PATH`、常见安装目录（Homebrew、npm/pnpm global、`~/.local/bin`）及用户自定义路径；启动前执行版本检测并记录协议能力。
- **子进程隔离管理**：
  - 使用 `tokio::process::Command` 启动 `codex app-server`，强制配置 `kill_on_drop(true)` 并在应用退出时执行优雅关闭。
  - 针对每个 Runtime 独立构造环境变量（`OPENAI_BASE_URL` / `OPENAI_API_KEY` / 自定义 provider 环境变量或隔离的 `CODEX_HOME` 临时配置目录），**绝不污染用户全局环境，且杜绝跨供应商 Key 串用**。
- **JSON-RPC 2.0 over stdio 通信**：
  - 独立读写任务：Writer 串行化请求帧，Reader 解析行分隔 JSON-RPC 消息，按 `id` 关联 pending request（带超时控制），将 notification 与 server-initiated approval request 转化为统一的 `AgentEvent` 广播。
  - 监控子进程退出码与 stderr，异常退出时仅将对应 Runtime 标记为 `Failed`，向 UI 推送清晰错误与“重建 Runtime”动作，不自动重试可能产生副作用的文件/命令任务（符合 PRD 9.4）。

### 4.3 `orbit-provider-ccswitch`

负责供应商统一管理与 CC Switch 兼容：

- **双源供应商聚合**：
  - **CC Switch 来源（只读）**：检测 CC Switch 安装路径与配置存储（配置文件或本地 SQLite，通过可插拔的 `CcSwitchReader` 适配不同版本结构），提取 Codex 相关供应商列表，默认不修改 CC Switch 原文件。
  - **Orbit 自定义来源**：未安装 CC Switch 或用户新增自定义配置时，元数据存于 Orbit SQLite，API Key 存于 OS Keyring。
- **自动监听与防抖刷新**：
  - 使用 `notify`（macOS FSEvents / Windows ReadDirectoryChangesW / Linux inotify）监听 CC Switch 配置目录变更。
  - 采用 300ms 防抖合并连续写事件；解析前做格式校验，**读取失败时保留上一次有效快照并记录告警**（符合 PRD 11.2）。
  - 对比供应商哈希计算 `config_version`，仅在真正变更时触发 `provider:config_refreshed` 事件。
- **连接测试**：使用 `reqwest` 向目标供应商的兼容端点发起轻量探测（如 `/models` 或最小请求），返回延迟、HTTP 状态与明确诊断信息。

### 4.4 `orbit-storage`

- **SQLite（`rusqlite` + `bundled`）**：
  - 开启 `PRAGMA journal_mode = WAL;`、`PRAGMA foreign_keys = ON;`、`PRAGMA synchronous = NORMAL;`。
  - 内置顺序 SQL Migration（`schema_migrations` 表），支持应用平滑升级。
  - 使用专用单写线程 / 连接池避免阻塞 Tokio 异步工作线程。
- **凭证安全（`keyring`）**：
  - Orbit 自建供应商的 API Key 仅保存 `credential_ref`（如 `orbit:provider:<id>`）到 SQLite，真实密文存入 macOS Keychain / Windows Credential Manager / Linux Secret Service。

### 4.5 `orbit-git`

- **变更基线隔离（满足 PRD 7.5 核心约束）**：
  - 每个 Task 启动前，记录当前工作区的基线状态（`git status --porcelain` 与未提交文件的内容哈希快照）。
  - 当 Codex 报告文件修改事件或 Task 结束时，结合 Agent 修改文件清单与任务前基线计算**本次任务专属 Diff**，明确区分“Agent 本次改动”与“用户原有未提交代码”。
  - 撤销单文件变更时，仅回退到该任务启动前的快照（而非盲目执行 `git checkout -- <file>`），防止误删用户原有未提交代码。
- **结构化 Diff 生成**：
  - 使用 `similar` crate（或调用 `git diff` 解析）输出结构化 `FileDiff`（文件路径、变更类型、新增/删除行数、Hunk 列表与行号），直接供前端轻量渲染。

---

## 5. Tauri IPC 契约设计

`src-tauri` 对前端暴露两类接口：**请求/响应式 Commands** 和 **服务端推送 Events**。建议引入 `ts-rs` 或 `tauri-specta` 自动从 Rust 结构体生成前端 TypeScript 类型，消除前后端契约漂移。

### 5.1 Tauri Commands（前端 -> Rust）

| 模块 | Command 名称 | 说明 |
|---|---|---|
| **Workspace** | `workspace_list` / `workspace_add` / `workspace_rename` / `workspace_remove` | 管理本地项目目录索引（移除不删本地文件） |
| **Session** | `session_list` / `session_create` / `session_resume` / `session_rename` / `session_archive` | 会话生命周期管理与历史消息分页拉取 |
| **Session** | `session_get_messages` | 按 `session_id` + `cursor` + `limit` 分页获取消息缓存/原生记录 |
| **Agent** | `agent_send_turn` | 发送用户任务（指定 `session_id`、内容、`provider_id`、`model`、`reasoning_effort`、`approval_policy`） |
| **Agent** | `agent_interrupt_turn` | 中断正在执行的任务 |
| **Agent** | `agent_respond_approval` | 响应工具调用/命令执行权限审批（允许/拒绝/本次会话允许） |
| **Agent** | `runtime_list` / `runtime_restart` | 查看运行中的 Runtime 状态、异常后手动重启 |
| **Provider** | `provider_list` / `provider_refresh` | 获取当前所有供应商列表、手动触发 CC Switch 重新读取 |
| **Provider** | `provider_set_default` | 切换默认供应商（不重启应用、不影响运行中任务） |
| **Provider** | `provider_upsert_custom` / `provider_delete_custom` / `provider_test` | 自定义供应商增删改与连接测试 |
| **Diff** | `diff_list_task_files` / `diff_get_file_hunks` | 获取任务变更文件摘要、按需拉取单文件结构化 Diff |
| **Settings** | `settings_get` / `settings_update` / `codex_detect` / `logs_tail` | 应用设置、Codex CLI 探测、脱敏日志读取 |

### 5.2 Tauri Events（Rust -> 前端）

| Event 名称 | 触发频率 | Payload 摘要与处理策略 |
|---|---|---|
| `agent:stream_batch` | 高频（经合帧） | `Array<{ sessionId, taskId, itemId, kind, delta }>`，**Rust 侧每 16–30ms 合并一次后批量发送**，大幅降低 WebView IPC 开销 |
| `agent:item_upsert` | 中频 | 工具调用开始/更新/完成、命令输出摘要、计划更新、错误卡片 |
| `agent:approval_requested` | 低频 | 权限审批请求（`approvalId`、`sessionId`、命令/文件详情、可执行操作） |
| `task:status_changed` | 低频 | 任务状态流转（`running` / `completed` / `interrupted` / `failed`） |
| `runtime:status_changed` | 低频 | Runtime 状态变更（`starting` / `ready` / `failed` / `stopped`） |
| `provider:config_refreshed` | 低频 | CC Switch 配置自动刷新后的最新供应商列表与 `config_version` |
| `diff:task_files_updated` | 低频 | 当前任务涉及的文件列表与增删行数更新 |

---

## 6. 核心业务时序

### 6.1 CC Switch 自动刷新与零重启切换供应商

```mermaid
sequenceDiagram
    participant User as 用户 / CC Switch
    participant Watcher as orbit-provider-ccswitch
    participant Core as orbit-core (RuntimePool)
    participant OldRT as 旧 Runtime (v1)
    participant NewRT as 新 Runtime (v2)
    participant UI as React UI

    User->>Watcher: 修改 CC Switch 配置
    Watcher->>Watcher: 300ms 防抖 + 只读解析 + 格式校验
    Watcher->>Core: 更新 Provider 快照 (config_version: v1 -> v2)
    Core-->>UI: emit(provider:config_refreshed)

    Note over OldRT: 正在执行的任务保持使用 v1，不中断

    User->>UI: 切换默认供应商 / 新建会话
    UI->>Core: invoke(provider_set_default) / agent_send_turn
    Core->>NewRT: 按 (codex, provider_x, v2) 启动或复用新 Runtime
    NewRT-->>Core: Ready
    Core-->>UI: 新会话生效 v2（明确展示实际生效供应商与版本）
```

### 6.2 多会话并行与流式合帧推送

1. 用户在会话 A 发送任务 -> `orbit-core` 获取对应 Runtime 并启动 `turn_A`。
2. 用户切换到会话 B 发送任务 -> 复用兼容 Runtime（若同供应商支持多会话）或从 `RuntimePool` 分配独立 Runtime 启动 `turn_B`，会话 A 不受任何影响。
3. 两个 Runtime 的流式事件汇入 `EventBridge`：
   - 非激活会话的流式内容先落盘/写入 Rust 侧内存缓冲，仅向前端推送轻量状态更新（如 `sessionStore` 运行中呼吸灯），避免不可见会话触发前端 DOM 渲染。
   - 当前可见会话的文本 delta 在 `EventBridge` 中按 `16–30ms` 窗口合并为一个 `agent:stream_batch` 数组推给前端。

---

## 7. 本地存储与 SQLite Schema 设计

遵循 PRD 第 10 节原则：**优先以 Agent 原生会话记录作为事实来源，Orbit SQLite 仅保存应用级索引、配置、元数据与必要的展示缓存**，避免双写不一致。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. 工作空间（本地项目索引）
CREATE TABLE IF NOT EXISTS workspaces (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    root_path       TEXT NOT NULL UNIQUE,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    last_opened_at  INTEGER NOT NULL
);

-- 2. 供应商配置（自定义供应商元数据 + CC Switch 缓存映射）
CREATE TABLE IF NOT EXISTS providers (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    source          TEXT NOT NULL,          -- 'ccswitch' | 'custom'
    agent_type      TEXT NOT NULL,          -- 'codex' | 'claude_code' | ...
    base_url        TEXT NOT NULL,
    credential_ref  TEXT,                   -- Keyring 引用键，严禁存明文 Key
    default_model   TEXT,
    config_version  TEXT NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    extra_json      TEXT,                   -- 协议扩展参数
    updated_at      INTEGER NOT NULL
);

-- 3. 会话索引
CREATE TABLE IF NOT EXISTS sessions (
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    native_session_id   TEXT,               -- Codex 原生 thread/session ID
    agent_type          TEXT NOT NULL,
    provider_id         TEXT,
    model               TEXT,
    reasoning_effort    TEXT,
    title               TEXT NOT NULL,
    status              TEXT NOT NULL,      -- 'idle' | 'running' | 'waiting_approval' | 'archived' | 'error'
    is_archived         INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace_updated
    ON sessions(workspace_id, is_archived, updated_at DESC);

-- 4. 任务记录（每次 Turn 执行）
CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    native_turn_id  TEXT,
    runtime_id      TEXT,
    provider_id     TEXT,
    config_version  TEXT,
    status          TEXT NOT NULL,          -- 'running' | 'completed' | 'interrupted' | 'failed'
    error_message   TEXT,
    started_at      INTEGER NOT NULL,
    completed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_session_started
    ON tasks(session_id, started_at DESC);

-- 5. 展示消息缓存（按需分页加载，与原生会话按 native_item_id 对齐）
CREATE TABLE IF NOT EXISTS message_cache (
    id              TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    native_item_id  TEXT,
    seq             INTEGER NOT NULL,       -- 会话内严格递增序号，用于高效游标分页
    role            TEXT NOT NULL,          -- 'user' | 'assistant' | 'system' | 'tool'
    msg_type        TEXT NOT NULL,          -- 'text' | 'tool_call' | 'tool_result' | 'command' | 'approval' | 'diff' | 'plan' | 'error' | 'status'
    content_json    TEXT NOT NULL,
    created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq
    ON message_cache(session_id, seq ASC);

-- 6. 任务级代码变更记录（用于区分 Agent 改动与用户原有改动）
CREATE TABLE IF NOT EXISTS task_file_changes (
    id              TEXT PRIMARY KEY,
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    rel_path        TEXT NOT NULL,
    change_type     TEXT NOT NULL,          -- 'added' | 'modified' | 'deleted' | 'renamed'
    additions       INTEGER NOT NULL DEFAULT 0,
    deletions       INTEGER NOT NULL DEFAULT 0,
    base_hash       TEXT,                   -- 任务前文件哈希，用于安全撤销校验
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_changes_task
    ON task_file_changes(task_id);

-- 7. 应用级设置（Key-Value）
CREATE TABLE IF NOT EXISTS app_settings (
    key             TEXT PRIMARY KEY,
    value_json      TEXT NOT NULL,
    updated_at      INTEGER NOT NULL
);
```

> 说明：运行时 `Runtime` 实例属于易失态（进程重启后失效），保存在 `orbit-core` 内存中管理，不强制持久化到 SQLite；仅在 `tasks` 表记录历史 `runtime_id` 与 `config_version` 便于排错。

---

## 8. 安全、日志与可观测性

1. **凭证与敏感信息脱敏**：
   - API Key 仅通过 OS Keyring 或只读读取 CC Switch 传入目标子进程环境变量。
   - 在 `tracing` 自定义 `Layer` 与协议调试记录器中强制执行正则脱敏（`sk-*`、`Bearer *`、`api_key`、`authorization` 等字段自动掩码为 `***`），确保明文凭证永不落入普通日志与前端状态。
2. **权限最小化与沙箱保留**：
   - Tauri v2 `capabilities/default.json` 严格限制前端权限，仅开放业务必需的 Command 与系统能力（不开启前端直接执行任意 shell 或任意文件系统读写权限）。
   - 所有文件修改与命令执行必须走 Codex 原生沙箱与审批协议，Orbit 不绕过原生安全边界。
3. **日志轮转与协议排错**：
   - 应用日志使用 `tracing-appender` 按天/按大小轮转存放至 OS 标准应用日志目录（如 macOS `~/Library/Logs/Orbit/`）。
   - 提供可选开关的**脱敏 JSON-RPC 协议日志**，方便排查 Codex App Server 版本变更或第三方供应商协议兼容问题。

---

## 9. V0.0.1 技术验证（POC）落地顺序

按风险从高到低依次验证，确保 MVP 阶段无架构返工：

1. **P0-1 协议与 Runtime 闭环**：在 `orbit-runtime-codex` 中实现 `codex app-server` 启动、初始化、创建会话、流式接收、中断与权限审批（单元测试 + CLI demo 即可先验）。
2. **P0-2 供应商与 CC Switch 热刷新**：在 `orbit-provider-ccswitch` 中验证第三方 API 请求、CC Switch 配置读取、`notify` 自动刷新与零重启切换新会话生效。
3. **P0-3 Tauri v2 + React 19 壳层与性能基准**：搭建桌面工程，实测：
   - 10,000 条模拟消息虚拟滚动帧率与滚动锚定；
   - 流式 Markdown + 代码块高亮 + 中文 IME 输入；
   - macOS 冷启动耗时（目标 <3s）与空闲内存占用（目标 <150MB）。
4. **P0-4 多 Runtime 并行与异常恢复**：同时运行 2 个不同供应商会话，模拟强杀单个 Codex 子进程，验证应用不崩溃、另一会话不受影响、崩溃会话可重建恢复。
