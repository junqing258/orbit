# Orbit 本地服务拆分设计文档（方案 A）

| 项目 | 内容 |
|---|---|
| 文档版本 | V0.3（已实施） |
| 日期 | 2026-12-11（2026-12-12 完成实施） |
| 关联文档 | `docs/architecture.md` |
| 状态 | 已实施 |

V0.2 相对 V0.1 的主要变化：开发模式固定端口和令牌；补充断线后的待审批和流式输出恢复；第 1、2 步重新划分以保证每步都能编译运行；补充参数映射、单实例、前端原生能力授权等遗漏项；修正行数与 E2E 用例数，并重估工期。

---

## 1. 背景与目标

### 1.1 要解决的问题

1. **改 Rust 必须重开窗口。** 业务代码都在 `src-tauri` 里，改一行就要重新编译、签名并重启整个桌面进程，页面上正在输入的内容和滚动位置都会丢失。
2. **E2E 测不到真实后端。** Tauri 的 `tauri-driver` 不支持 macOS，所以 `e2e/helpers/tauriBridge.ts`（682 行）用内存状态机模拟了整套 IPC，真实的 Rust 代码、SQLite 状态流转和异步事件推送都不在覆盖范围内。

### 1.2 目标

- 改 Rust 后只重启后端服务，窗口和页面状态保留（后端重启时正在运行的 Agent 轮次会中断，见 7.5）。
- E2E 直接连真实的后端服务，删除 `tauriBridge.ts`。
- 保留全部 Rust 代码和 Tauri 桌面壳，不迁移到 Electron。

### 1.3 现状基线

以下数字于 2026-12-11 统计并复核。

| 项目 | 数量 | 说明 |
|---|---|---|
| Rust 代码 | 18,222 行 | 其中 `src-tauri` 7,635 行，其余在 `crates/` |
| TypeScript 代码 | 21,434 行 | 含测试 |
| Tauri command | 49 个 | `commands.rs` 31 个、`bot.rs` 9 个、`static_server.rs` 6 个、`composer_catalog.rs` 2 个、`file_actions.rs` 1 个 |
| 前端订阅的事件 | 16 个 | 后端实际发出的事件名复核也是 16 个，实施第 1 步前用脚本再对账一次 |
| `AppHandle` 引用 | 48 处 | 其中 `.emit(` 调用 49 处 |
| E2E | 11 个 spec 文件、28 个用例 | 含未提交的 `approval-queue.e2e.spec.ts` |
| 依赖 Tauri 的 Rust 代码 | 仅 `src-tauri` | `crates/` 下 8 个 crate 都不依赖 Tauri |
| 引用 Tauri API 的前端文件 | 4 个 | `client.ts`（dialog）和 3 个使用 opener 插件的组件 |
| 依赖 `__TAURI_INTERNALS__` 的前端测试 | 至少 6 个文件 | 含 `src/test/mockTauri.ts` |

`orbit-testkit` 已有 8 个真实集成测试，覆盖 Codex 流式输出、审批往返、中断、多 runtime 隔离、CCSwitch 加载、Git diff、存储分页和会话工具。目前没有被测试覆盖的是 `src-tauri` 这一层。

---

## 2. 目标架构

```
Orbit 桌面壳（src-tauri，只剩窗口和原生插件）
  WebView 里的 React 前端（页面代码基本不动）
    · 调用后端：fetch  http://127.0.0.1:<port>/rpc
    · 接收事件：WebSocket /events
    · 原生弹窗、打开文件：仍直接调用 Tauri 的 dialog / opener 插件
         │ 启动时注入 { url, token }
         ▼
orbit-daemon（axum）：鉴权、CORS、RPC 分发、WebSocket 事件推送
  ▲
orbit-app（新 crate）：AppState、Agent 服务、Bot 网关、事件桥、静态服务器管理
  ▲
现有 8 个业务 crate（不动）
```

### 2.1 设计决定

**决定 1：只保留一条通道。**

生产环境和开发环境都通过 HTTP + WebSocket 通信，Tauri IPC 不再承载业务。如果生产环境用 IPC、开发环境用 HTTP，49 个命令和事件推送都要维护两套，而且 E2E 覆盖的不是发布路径。

**决定 2：生产内嵌，开发独立。**

- 发布版：桌面壳进程在内部启动 `orbit-daemon` 提供的服务，端口和令牌每次随机生成。应用仍是单个进程，Keychain 授权沿用现有的应用身份。
- 开发和测试：`orbit-daemon` 作为独立二进制运行，**端口和令牌固定**（由 `ORBIT_DAEMON_PORT`、`ORBIT_DAEMON_TOKEN` 环境变量或启动参数给定；未给定时才随机并打印到终端）。这样后端重启后，页面里注入的连接信息仍然有效，WebSocket 重连即可恢复。桌面壳的代码很少变化，所以很少需要重新编译。

