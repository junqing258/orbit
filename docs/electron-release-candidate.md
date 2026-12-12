# Electron macOS 候选发布记录

> 记录日期：2026-12-13。对应计划 `docs/superpowers/plans/2026-12-12-electron-migration.md` 任务 6。

## 构建信息

| 项目 | 值 |
|---|---|
| 分支 | `feat/daemon-split` |
| 构建命令 | `pnpm electron:build`（arm64） |
| Electron | 45.7.0 |
| Electron Forge | 8.0.1 |
| Rust target | `aarch64-apple-darwin` |
| 应用标识 / 产品名 | `com.orbit.desktop` / Orbit |
| 版本 | 0.0.1（`package.json`、Cargo workspace、`src-tauri/tauri.conf.json` 一致） |
| 数据目录 | `~/Library/Application Support/Orbit/`（与 Tauri 版一致） |
| 最低 macOS | 13（Electron 45 的实际下限） |

## 产物

- `out/Orbit-darwin-arm64/Orbit.app`
- `out/make/dmg/arm64/Orbit-0.0.1-arm64.dmg`

## 验证结果

在 macOS 27.2.1（Apple Silicon）上，用 Apple Development 证书构建并验证：

| 检查项 | 结果 |
|---|---|
| 二进制架构 | `Mach-O 64-bit executable arm64`（主程序与 daemon） |
| 外层应用标识 | `com.orbit.desktop`，Team `M4SKS4TYLP`，Hardened Runtime |
| daemon 标识 | `com.orbit.desktop`，Team `M4SKS4TYLP`，Hardened Runtime |
| `codesign --verify --deep --strict` | 通过（应用与 daemon） |
| Electron entitlements | `com.apple.security.cs.allow-jit` 等默认 entitlements 存在 |
| designated requirement | daemon 与 Tauri 旧版同为 `identifier "com.orbit.desktop"`，同一签名证书与 Team |
| `spctl -a -vv -t exec` | `rejected`（Apple Development 证书，未公证） |
| `xcrun stapler validate` | 无公证票据 |
| 包内检查 | `app.asar` 仅含 `dist/`、`dist-electron/`、`package.json`；无 mock-codex、测试库、令牌、crates、node_modules、forge/vite 配置 |
| 体积 | `.app` 273.4 MB，DMG 128 MB；Tauri 旧包 25 MB / 12 MB |
| 冷启动到输入框可见 | 1.52–3.07 s（Playwright Electron 启动计时；两次采样，第二次为全新构建后首次启动） |
| 空闲内存（输入框可见时） | Electron main 约 197 MB RSS，daemon 约 15 MB RSS |
| 生产渲染 | `app://` 协议，`window.orbitDesktopTransport` 可用，`window.__ORBIT_DAEMON__` 为空 |
| 测试路由 | `test_emit` 经 IPC 被拒绝 |
| 冒烟会话 | 打包版真实 daemon + mock Codex 完成一轮流式回复，退出后 daemon 退出 |
| 升级夹具 | 用 Tauri 相同 Rust 后端创建的旧数据目录被 Electron 读取，旧会话与消息可见 |
| 回退读取 | Electron 新建的消息可由 Rust 后端读取，旧版消息未丢失 |

## 测试回归

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 通过 |
| `pnpm test` | 163 个用例通过 |
| `pnpm test:electron:unit` | 39 个用例通过 |
| `pnpm test:rust` | 全 workspace 通过 |
| `pnpm test:e2e:electron` | 7 个 Electron 用例通过 |
| `pnpm electron:smoke` | 打包版冒烟通过 |
| `pnpm exec playwright test e2e/daemon-reconnect.e2e.spec.ts` | 2 个用例通过 |
| `pnpm test:e2e`（完整浏览器回归） | 31 通过 / 2 失败。失败为 `composer-commands` 与 `conversation`，与工作区未提交的 provider model 刷新改动相关；`sidebar-projects` 在并行满载时偶发失败但本轮通过。Electron 改动不触及这些路径 |

发布门槛要求浏览器 E2E 全绿，因此这些既有失败在发布前必须由对应功能改动修复，
不能计入 Electron 迁移回归。

## 签名门槛

本次开发机只安装了 Apple Development 证书，没有 Developer ID Application 证书，
因此：

- 可以完成 daemon 与应用的签名结构验证；
- `spctl -a -vv -t exec`、`xcrun stapler validate` 和 Gatekeeper 首次启动检查
  必须在发布环境的 Developer ID 证书与公证凭据下复验；
- 该候选包不能作为对外分发版本。

## 已知待办

- Developer ID 签名与公证；
- 在无开发环境的 Mac 上做首次启动、Codex/Git 查找、静态预览和 Finder 定位验证；
- 真实 Codex 会话（非 mock）手动验证；
- Tauri 签名旧版 → Electron 签名新版 → Tauri 旧版的实机升级与回退演练。
