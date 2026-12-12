# Orbit Electron 迁移实施计划

> **实施状态（2026-12-13）**
> 任务 1–6 的代码、构建链路与本地自动化验证已完成：Electron 窗口与安全协议、daemon sidecar、
> preload RPC/事件桥、supervisor 生命周期、原生文件/对话框、Forge DMG、打包版冒烟和
> Tauri 数据升级/回退读取均已通过。任务 7 中仍待发布环境完成的门槛：
> Developer ID 签名与公证、真实 Codex 会话、Keychain 旧项实机读取、Finder/Dock 手动检查、
> 以及完整的签名 Tauri → Electron → Tauri 安装演练。因此 `src-tauri` 和 Tauri 发布入口仍保留。

> 执行本计划时使用 superpowers:executing-plans。任务按依赖顺序实施，每个任务完成验证后单独提交。

**目标**　交付可从 Tauri 版原地升级的 macOS Electron 桌面版，覆盖现有业务和桌面操作，并保留可验证的回退路径。

**架构**　React renderer 经 preload 调用 Electron main。Main 负责窗口、原生能力和 Rust daemon 的生命周期，经 loopback 转发现有 HTTP RPC 与 WebSocket 事件。浏览器开发和 Playwright 继续直连 daemon。

**技术栈**　Electron、Electron Forge、TypeScript、React/Vite、pnpm、Rust/Cargo、SQLite、Vitest、Playwright。

**设计依据**　[现有架构](../../architecture.md)、[daemon 拆分方案](../../daemon-split-plan.md)、[Tauri 打包与数据目录](../../packaging.md)。

## 范围与决策