两种模式调用的是同一个服务函数，区别只是监听端口、令牌和进程生命周期由谁负责。

**决定 3：整体移除 `AppHandle`。**

在 `AppState` 中放一个事件出口。原来带有 `app: &AppHandle` 参数的函数直接去掉这个参数，而不是把参数改个名字。

**决定 4：同一数据目录只允许一个后端实例。**

后端启动时对数据目录加文件锁（例如 `<数据目录>/orbit.lock`）。拿不到锁就报错退出，并提示已有实例在运行。避免开发用的独立服务与发布版同时写同一个 SQLite、重复连接 Bot、争抢静态服务和会话工具服务的端口。

---

## 3. `AppHandle` 与 Tauri 依赖的替换方式

| 现在的用途 | 处数 | 替换为 |
|---|---|---|
| `app.emit(事件, 内容)` | 约 49 处，约 16 个事件名 | `state.emit(...)`，内部转发到 WebSocket |
| `tauri::async_runtime::spawn` 等 | 17 处 | `tokio::spawn`；`lib.rs` 的入口处在第 1 步暂时保留 |
| `tauri::async_runtime::JoinHandle`（`bot.rs`） | 1 处 | `tokio::task::JoinHandle` |
| `app.path().home_dir()` | 4 处 | `dirs::home_dir()`，启动时存入 `AppState` |
| `app.opener()`、`app.dialog()` | `file_open`、`file_action` | 后端只做路径解析，原生动作由前端调用插件（见 5.6） |
| `tauri::Url::parse` | 2 处 | `url::Url::parse` |
| `#[tauri::command]` 与 `State<'_, Arc<AppState>>` 参数 | 49 个命令 | 去掉标注，改成接收 `&AppState` 的普通函数（见第 6 步第 2 步） |

事件出口的定义：

```rust
pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: &str, payload: serde_json::Value);
}
```

`AppState` 增加一个 `events: Arc<dyn EventSink>` 字段，并提供 `state.emit(...)` 作为统一出口。现有的 `orbit_events_tx` 广播通道不受影响。

---

## 4. 文件去向

| 现在的文件 | 行数 | 去向 |
|---|---|---|
| `src-tauri/src/state.rs` | 285 | `orbit-app`，只替换 `tauri::Url` |
| `src-tauri/src/agent_service.rs` | 657 | `orbit-app` |
| `src-tauri/src/bot.rs` 和 `bot/` 下 3 个文件（`reports.rs`、`tools.rs`、`tools/server.rs`） | 4,553 | `orbit-app` 的 `bot/` 模块，去掉其中 9 个 `#[tauri::command]` |
| `src-tauri/src/events.rs` | 328 | `orbit-app` |
| `src-tauri/src/commands.rs` | 692 | `orbit-app`，去掉 31 个 `#[tauri::command]` 和 `State<>` 包装；`file_open` 的原生部分改由前端调用 opener 插件 |
| `src-tauri/src/composer_catalog.rs` | 616 | `orbit-app`，去掉 2 个 `#[tauri::command]` |
| `src-tauri/src/static_server.rs` | 101 | `orbit-app`，去掉 6 个 `#[tauri::command]` |
| `src-tauri/src/ccswitch.rs` | 56 | `orbit-app`，它只调用系统命令 |
| `src-tauri/src/file_actions.rs` | 197 | 路径解析、读文本、复制文件移到 `orbit-app`；`reveal`、`vscode`、`choose_app`、`save_as` 的原生部分改由前端调用插件 |
| `src-tauri/src/lib.rs` | 145 | 启动后台服务的代码移到 `orbit-daemon` 的 `main.rs`；窗口和启动信息注入留在 `src-tauri` |

`bot/tools/server.rs` 中的会话工具服务本来就是一个带令牌的本地 axum 服务，原样保留。

---

## 5. 接口约定

### 5.1 调用

`POST /rpc`，请求体：

```json
{ "cmd": "session_list", "args": { "workspaceId": "ws-orbit", "includeArchived": false } }
```

成功时返回：

```json
{ "ok": true, "data": [] }
```

失败时返回：

```json
{ "ok": false, "error": "未找到项目" }
```

约定：

