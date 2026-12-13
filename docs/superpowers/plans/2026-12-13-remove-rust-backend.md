# Orbit Rust 后端替换与清理计划

> 使用 superpowers:executing-plans 按任务执行。每个任务独立验证和提交。任务 1 至 6 建成可验收的 TypeScript 后端，任务 7 完成发布切换，任务 8 执行源码和工具链清理。

**目标**　Orbit 的桌面启动、浏览器开发、测试和安装包均不再依赖仓库内 Rust 源码、Cargo 或 `orbit-daemon` 二进制，同时保留现有应用行为、数据及可用的回退路径。

**架构**　复用现有 Electron renderer、preload、原生能力桥和 main。TypeScript 后端作为独立进程运行，由既有 supervisor 管理。首版沿用本机 HTTP RPC、WebSocket 事件和就绪握手，以便 Rust 与 TypeScript 后端共用前端和测试，并保留独立的浏览器开发模式。应用业务逻辑迁入 TypeScript；macOS Keychain 和兼容旧版的文件锁可由一个受限 Swift helper 提供。Codex CLI 和 Git 继续作为外部工具。

**依据**　[Electron 迁移计划](2026-12-12-electron-migration.md)、[架构说明](../../architecture.md)、[当前打包与回退说明](../../packaging.md)。

## 当前实施进度

> 2026-12-13 更新：任务 1–6 与任务 8 的代码/清理工作已在工作区完成；任务 7 的发布门槛
> 仍需外部产物和实机证据（见下）。

已落地：

- TypeScript 后端 `backend/` 覆盖 RPC、事件、SQLite/迁移/锁、Keychain helper、Codex
  runtime、Provider、工作区/Git/Diff、静态预览和 Bot；命令覆盖表见
  `backend/contracts/coverage.md`。
- Electron supervisor 启动 `dist-electron/backend.cjs`（安装包内为
  `Contents/Resources/backend.cjs`），桌面与浏览器共用同一 HTTP/WebSocket 协议。
- `crates/`、`src-tauri/`、`Cargo.toml`、`Cargo.lock`、`.cargo/`、Rust mock、Cargo
  runner 与 Tauri 脚本已删除；`test:backend`、`test:all`、Forge、Vite、E2E 和编辑器配置
  不再引用 Cargo/Tauri。图标迁至 `assets/icons/`。
- 验证通过：`pnpm install --frozen-lockfile`、`pnpm test:all`（含浏览器与 Electron E2E）、
  `pnpm electron:build`、`pnpm electron:smoke`。用失败的 `cargo`/`rustc` shim 运行后端测试
  和 E2E 仍通过，确认测试链不再调用 Rust 工具链。
- `scripts/verify-electron-upgrade.mjs` 保留对旧包 `orbit-daemon` 的只读回退路径，并支持
  未提供旧包时用当前 TypeScript 后端做 schema 级检查。

仍需发布实机证据（未阻塞代码迁移）：

- 使用旧 Electron+Rust 签名包与历史数据库夹具完成原地升级、只存在于 Keychain 的旧凭据
  读取，以及新版写入后旧包回退（`ORBIT_OLD_ELECTRON_APP`）。
- Developer ID 签名、公证和 Gatekeeper 验证（需要发布证书与公证凭据）。
- 真实 Codex/Provider/CC Switch 冒烟，以及隔离账号上的微信 iLink 扫码与会话往返。

## 全局约束