- 首版以 macOS Apple Silicon 为必验目标。Intel 是否进入首发由现有分发需求决定。若现有用户依赖 Intel，完成独立 x64 包验证后再切换该渠道。Windows、Linux、自动更新与后端重写放在后续版本。
- 沿用业务 RPC 命令、参数、错误和事件语义，沿用 Rust 的 SQLite 路径、锁、凭据查找与文件路径解析。Electron 的 `userData` 只存壳层状态。
- 发布版使用随包 daemon，监听随机 loopback 端口。开发 Electron 支持显式连接外部本地 daemon。自管开发和测试进程强制使用临时数据库、凭据目录和独立 Electron 用户目录。
- 选型时记录 Electron、Forge 和 Node 的锁定版本及最低 macOS 版本。当前仓库打包文档的基线为 macOS 11，选型后验证实际下限。如果支持范围收窄，发布前明确旧系统用户的升级安排。 [Electron 版本发布记录](https://releases.electronjs.org/)
- 保留 Tauri 构建入口直到签名候选包的数据升级、回退和功能验证完成。过渡期两个桌面壳共用同一后端锁，测试时各用独立数据目录。
- 实施时保留工作区已有的对话、Codex adapter 和测试改动。记录基线测试结果，按任务暂存文件或补丁。

## 文件分工

| 路径 | 职责 |
|---|---|
| `electron/main.ts`、`electron/preload.ts`、`electron/tsconfig.json`（新增） | 窗口、应用生命周期、桥接和独立类型检查 |
| `electron/daemon.ts`、`electron/native.ts`（新增） | 子进程管理、RPC/事件转发、原生操作 |
| `src/lib/ipc/desktop-contract.ts`、`src/lib/ipc/desktop.ts`（新增） | 共享类型和 Electron/Tauri/Web 桌面能力适配 |
| `src/lib/ipc/client.ts`、`src/lib/ipc/types.ts` | 业务 facade、传输选择和事件分发，沿用现有业务类型 |
| `crates/orbit-daemon/src/main.rs`、`crates/orbit-daemon/tests/desktop_process.rs`（后者新增） | 桌面进程协议及生命周期验证 |
| `vite.config.ts`、`package.json`、`pnpm-lock.yaml` | 开发与构建入口、依赖和 Vite 注入策略 |
| `forge.config.cjs`、`scripts/build-electron-daemon.sh`（新增） | 构建目标架构 daemon、资源收录、签名与 DMG |
| `e2e-desktop/orbit.desktop.spec.ts`、`e2e-desktop/fixtures.ts`、`electron/test-main.ts`、`playwright.desktop.config.ts`（新增） | Electron 进程测试、隔离 fixture 和测试专用 main 入口 |
| `vitest.electron.config.ts`、`electron/daemon.test.ts`（新增） | Node 环境下的 main 与 supervisor 测试 |
| `crates/orbit-app/src/state.rs`、`crates/orbit-storage/src/credentials.rs` | 向桌面开发实例显式注入临时凭据存储 |
| `docs/packaging.md`、`docs/architecture.md`、`scripts/README.md` | 更新开发、发布、安装和回退说明 |

## 审查重点

| 场景 | 预期 | 任务 |
|---|---|---|
| Main 异常退出或 daemon 卡住 | 后端锁释放，Codex 子进程回收，重启可用 | 2、4 |
| daemon 重启后序号归零，旧连接还在投递 | 忽略旧连接，刷新当前状态，无重复发送 | 3、4 |
| 含空格、中文、以连字符开头的文件名 | 正确打开和另存为，取消操作保持原行为 | 5 |
| 已签名 Tauri 留下的 Keychain 项 | 已签名 daemon 能按原凭据引用读取；记录系统授权行为 | 6、7 |
| 双开或旧版仍占用数据目录 | 第二个 Electron 实例聚焦原窗口；跨壳冲突可诊断 | 4、7 |

## 任务 1 · 建立基线和 Electron 构建入口

- [x] 记录目标架构、当前 Tauri 版本、macOS 基线和五个已有改动涉及的文件。运行 `pnpm typecheck`、`pnpm test`、`pnpm test:rust`、`pnpm test:e2e`，归档结果并标记既有失败。
- [x] 固定 Electron/Forge 版本。保持现有 React/Vite 构建命令，新增 `electron:dev` 与 `electron:typecheck`。Main、preload 的产物输出到独立目录，preload 输出为可被沙箱加载的单个 CommonJS 文件。
- [x] 创建窗口并加载专用的 Vite 开发模式。禁用 Electron 模式下的 `daemonBootstrap()`，使 renderer 读不到部署 daemon 凭据。浏览器模式及 Tauri 过渡入口继续使用现有连接方式。
- [x] 配置 `BrowserWindow` 为 1360×860、最小 960×640，启用 `contextIsolation`、`sandbox`、`webSecurity`，关闭 Node 集成。发布构建通过受限自定义协议服务 Vite 静态资源，校验资源路径位于产物目录，配置 CSP，阻止非应用页面导航和新窗口。将开发 HMR 策略限制在开发模式。 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security/)
- [x] 在 `app.ready` 前注册 `app://orbit` 为 `standard: true, secure: true`，保留 CSP 检查。协议仅接受 `app://orbit` 的 GET/HEAD 和构建目录内资源。发布 CSP 通过响应头下发，基线如下；开发 HMR 另用仅允许本地 Vite HTTP/WS 来源的策略。将主题初始化移到同源外部脚本，保持首次绘制前执行。 [Electron protocol API](https://www.electronjs.org/docs/latest/api/protocol)

  ```text
  default-src 'self'; script-src 'self'; connect-src 'self';
  style-src 'self' https://fonts.googleapis.com;
  style-src-attr 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com;
  img-src 'self' data: https:; object-src 'none';
  base-uri 'none'; frame-ancestors 'none';
  ```

  用发布构建验证首次主题、Inter、Popover 定位、Bot 二维码、Markdown HTTPS 图片、Mermaid 和剪贴板。如果 Mermaid 注入的 SVG 样式被拦截，将样式纳入本地资源，或将例外限定到所用样式指令并记录原因。保留 `script-src 'self'`。验证剪贴板处于安全上下文且可通过用户操作复制。
- [x] 新建 Node 环境的 `vitest.electron.config.ts`，显式包含 `electron/**/*.test.ts`。新增 `test:electron:unit`，将它加入 `test:all`；`electron:typecheck` 同时检查 main、preload 和测试源码。用一个可发现的最小测试验证 Node 项目接线。Renderer 测试继续由现有 `pnpm test` 运行。
- [x] 验证 `pnpm electron:typecheck`、`pnpm build` 和 `pnpm electron:dev`。检查窗口渲染、HMR、沙箱与 preload 加载。在浏览器模式确认原 daemon bootstrap 生效。单独提交脚手架。

## 任务 2 · 为打包 daemon 增加桌面进程协议

**接口**　`orbit-daemon --desktop-sidecar` 从 stdin 读取一行 `{"version":1,"token":"…"}`。成功绑定后 stdout 输出一行 `{"type":"ready","version":1,"url":"http://127.0.0.1:<port>"}` 并刷新。Main 持续持有 stdin；EOF 表示父进程退出或请求关闭。

- [x] 在 `desktop_process.rs` 加入 `desktop_sidecar_ready_and_parent_eof`、`desktop_sidecar_rejects_invalid_bootstrap`、`desktop_sidecar_reports_data_lock_conflict`。使用临时目录和真实子进程。断言就绪协议、RPC 鉴权、错误非零退出、关闭 stdin 后可再次使用同一目录。
- [x] 运行 `cargo test -p orbit-daemon --test desktop_process`，确认新增用例因缺少桌面模式而失败。
- [ ] 在 `main.rs` 实现模式分支，限制启动帧大小、校验版本和令牌，固定端口为 0、关闭测试路由、使用空 Origin 白名单。发布版沿用默认数据目录。为桌面开发入口增加显式的临时凭据存储配置，随临时数据库目录传到 AppState，从而将 fallback 文件放进该目录并禁用该实例的系统 Keychain。当前 fallback 路径独立于 `--data-dir`，验证只读取和写入沙盒凭据文件。发布进程固定禁用此开发选项。桌面模式日志走 stderr，令牌不进入 argv、stdout 或日志。普通 CLI 保留原环境变量、参数和输出。
- [ ] 将 EOF 与 SIGTERM/SIGINT 汇入现有 `DaemonHandle::shutdown()`。在宣布就绪前安装退出监听。补测正在执行任务时关机，确认运行时、静态服务及 Bot 正常停止。
- [x] 执行 `cargo test -p orbit-daemon` 和 `pnpm test:integration`，验证桌面模式和原 CLI，用独立提交交付。

## 任务 3 · 迁移 RPC 和事件传输

**共享接口**　preload 独立发布可选的 `window.orbitDesktopTransport: DesktopTransport` 和 `window.orbitDesktopNative: NativeDesktop`。两者分别检测，类型定义都在 `desktop-contract.ts`。

```ts
export type EventEnvelope = { event: string; payload: unknown; seq: number };
export type BackendStatus = "starting" | "ready" | "disconnected" | "failed";

export interface DesktopTransport {
  rpc(cmd: string, args: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: EventEnvelope) => void): () => void;
  getBackendStatus(): Promise<BackendStatus>;
  onBackendStatus(listener: (status: BackendStatus) => void): () => void;
}
```

- [x] 建立传输回归测试。验证 `workspaceList` 保持 `workspace_list` 命令和响应，daemon 错误保留可读消息。测试 ready、lagged、序号缺口、重连序号重置、退订及 StrictMode 重复订阅。新增 `src/lib/ipc/client.test.ts`，在没有 `__ORBIT_DAEMON__` 时只装传输桥，调用真实 workspace store 的加载方法并断言数据写入 store、事件及恢复回调均已订阅。再验证只装原生 mock 时 RPC 与事件仍走真实 Web 传输接口。用 `pnpm test -- src/lib/ipc/client.test.ts` 验证新增断言。
- [x] Main 实现 `orbit:rpc`、`orbit:backend-status` IPC 处理，以及 `orbit:event`、`orbit:backend-status-changed` 推送。校验当前窗口的受信任主 frame，拒绝未知业务命令和测试路由。允许列表依据当前 `ipc` facade 和 daemon dispatcher 核对。HTTP 目的地固定为主进程配置的 loopback 地址。使用 JSON 可序列化的返回值，维持现有 `ok/data/error` 语义。
- [x] Main 持有连接和令牌，WebSocket 打开后沿用首帧鉴权，按当前 200 ms 至 5 s 的退避策略重连。关闭旧连接时丢弃其迟到事件。为新 renderer 或页面 reload 保证一次初始状态同步，后续 `stream:ready`、`stream:lagged` 和序号断点继续触发现有的刷新逻辑。业务写请求遇到连接中断时返回错误，由用户决定是否重试。
- [x] Preload 用 `contextBridge` 暴露方法和退订函数，剥离 Electron 事件对象。在 `client.ts` 定义 `hasDaemonRuntime() = hasDesktopBridge() || daemonConnection() !== null`，其中 `hasDesktopBridge()` 只检测传输桥。分别在 `call`、`onEvent`、`onBackendRecovered` 选择 Electron 与 Web/Tauri 传输，桥存在即登记监听，ready 后同步。
- [ ] 给 main 的 `orbit:rpc` 接入启动状态提供的当前就绪 promise。传输单测注入该 promise，任务 4 由实际 supervisor 提供。处于 `starting` 时等待同一轮就绪，且沿用该轮 15 秒总超时；失败时返回可读错误。若请求发出前连接已换代，返回断开错误。已发送的请求由断开错误结束。测试 `App.tsx` 挂载即发出的首批读取能在 ready 后成功，以及超时退出、重启期间刷新和写请求去重。
- [x] 执行 `pnpm electron:typecheck`、`pnpm typecheck`、`pnpm test` 和 `pnpm test:e2e -- e2e/daemon-reconnect.e2e.spec.ts`，单独提交传输迁移。

## 任务 4 · 管理 daemon 与窗口生命周期

**接口**　`DaemonSupervisor.start(): Promise<void>` 在就绪后完成，`stop(): Promise<void>` 幂等并等待所拥有子进程退出。外部模式只开关连接。

- [x] 用假子进程或临时 daemon 测试启动超时、就绪前退出、错误握手、重启换端口、同时退出和重启、启动双实例。Node 用例放在 `electron/daemon.test.ts` 并运行 `pnpm test:electron:unit`。桌面 E2E 独立配置 `testDir: "./e2e-desktop"`，新增 `test:e2e:electron`，用两个配置分别执行 `--list` 确认用例互斥。
- [x] 开发模式启动已构建的本地 daemon；发布模式从 `process.resourcesPath/orbit-daemon` 解析可执行文件。使用直接 spawn 与参数数组；每次自管启动生成随机令牌，通过 stdin 握手。发布版使用明确的配置，忽略开发后端 URL、令牌、端口和测试开关。自管开发启动前创建临时数据与凭据目录。开发外连需成对提供本地 URL 和令牌，手动外连的 daemon 由启动者负责隔离和签名。
- [x] 启动超时设为 15 秒，握手校验版本、协议和 loopback 地址。启动或运行失败时，窗口显示失败原因与重试入口。运行中异常退出允许自动重启一次；启动失败或再次退出时等待用户重试。显示数据锁冲突的具体原因。日志记录生命周期与退出状态，过滤凭据。
- [x] 由 `requestSingleInstanceLock()` 将第二实例请求交给现有窗口。macOS 关闭窗口时保持应用存活，Dock 激活恢复窗口。退出时停止接收新调用，取消重连、关闭连接及 stdin，等待最多 5 秒；必要时终止受管 daemon 的进程组并等待退出。验证 Codex 等子进程都在清理范围，若现有启动方式有脱离进程组的子进程，在 Rust 运行时补齐回收。验证 main 崩溃时 EOF 触发 daemon 清理。
- [x] 落实下面的桌面 E2E 契约，测试走正式 preload、IPC 和 supervisor，测试控制入口放在独立的 main 测试构建。
- [ ] 执行 `pnpm test:e2e:electron`。冒烟覆盖启动、历史列表、流式对话、中断与审批、杀掉 daemon 后重连、退出后二次启动；用 mock Codex 做可重复断言，再手动跑一次实际 Codex 会话。单独提交。

### Electron E2E 契约

- 每个用例用 Playwright Electron launcher 启动测试入口，创建独立临时根目录。传入 `HOME`、`CODEX_HOME`、`PATH`（前置含 mock Codex 的 bin）、工作区和数据目录。复用浏览器 fixture 的 mock Codex 准备逻辑；测试设置也显式指向 mock 二进制，避免读取真实用户配置。Main 在 ready 和单实例锁之前配置独立的 `userData`，真实开发实例使用另一目录。用同一测试 `userData` 的第二进程验证锁。
- `electron/test-main.ts` 只由测试脚本编译，在 `ORBIT_E2E=1` 时调用共享的 `startDesktop(dependencies)` 装配测试控制。测试进程通过 Playwright 的 main `electronApp.evaluate` 调用控制对象，renderer 使用正式桥接。此入口及任何控制对象均不进入 Forge 发布产物，发布接受环境变量时也无法启用它。
- 测试控制提供 `setDialogResults({ directory, files, savePath, application })`、`seedWorkspace(rootPath)`、`seedSession(workspaceId)`、`killDaemon()`、`restartDaemon()`。对话框在 main 的原生适配器注入返回值，取消使用与生产一致的空结果。创建工作区和会话走正常业务 RPC；历史消息用 mock Codex 真实发一轮生成。Main 测试入口持有 supervisor 引用；`killDaemon()` 触发正式自动恢复，`restartDaemon()` 对应显式重试，页面和 fixture 不读取监听端口或令牌。桌面 daemon 的 `/test/*` 路由保持关闭。
- 测试按状态事件或 UI 等待 ready，结束时关闭 Electron、等待 daemon 退出和锁释放，再清理临时目录。测试证明断线后实际进程更换、数据仍可读且写请求没有重放。

## 任务 5 · 替换原生能力

**共享接口**　`NativeDesktop` 通过独立的原生桥提供。定义 `hasNativeDesktop()` 为 Electron 原生桥或 Tauri 原生能力可用，UI 使用此谓词。

```ts
interface NativeDesktop {
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[]>;
  openExternal(url: string): Promise<void>;
  fileAction(input: {
    path: string;
    workspaceId: string | null;
    action: "open" | "reveal" | "vscode" | "choose_app" | "save_as";
  }): Promise<string | null>;
}
```

- [x] 为控制器与组件补充回归。断言取消选目录返回 `null`，取消多选返回 `[]`，取消另存为或打开方式无副作用；验证中文、空格和以连字符开头的文件名，普通锚点留在页内，外部 URL 走桌面能力，静态预览 HTTP 链接能打开。验证非 HTTP(S) 外链和非主 frame 的请求被拒绝。
- [x] 用 Electron `dialog` 和 `shell` 实现原生操作。文件路径由 daemon 的 `file_action` 解析，另存为拿到用户选择的目标后走 `file_copy`。用 `shell.openPath`、`shell.showItemInFolder` 和 `shell.openExternal` 处理默认打开、定位和外链。macOS 按 Rust 返回的 VS Code 应用路径或对话框选中的 `.app` 调用系统 `open`，传参数数组并校验目标应用。将 Tauri 实现收口进过渡适配器。
- [x] 更新 `MessageLink.tsx`、`MessageLinkMenu.tsx`、`StaticPreviewPanel.tsx`、`WorkspaceActions.tsx` 和 `ChatPane.tsx` 的运行时判断与调用。保留 Web 降级行为，浏览器 E2E 仅注入 `window.orbitDesktopNative` 的原生 mock，保留 `window.__ORBIT_DAEMON__` 及真实 daemon 覆盖。将 Electron 标题区设为可拖动区，为按钮、输入和菜单保留可点击区域；过渡期保留 Tauri 所需标记。
- [x] 附件按钮在 Electron 走 `pickFiles()`，使用对话框返回的完整路径。Electron 若接收文件输入或拖放，通过 preload 的 `getPathForFile(file: File): string` 调用 `webUtils.getPathForFile`，空结果提示无法读取本地路径；桌面附件不能用文件名冒充路径。Web 保留现有降级。Electron E2E 选择临时目录中的附件并断言真实 daemon 收到完整路径；覆盖取消、多选和空路径。 [Electron webUtils](https://www.electronjs.org/docs/latest/api/web-utils)
- [ ] 执行 `pnpm typecheck`、`pnpm test`、`pnpm test:e2e` 和 `pnpm test:e2e:electron`。手动核对选择应用、Dock、标题区和 Finder 定位。单独提交。

## 任务 6 · 生成可分发的 macOS 安装包

- [x] 新增 `pnpm electron:build` 和 Forge macOS DMG 配置。保留产品名 Orbit、应用图标与 bundle ID `com.orbit.desktop`。版本使用包元数据，发布时核对当前 Tauri 版本与 Cargo workspace 版本。
- [x] 打包脚本按目标架构构建 `cargo build --locked --release -p orbit-daemon --target <target>`，首个目标为 `aarch64-apple-darwin`。资源目录放置可执行的 `orbit-daemon`，与 Electron 架构匹配。若需 Intel，使用 `x86_64-apple-darwin` 产出独立包并实机验证。检查构建产物不含开发环境配置、测试数据库、令牌或 mock Codex。
- [ ] 使用现有发布渠道的 Developer ID 和 Team ID，为 daemon、Electron helpers 与外层应用签名并完成公证。将资源中的 daemon 按现有 `scripts/run-signed.sh` 使用的身份签名，并扩展为发布所需的 Hardened Runtime 和时间戳。签名命令为 `codesign --force --sign "$ORBIT_CODESIGN_IDENTITY" --identifier com.orbit.desktop --options runtime --timestamp "$daemonPath"`。在外层 app 签名前完成此步骤，配置 Forge/osx-sign 保留该签名或以相同 identifier/Team ID 重签。证书和公证凭据从发布环境注入。 [Electron 签名指南](https://www.electronjs.org/docs/latest/tutorial/code-signing)
- [ ] 执行 `file` 核验架构，执行 `codesign --verify --strict` 核验 daemon，执行 `codesign -d -r- "$daemonPath"` 和 `codesign -dv --verbose=4 "$daemonPath"`，与旧版签名 Tauri 可执行文件对比 designated requirement、identifier、Team ID 并记录差异。确认最终包内 daemon 仍为 `com.orbit.desktop` 后，再执行 `codesign --verify --deep --strict` 核验应用、`spctl -a -vv -t exec` 与 `xcrun stapler validate` 验证交付物。用 Finder 启动候选包，验证 Codex CLI 与 Git 查找、静态预览、退出和重启。将安装包、校验结果与支持的系统范围记入候选发布记录。单独提交打包链路。

## 任务 7 · 升级验证、回退和切换

- [ ] 使用签名 Tauri 版造升级夹具。创建工作区、历史会话、Provider 配置、Keychain 凭据引用和 Bot 绑定。关闭旧版与后台进程，备份数据目录和旧版安装包。以应用退出后的目录快照作为数据库回退基线，另行记录 Keychain 的访问与授权行为。
- [ ] 安装签名 Electron 候选包，沿用 macOS 默认 Orbit 数据目录和凭据服务名。验证历史会话、Provider 测试和实际对话、Bot 凭据读取和绑定。用测试用户和只写入 Keychain 的凭据夹具验证，读取前后均检查该引用未出现在 fallback 文件。记录首次 Keychain 授权及授权后的再次启动。签名属性一致是发布检查项，真实旧项读取是独立的发布门槛。用目录副本验证占锁时的错误以及数据恢复。实际数据验证期间保留凭据的现有保存方式。
- [ ] 完成发布回归。运行 `pnpm test:all`、`pnpm electron:typecheck`、`pnpm test:e2e:electron`、`pnpm electron:build`。用发布候选包手动验证附件、会话切换、审批、停止生成、Git diff、静态预览、Provider 和 Bot。记录 Tauri 与 Electron 的安装体积、冷启动与空闲内存，并注明采样机器、系统版本和测量方法。
- [ ] 演练回退。关闭 Electron 并确认 daemon 退出、锁可获取，安装上一版签名 Tauri 包并验证原会话可打开。若数据库版本发生不向后兼容的变化，先归档升级后目录，再恢复升级前快照；记录回退时可能需要保留的升级后新会话。将回退步骤写入 `docs/packaging.md`。
- [ ] 通过发布门槛后，将 Electron 设为默认桌面开发和发布入口，保留浏览器工作流。一次独立清理提交移除 `src-tauri`、Cargo workspace 成员、Tauri 依赖、专用打包脚本和适配器；依据 `scripts/README.md` 和 `.cargo` 配置核对共享签名脚本引用，保留仍有消费者的工具。更新架构、打包和运行文档，重跑发布回归。保留旧版签名安装包作为回退产物。

## 发布门槛

| 检查项 | 通过条件 |
|---|---|
| 业务兼容 | 现有前端、Rust、浏览器 E2E 与 Electron 回归均通过；真实 Codex 会话完成一次流式回复 |
| 数据兼容 | 签名旧版 → 签名新版 → 签名旧版的实机演练完成；会话与凭据经过验证 |
| 进程与权限 | 单实例、退出、崩溃恢复、IPC 校验、外链协议和开发凭据隔离均有测试证据 |
| 分发 | 目标系统和架构安装成功；签名、公证与 Gatekeeper 检查通过 |
| 回退 | 旧版产物、升级前备份和恢复步骤齐备；任一发布门槛未通过时保留 Tauri 发布入口 |

实施顺序为任务 1 → 2 → 3 → 4 → 5 → 6 → 7。第一个里程碑在任务 4 结束，交付能完成实际对话并恢复后端连接的 Electron 开发版。任务 7 的升级演练使用任务 6 的签名候选包。