- 命令名、返回值和错误文案与现在的 `invoke` 保持一致，`src/lib/ipc/client.ts` 中 `ipc` 对象已有方法的签名不需要修改。
- **参数键使用 camelCase**。Tauri 现在会自动把 Rust 的 `snake_case` 参数名对应到前端的 `camelCase` 键，RPC 分发必须复现这一行为：每个命令定义一个带 `#[serde(rename_all = "camelCase")]` 的参数结构体，通过一个宏统一生成分发表，不手写 49 份。
- 业务错误一律返回 HTTP 200 加 `ok:false`；鉴权失败返回 401，Origin 或 Host 不合法返回 403，请求体无法解析返回 400。
- 新增命令（不属于“与现在保持一致”的范围）：
  - `approval_list_pending`：列出内存中的待审批请求（见 5.5）。
  - `file_copy`：把已解析的文件复制到前端对话框选定的目标路径（供 `save_as` 使用，见 5.6）。

### 5.2 事件

WebSocket 端点为 `/events`，每条消息的格式：

```json
{ "event": "agent:stream_batch", "payload": [], "seq": 42 }
```

事件名和内容与现在的 Tauri 事件一致。现有的 24 毫秒流式增量合批逻辑保留。

`seq` 是服务端递增序号。客户端发现序号不连续，或者服务端广播通道发生滞后丢包（`orbit_events_tx` 容量为 512）时，按重连处理：执行 5.5 的恢复流程。服务端在丢包时向该连接发送一条 `{ "event": "stream:lagged", "seq": ... }`，客户端据此触发恢复。

### 5.3 鉴权

- 服务只绑定 `127.0.0.1`。
- 令牌：发布版每次启动随机生成；开发和测试模式使用固定令牌（见决定 2）。HTTP 请求通过 `Authorization: Bearer <token>` 头携带令牌，所以跨源请求会触发预检，需要正确响应 `OPTIONS`。
- WebSocket 连接建立后，第一条消息必须携带令牌，超时未携带则断开。
- 校验 `Origin`，白名单包含：
  - `tauri://localhost`（macOS、Linux）；
  - `http://tauri.localhost` 和 `https://tauri.localhost`（Windows）；
  - Vite 开发地址和 E2E 使用的地址（由启动参数提供）。
- 校验 `Host` 头只能是 `127.0.0.1:<port>` 或 `localhost:<port>`，防止 DNS 重绑定。
- 令牌不出现在 URL 和日志中。
- 静态预览服务的局域网访问功能继续使用它自己的监听端口，不与 RPC 服务共用监听。

### 5.4 启动信息

页面加载前注入：

```js
window.__ORBIT_DAEMON__ = { url: "http://127.0.0.1:<port>", token: "<token>" };
```

- 发布版：桌面壳生成令牌并注入。
- 桌面壳开发模式：桌面壳从环境变量（`ORBIT_DAEMON_URL`、`ORBIT_DAEMON_TOKEN`）读取地址和令牌并注入。
- 浏览器开发和 E2E：由 Vite 开发服务器和 Playwright 注入。

前端只从这一个入口读取连接信息。`isTauriRuntime()` 的含义调整为“是否有 Tauri 原生能力”，只用于决定能否调用 dialog 和 opener 插件；业务调用是否可用改由“是否存在 `__ORBIT_DAEMON__`”判断，因此浏览器模式也能连接后端。

### 5.5 断线重连与恢复

WebSocket 断开后，前端以 200 毫秒到 5 秒的间隔重试。重连成功（或收到 `stream:lagged`、发现 `seq` 缺口）后，执行恢复流程：

1. 重新拉取当前项目的会话列表和运行时列表。
2. 对当前打开的会话，用 `session_get_messages` 按 `afterSeq` 补齐已落库的消息。
3. 调用 `approval_list_pending` 重新获取待审批请求，并重建审批队列。
4. 正在流式输出的内容：流式增量不落库，恢复后以最近一次 `agent:item_upsert` 或消息表中的内容为准，丢失的增量不补发。

> **注意**：已落库的消息不需要重放，但待审批请求（`pending_approvals_by_session`）和流式增量只存在于内存。如果不做第 3、4 步，断线期间产生的审批请求会丢失，该轮对话会一直等待。

### 5.6 原生能力由前端承担

后端不再调用 dialog 和 opener。对应关系：

| 动作 | 前端做什么 | 后端做什么 |
|---|---|---|
| `file_open` | 调用 `openPath` | `file_action` 的 `resolve_path` 解析为绝对路径 |
| `reveal` | 调用 `revealItemInDir` | 解析路径 |
| `vscode` | 调用 `openPath(path, "<应用路径>")` | 返回 VS Code 应用路径（保留现有的查找逻辑），找不到时报错 |
| `choose_app` | 弹出选择应用对话框，再调用 `openPath` | 解析路径 |
| `save_as` | 弹出保存对话框 | `file_copy` 执行复制，不覆盖源文件 |
| `read_text` | 无 | 读取文本 |