- 保留 `src/lib/ipc/types.ts` 对 renderer 的字段与可空语义，沿用已接受的 RPC、错误格式、事件名称和顺序。桌面 IPC 的来源与命令校验继续由 main 执行。
- 保留默认数据目录、`orbit.db`、数据库标识和 `com.orbit.desktop` 凭据服务。两套后端只对不同目录副本做比较；生产目录始终由一个后端持有操作系统锁。
- 首版优先保持 SQLite schema 与旧版双向可读。任何不可逆迁移需有独立评审，附上线前一致性备份、明确的回退恢复步骤和新增数据处置方案。
- 签名过的 Electron+Rust 包是首选回退产物。Tauri 源码的移除可以提前评审，但须先保全可用的签名旧包与构建标签。代码删除与发布切换独立提交。
- 发布候选版不接受开发后端选择或测试注入；浏览器开发继续限定 loopback 和现有开发来源。
- 本计划以现有 macOS 分发范围为目标。用目标版本的 Electron 内置 Node 实测 SQLite，避免将本机开发 Node 的能力误当成打包行为。若内置驱动无法通过包内验证，评估固定版本和目标架构的预编译 SQLite 绑定；构建仍须能在无 Rust 工具链环境完成。 [Node SQLite API](https://nodejs.org/api/sqlite.html)

## 文件与职责

| 现有职责 | 拟落地路径 | 迁移完成的证据 |
|---|---|---|
| `orbit-daemon`、`orbit-core`、`orbit-app` | `backend/entry.ts`、`backend/transport/`、`backend/services/`、`backend/contracts/` | 命令覆盖表、统一调度、进程和事件契约 |
| `orbit-storage` | `backend/storage/`、`native/macos/` | 老库读写及回退、真实旧 Keychain 凭据、跨版本锁 |
| `orbit-runtime-codex` | `backend/codex/` | 真实及 mock Codex 会话、隔离、审批、恢复 |
| `orbit-provider-ccswitch` | `backend/providers/` | Provider 配置读写边界、刷新与请求路由 |
| `orbit-git`、文件操作 | `backend/workspace/` | 工作树、任务级 diff、路径边界和原生动作 |
| `orbit-static-server`、`orbit-bot` | `backend/static/`、`backend/bot/` | 预览和 Bot 完整工作流、后台回收 |
| `orbit-testkit` | `testkit/mock-codex.mjs`、`testkit/fixtures/`、`backend/**/*.test.ts` | 无 Cargo 的测试与可复用历史数据夹具 |
| 打包、开发、测试宿主 | `electron/supervisor.ts`、`scripts/`、`forge.config.cjs`、`e2e/`、`e2e-desktop/` | 并行选择、安装升级、最终无 Rust 构建 |

## 任务 1 · 固定 Rust 基线，建立协议对照测试

- [ ] 从 `orbit_app::dispatch`、`electron/rpc-allowlist.ts` 和 `src/lib/ipc/client.ts` 枚举命令，对照参数、返回值、错误、存储副作用和事件。将清单放在 `backend/contracts/coverage.md`，每个命令登记现有测试或补测位置。确认全部 crate 有迁移归属。
- [ ] 定义测试接口 `BackendFixture.start({ engine, dataDir, homeDir }): Promise<BackendHandle>`，handle 提供 `rpc`、`subscribe`、`restart` 和 `stop`。两引擎使用相同初始夹具的独立副本，对照命令结果、事件及归一后的数据库结果。只归一时间、生成 ID、临时路径等非确定字段。
- [ ] 将现有 Rust mock Codex 的场景转成 Node 可执行脚本。覆盖分块 JSON-RPC、流事件、审批、回复乱序、挂起、异常退出和模型目录。保留 `CODEX_HOME` 和临时工作区隔离。让同一 host 测试可用 Node mock 驱动 Rust，实现先换 fixture 再换后端。
- [ ] 从上一版生成脱敏的空库、历史库和带 Bot 绑定的 SQLite 夹具，补测未 checkpoint 的 WAL、失效凭据引用和正在执行的历史任务。记录基线测试和包版本，冻结用于升级与回退的签名旧包。对照测试先通过 Rust 侧，新增 TypeScript 侧有独立的失败输出。

## 任务 2 · 搭建 TypeScript 后端进程和兼容传输

- [ ] 在 `backend/entry.ts` 实现 `startBackend(config): Promise<BackendHandle>`，其中运行句柄负责 `dispatch({ cmd, args })`、事件订阅及 `shutdown()`。共享实现分别用于桌面子进程入口和开发 CLI；Electron 版候选进程优先评估 `utilityProcess`，独立开发使用 Node。验证 Forge 包内入口路径及 Electron 内置 `node:sqlite`。 [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)
- [ ] 保留 `POST /rpc`、`GET /events` 的返回、Bearer、Host/Origin 校验和 WebSocket 首帧鉴权。共享就绪帧的版本、随机端口和认定规则；桌面选用 utility process 时，经私有 MessagePort 传握手与关闭信号，standalone 保留 stdin/stdout 入口。桌面状态仍由现有 supervisor 管理。发布版只有生产命令和事件，测试控制入口只进入测试构建。
- [ ] 接入启动超时、连接代次、退避、事件丢帧和恢复。确认 `stream:ready`、`stream:lagged` 和序号在重连时触发原有刷新语义、已发送写请求不自动重放。补 main 强退、子进程崩溃、重启时端口更新和旧事件隔离测试。utility process 的父进程消失与后代回收能力须实测，必要时采用受监护的子进程启动方式。
- [ ] 开发和 CI 提供 Rust/TypeScript 引擎选择，发布版继续走已验证 Rust。使用内存测试 dispatcher 验证完整协议，随后在真实 SQLite 后接入业务；记录两套进程在相同夹具上的启动与内存基线。

## 任务 3 · SQLite、跨版本锁及凭据

- [ ] 在 `backend/storage/` 移植 migration 与 repository。对齐 `schema_migrations`、WAL、foreign keys、事务边界、JSON 列和排序。测试对旧库的读取、最早兼容版本的升级、写入后旧版打开、事务中断回滚，以及整数与时间戳边界。检查 `PRAGMA integrity_check` 和外键；测试备份使用 SQLite 一致性快照或完全退出后的目录快照。
- [ ] 在打开数据库前持有与 Rust `try_lock_exclusive()` 互认的 OS 文件锁。先用签名旧版与候选进程做两个方向的真实竞争测试，同时验证崩溃后自动释放。若采用 Swift helper，helper 持锁至控制管道关闭并负责超时清理；测试锁持有者异常退出时 backend 停写并退出。Electron 单实例锁独立用于窗口聚焦。
- [ ] 定义 `CredentialStore.read(ref)`、`write(ref, value)`、`remove(ref)`，沿用服务名、账号引用、fallback 文件结构和旧项读写顺序。在 `native/macos/` 优先做签名 Swift helper 探针，验证读取旧 Rust 客户端创建的 Provider/Bot Keychain 项。helper 只接受固定服务及凭据操作，经私有管道传输，避免秘密出现在命令行、renderer 或日志。验证签名后的最终产物及实际授权流程；禁止用 fallback 掩盖升级测试失败。若旧 ACL 必须由原身份导入，再单独设计一次性迁移并做签名实测。
- [ ] 开发和测试凭据走隔离目录，发布环境单独验证只存在 Keychain 的旧项和只存在 fallback 的旧项。通过任务 1 的旧库、占锁、凭据夹具与包内探针后再允许候选后端接触真实用户目录。

## 任务 4 · 迁移工作区、历史、文件和 Provider

- [ ] 移植工作区、会话、历史、标题和设置等 RPC。校验现有 ID、归档/删除、空值与排序、历史消息还原、fork 的来源标识。将依赖 Codex 的 fork 和建议下一步纳入任务 5 的端到端验证。
- [ ] 移植 workspace 文件搜索、路径解析、另存为、Git 命令和结构化 diff。复用 Electron 已有的原生文件操作。对照中文及空格路径、符号链接、净化后的路径解析、嵌套目录、未跟踪文件、二进制文件及任务级变更基线。
- [ ] 移植 CC Switch provider 发现、配置变更监听/去抖、默认项、模型目录与诊断脱敏。测试官方账户、自定义 endpoint、API key 引用、配置热刷新和 provider 配置代次隔离。与工作区正在进行的模型目录修改对齐后，更新契约表。
- [ ] 运行两引擎的工作区、会话、文件、Git 和 Provider 对照测试。浏览器和桌面通过本阶段的已迁功能，不完整功能仍在 Rust 默认入口提供。

## 任务 5 · 迁移 Codex Runtime 和对话行为

- [ ] 将 `codex app-server` 包装为 `CodexRuntime.start(spec)`、`request(method, params)`、`stop()`。使用 stdio 帧解析、请求 ID、超时和退出清理，按现有配置构造 cwd、HOME、CODEX_HOME 与 provider 环境；按运行时及配置代次处理复用和轮换。使用 mock 覆盖分片帧、异常帧、迟到回复和退出。
- [ ] 迁移 session resume/fork、turn stream、附件、中断、审批、任务状态、消息缓存、token 用量、请求诊断和活动队列。复核历史任务恢复、发送中重启、重复审批与 provider 切换。按原应用状态定义使失败 turn 收尾，恢复时不重放发送。
- [ ] 确认退出能回收 Codex 和受管后代，Finder 启动可找到 Codex/Git，真实 Codex 对话、会话 fork 和至少一次审批/中断通过。验证后在隔离数据目录提供 TypeScript Electron 试用入口。

## 任务 6 · 迁移静态预览、Bot 与测试链

- [ ] 对照静态站点枚举、启停、访问 URL、端口冲突、绑定范围和静态资源服务。保留原有路径约束和链接交互，验证符号链接和目录边界、退出释放端口。
- [ ] 对照 WeChat Bot QR 登录、取消、轮询重连、绑定与解绑、消息日志、去重、请求路由、临时报告和工具服务。用 mock 服务覆盖乱序、重复投递和失败恢复，在隔离账号上跑一次真实登录及会话往返。凭据仍走任务 3 的存储接口。
- [ ] 将 `e2e/helpers/`、`e2e-desktop/` 的编译准备改为 TypeScript 后端与 Node mock。沿用浏览器保留真实后端的测试模式和桌面 test-main 的专用控制方式。逐项替换 Rust 集成测试的业务覆盖；覆盖表中每个未移植用例需要注明原因和替代证据。
- [ ] 运行前端、后端、浏览器与 Electron 全量回归，两引擎对照覆盖表无空项。候选包和 fixture 已能在不安装 Cargo 的环境执行。

## 任务 7 · 切换默认引擎并发布候选包

- [ ] 从 Forge 移除 Rust daemon 资源路径和 Cargo 构建钩子，打包 TypeScript 入口及已验证的 macOS helper。图标迁至 `assets/`。保留 Electron 安全配置和 bundle ID。部署包按目标架构完成签名、公证和 Gatekeeper 验证。
- [ ] 用签名旧 Electron+Rust 包创建历史与凭据夹具，完全退出后原地升级。验证任务 3 的锁、数据和只存在于 Keychain 的旧凭据。再验证工作区、Git、Codex、静态预览、Bot、退出与重启。额外执行 Tauri → 新版的回退夹具检查，覆盖仍在旧壳的用户。
- [ ] 演练新版写入新数据后重装旧 Electron+Rust 包，检查数据库与凭据可读。若旧版无法读新增数据，先导出或归档新版目录，再恢复升级前备份；在发布记录中说明旧版回退会丢失哪些新数据。若公证、旧凭据、回退或功能门槛失败，继续发布已验证引擎。
- [ ] 候选验证通过后将开发、CI 和发布默认切到 TypeScript。保留旧签名安装包、校验值、对应源码标签和回退说明，观察约定的候选通道后再清理 Rust 源码。

## 任务 8 · 删除 Rust 与 Tauri 的最后引用

- [ ] 删除 `crates/`、`src-tauri/`、`Cargo.toml`、`Cargo.lock`、`.cargo/`。删除 Tauri 前确认 Forge 与应用图标已迁走，Rust 测试覆盖已转移。清理共享脚本时保留新 macOS 签名逻辑使用的 `scripts/signing-identity.sh`。
- [ ] 清理 `package.json`、锁文件、Forge、Vite watch、TS/E2E 配置、编辑器配置、CI 和 dev/build/smoke/upgrade 脚本里的 Tauri、Cargo、Rust daemon、Rust mock 路径与测试环境变量。保留现行启动入口的兼容语义，替换 `test:rust` 为 `test:backend`，让 `test:all` 覆盖两套 E2E。升级脚本通过指定的旧版签名安装包读取基线，避免回依赖 `target/debug`。
- [ ] 更新 `docs/architecture.md`、`docs/packaging.md` 和 `scripts/README.md`。历史迁移计划保留，注明当前生效的开发与发布步骤。
- [ ] 在全新工作树且无 Cargo、rustc、Rust 构建缓存的环境完成 `pnpm install --frozen-lockfile`、`pnpm test:all`、`pnpm electron:build`。从签名安装包运行 `pnpm electron:smoke`，检查包内文件及运行进程。扫描版本控制文件和发布配置，确认 Rust/Tauri 只出现在历史与回退资料中。将资源和脚本清理作为独立提交。

## 发布门槛

| 项目 | 通过条件 |
|---|---|
| 兼容性 | RPC、事件、旧库和凭据对照证据齐备，关键业务真实冒烟通过 |
| 生命周期 | 后端崩溃、Electron 强退、重启与跨版本竞争不会遗留写进程或破坏数据库 |
| 回退 | 可获取签名旧包及源码标签，签名包升级并回退的演练通过 |
| 清理 | 全新无 Rust 环境可安装依赖、测试、打包，发布包无 Rust daemon，仓库无活跃 Cargo/Tauri 入口 |

最先实施任务 1，并在大量业务移植前完成任务 3 的 SQLite、锁和旧 Keychain 签名探针。首个可使用的里程碑是任务 5 完成后，Electron 在隔离目录中通过 TypeScript 后端打开旧会话并完成实际 Codex 对话。
