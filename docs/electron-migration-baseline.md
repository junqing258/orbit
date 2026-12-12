# Electron 迁移基线（任务 1）

> 记录日期：2026-12-12。实施计划见 `docs/superpowers/plans/2026-12-12-electron-migration.md`。

## 目标与版本

| 项目 | 基线 |
|---|---|
| 目标架构 | macOS Apple Silicon（`aarch64-apple-darwin`） |
| 开发机 | macOS 27.2.1 |
| 现有桌面壳 | Tauri 2.13.0（`tauri-build` 2.8.0，`@tauri-apps/cli` 2.13.0） |
| 现有打包文档基线 | macOS 11（`docs/packaging.md`） |
| Electron | 45.7.0（Chromium 156，Node.js 24.23.0） |
| Electron Forge | 8.0.1 |
| 实际 macOS 下限 | macOS 13（Ventura）。Electron 38 移除 macOS 11，Electron 44 移除 macOS 12 |

Electron 45 的实际下限高于现有 Tauri 包的 macOS 11 基线。发布前需要在
`docs/packaging.md` 中明确 macOS 11/12 用户的升级安排，或按现有分发需求评估
更低版本的 Electron。Intel（`x86_64-apple-darwin`）未纳入首版必验范围。

## 实施时保留的工作区改动

以下 5 个文件在迁移开始前已有未提交改动，实施期间保持原样：

- `crates/orbit-app/src/commands.rs`
- `crates/orbit-runtime-codex/src/adapter.rs`
- `crates/orbit-testkit/src/bin/mock_codex.rs`
- `crates/orbit-testkit/tests/integration_suite.rs`
- `src/features/chat/ChatPane.tsx`

## 基线测试结果

| 命令 | 结果 | 说明 |
|---|---|---|
| `pnpm typecheck` | 通过 | |
| `pnpm test` | 通过，22 个文件 / 157 个用例 | |
| `pnpm test:rust` | 失败 1 项（任务 2 已修复） | `orbit-daemon --test daemon` 的 `standalone_binary_rejects_a_second_instance_and_exits_gracefully`；子进程 stdout 中 tracing 启动日志先于 `orbit-daemon listening on` 输出。任务 2 将 daemon 日志统一写入 stderr 后恢复通过 |
| `pnpm test:e2e` | 30 通过 / 2 失败 | `composer-commands`（切换模型性能提醒）与 `conversation`（审批权限/供应商模型选择）；与工作区未提交的 provider model 刷新改动相关的既有失败，Electron 改动不触及这些路径 |

后续任务不得把上述既有失败计入回归；daemon 的 ready 行输出顺序已在任务 2 中修正。