前端调用插件需要在 `src-tauri/capabilities/default.json` 中补充权限。目前只有 `dialog:allow-open`、`opener:allow-open-path`、`opener:allow-open-url`、`opener:allow-default-urls`，还需要增加 `dialog:allow-save` 和 `opener:allow-reveal-item-in-dir`，并确认 `openPath` 指定应用时不受默认作用域限制。

---

## 6. 分步实施

每一步结束时，应用都必须能编译并保持可用。

| 步骤 | 内容 | 验收标准 | 工作量 |
|---|---|---|---|
| 0. 准备 | 提交工作区中未提交的审批队列改动（包括未跟踪的 `bot/reports.rs`、`e2e/approval-queue.e2e.spec.ts`）；验证 7.1 和 7.2 两项风险 | 工作区干净；两项验证通过后才继续 | 0.5~1 天 |
| 1. 去掉 `AppHandle` | 在 `state.rs` 增加事件出口；按第 3 节原地替换 `AppHandle`、`tauri::async_runtime`、`home_dir`、`tauri::Url` 的用法；在 `src-tauri` 中编写一个把事件转成 Tauri 事件的适配器；用脚本核对事件名清单 | 应用行为不变，现有 Rust 测试全部通过 | 1.5~2 天 |
| 2. 移动文件 | 分两个提交。提交一：只做 `git mv`，把第 4 节列出的文件移到新 crate `orbit-app`。提交二：机械地去掉 `#[tauri::command]` 和 `State<>` 包装，命令改为接收 `&AppState` 的普通函数；`src-tauri` 用一个小宏生成 49 个 Tauri 命令的临时包装（第 4 步删除），`file_open`、`file_action` 的原生部分暂时留在包装里 | 提交一中只有文件移动；提交二除标注和包装外没有逻辑改动；应用行为不变 | 1.5 天 |
| 3. 新建 `orbit-daemon` | 实现 RPC 分发（含 camelCase 参数结构体宏）、WebSocket、鉴权、CORS、数据目录文件锁、`approval_list_pending` 和 `file_copy`，以及独立二进制的启动参数和优雅退出 | Rust 集成测试能通过真实 TCP 调用接口、收到事件、验证鉴权，并验证第二个实例因锁而退出 | 2.5~3 天 |
| 4. 切换前端 | `client.ts` 改用 HTTP 和 WebSocket，增加断线重连与 5.5 的恢复流程；原生动作按 5.6 拆到前端并补权限；桌面壳改为内嵌服务并注入启动信息；删除临时的 Tauri 命令包装；改写依赖 `__TAURI_INTERNALS__` 的前端单测和 `mockTauri.ts` | 修改 Rust 后只需重启 `orbit-daemon`，窗口和页面状态保留；`pnpm test` 通过 | 1.5~2 天 |
| 5. 切换 E2E | Playwright 启动真实的 `orbit-daemon`；先改写 3 个试点用例，再改写其余 25 个；提供添加项目等需要原生弹窗的测试入口；删除 `tauriBridge.ts` | `pnpm test:e2e` 不再依赖模拟的后端 | 4~5 天 |

合计约 12~15 个工作日。第 1 步和第 2 步不改变应用行为，第 4 步完成后第 1.1 节的两个问题才得到解决。

---

## 7. 风险与前置验证

### 7.1 WebView 能否访问本机地址（第 0 步验证）

页面加载在 `tauri://` 协议下，再请求 `http://127.0.0.1` 和 `ws://127.0.0.1`，macOS 的网络传输安全策略（App Transport Security）默认对本机地址和 IP 字面量豁免，大概率可行，但这项验证决定整个方案是否可行，必须在发布构建上实测。如果被拦截，需要在 `Info.plist` 中放开对本机地址的限制。Windows（WebView2）和 Linux（WebKitGTK）的混合内容策略不同，至少在 Windows 上也要验证一次。

### 7.2 开发时独立服务的 Keychain 访问（第 0 步验证）

`.cargo/config.toml` 指定的 `scripts/run-signed.sh` 目前只给名为 `Orbit` 的二进制签名。拆分后需要让它同时给 `orbit-daemon` 签名，并使用相同的签名标识（`com.orbit.desktop`）。签名后是否还会弹出 Keychain 授权，需要实际运行一次确认。

### 7.3 E2E 改写量

现有 28 个 E2E 用例大量依赖模拟后端提供的两个能力：手动触发事件，以及断言某个命令被调用过。改用真实后端后，这些断言要改成验证数据库中的结果，部分用例可能还需要给 `mock_codex` 增加场景。浏览器环境没有原生弹窗，涉及添加项目和选择文件的用例需要测试入口（见 8）。

### 7.4 内嵌模式没有自动化覆盖

E2E 测的是独立进程模式。第 3 步的 Rust 集成测试会覆盖同一个服务函数，但“桌面壳启动服务并注入令牌”这一段只能靠手动检查。

### 7.5 重启后端的代价

重启 `orbit-daemon` 会终止它启动的 Codex 子进程，正在运行的轮次中断，Bot 连接也会断开重连，内存中的待审批请求会丢失。优雅退出时需要：停止接收新请求，通知 Codex 适配器关闭子进程，断开 Bot 网关和静态服务（沿用现在 `RunEvent::Exit` 里的清理逻辑）。这是“只重启后端”方案无法避免的代价，仅影响开发流程。

### 7.6 多进程同时访问数据

见决定 4。需要在第 3 步验证：开发用 `orbit-daemon` 运行时启动发布版，发布版必须给出明确提示而不是静默启动。

---

## 8. 测试安排

- **现有单元测试**：随文件一起移动到 `orbit-app`。`state.rs` 中的测试直接构造 `AppState`，需要补上事件出口字段。
- **新增 Rust 集成测试**：放在 `orbit-daemon` 下，使用临时目录启动服务，通过真实 TCP 验证调用、事件、鉴权（令牌、Origin、Host）、断线后的 `approval_list_pending` 和文件锁。Agent 部分使用已有的 `mock_codex`。
- **前端单元测试**：`src/test/mockTauri.ts` 改为模拟 `window.__ORBIT_DAEMON__` 和 `fetch`/`WebSocket`；原生插件继续用现有的 `vi.mock`。
- **E2E 的数据隔离**：
  - 仓库目前只有 `CODEX_HOME` 一个环境变量能重定向 Codex 配置目录，数据库（`dirs::data_local_dir()`）、CC Switch 配置和 `.codex` 目录主要通过 `dirs` 按用户主目录定位。
  - 测试进程需要覆盖 `HOME`（macOS）或 `XDG_*`（Linux），并设置 `CODEX_HOME`，避免访问真实数据。
  - Playwright 每个 worker 启动自己的 daemon，使用独立的临时 `HOME`、空闲端口和随机令牌，用例之间互不干扰，可以并行。
  - daemon 通过 `PATH` 或配置指向 `mock_codex`，而不是真实的 Codex。
  - E2E 不覆盖需要 Keychain 的自定义供应商凭据。
- **原生弹窗的测试入口**：浏览器里没有 dialog 插件，`pickDirectory`、`pickFiles` 现在直接返回空。E2E 中通过 Playwright 在页面里提前注入一个测试用的选择结果（例如 `window.__ORBIT_TEST_PICK__`），仅在存在该变量时被 `client.ts` 读取。

> **实施备注（2026-12-12）**：E2E 已改为由 `e2e/helpers/fixtures.ts` 为每个用例启动独立的 `orbit-daemon`（临时 HOME、数据目录、随机端口和令牌），页面通过 `addInitScript` 注入 `window.__ORBIT_DAEMON__`。只验证界面展示的用例（审批队列布局、Bot 扫码状态、任务回报）通过 `orbit-daemon --test-api` 的 `/test/*` 接口注入事件或写入种子数据；该开关默认关闭，桌面壳和独立服务的正常启动都不会开启，RPC 调用断言则读取同一接口记录的命令日志。`e2e/helpers/tauriBridge.ts` 已删除。

---

## 9. 开发流程的变化

- 新增 `pnpm dev:daemon`：以固定的 `ORBIT_DAEMON_PORT` 和 `ORBIT_DAEMON_TOKEN` 启动，监听 Rust 代码变化并自动重启 `orbit-daemon`，可以使用 `bacon` 或 `cargo watch`。
- `pnpm tauri:dev` 仍然可用。桌面壳改为连接外部服务（读取同样的环境变量），只在桌面壳代码变化时才重启。
- 浏览器调试：Vite 开发服务器注入连接信息后，可以直接在浏览器里打开页面连接 `orbit-daemon`。

---

## 10. 不在本次范围内

- 迁移到 Electron。
- 把 Rust 代码改写成 TypeScript。
- 让独立服务自己弹出原生对话框。
- 从 Rust 自动生成前端类型。
- 持久化待审批请求或流式增量（本次只提供重连后的恢复接口；如果需要重启后端后仍能恢复审批，另行设计）。
