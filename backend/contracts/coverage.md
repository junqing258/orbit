# TypeScript 后端协议覆盖表

> 基线：Rust `orbit_app::dispatch`、`electron/rpc-allowlist.ts` 与 `src/lib/ipc/client.ts`。
> 本表登记每个 RPC 的实现位置和现有测试证据。`直接` 表示按命令名调用；
> `模块` 表示测试覆盖其底层实现，但未经过 HTTP 命令层；`缺口` 表示当前没有自动化证据，
> 需在发布门槛或后续任务中补测。

传输契约（`POST /rpc`、`GET /events`、Bearer、Host/Origin、首帧鉴权、`stream:ready`、
`stream:lagged` 与序号）由 `backend/transport.ts` 与 `backend/transport.test.ts`、
`electron/daemon.test.ts` 覆盖。事件名与负载见 `docs/architecture.md` 第 4 节。

## 命令

| 命令 | 实现 | 测试证据 |
|---|---|---|
| `workspace_list` | `storage/db.ts` | 直接：`backend/commands.test.ts`、`backend/transport.test.ts` |
| `workspace_add` | `storage/db.ts` | 直接：`backend/commands.test.ts`、`backend/transport.test.ts`、`e2e/orbit.e2e.spec.ts` |
| `workspace_rename` | `storage/db.ts` | 直接：`backend/commands.test.ts`；模块：`storage/db.test.ts` |
| `workspace_remove` | `storage/db.ts` | 模块：`storage/db.test.ts`（workspace/session/message CRUD）；E2E：`e2e/sidebar-projects.e2e.spec.ts`（项目菜单删除） |
| `workspace_search_files` | `workspace/composer.ts` | 模块：`workspace/workspace.test.ts`（文件/目录排序、忽略目录） |
| `slash_commands_list` | `workspace/composer.ts` | 模块：`workspace/workspace.test.ts`（项目与用户 prompts/skills） |
| `workspace_git_branch` | `workspace/git.ts` | 模块：`workspace/workspace.test.ts`（Git 状态）；缺口：分支读取无直接用例 |
| `session_list` | `storage/db.ts` | 直接：`backend/transport.test.ts`、`e2e/session-control.e2e.spec.ts` |
| `session_create` | `storage/db.ts` | 直接：`backend/commands.test.ts`、`backend/transport.test.ts` |
| `session_fork` | `agent-service.ts`、`storage/db.ts` | 模块：`storage/db.test.ts`（连续 fork）、`backend/kernel/kernel.test.ts`（非法 fork 边界） |
| `session_rename` | `storage/db.ts` | 模块：`storage/db.test.ts`（手动标题与重开）；E2E：`e2e/session-actions.e2e.spec.ts` |
| `session_archive` | `storage/db.ts` | 模块：`storage/db.test.ts`（归档/删除保留其他历史）；E2E：`e2e/session-actions.e2e.spec.ts` |
| `session_delete` | `storage/db.ts` | 同上；`storage/db.test.ts` 覆盖活动会话拒绝删除 |
| `session_get_messages` | `storage/db.ts` | 直接：`backend/transport.test.ts`、`e2e/session-control.e2e.spec.ts`、`e2e-desktop/orbit.desktop.spec.ts` |
| `session_suggest_next_step` | `agent-service.ts` | 模块：`backend/commands.test.ts`（有效/无效输出） |
| `provider_list` | `providers/ccswitch.ts`、`state.ts` | 模块：`providers/ccswitch.test.ts`；E2E：`e2e/orbit.e2e.spec.ts`（供应商切换） |
| `provider_refresh` | `providers/ccswitch.ts`、`providers/watcher.ts` | 模块：`providers/ccswitch.test.ts`；缺口：watch/去抖无直接用例 |
| `provider_set_default` | `storage/db.ts`、`state.ts` | 直接：`e2e/orbit.e2e.spec.ts`；模块：`storage/db.test.ts`（默认模型隔离） |
| `ccswitch_open` | `commands.ts`（外部程序） | 缺口：仅系统启动包装，需人工冒烟 |
| `provider_test` | `providers/test-conn.ts` | 缺口：真实网络连接测试，发布前用真实/自定义 endpoint 冒烟 |
| `provider_list_models` | `providers/test-conn.ts`、`kernel/catalog.ts` | 模块：`backend/kernel/kernel.test.ts`（模型目录与探测）；缺口：命令层无直接用例 |
| `agent_send_turn` | `agent-service.ts`、`kernel/adapter.ts` | 直接：`backend/transport.test.ts`；E2E：`e2e/orbit`、`session-control`、`conversation`、`composer-commands` |
| `agent_interrupt_turn` | `agent-service.ts`、`kernel/adapter.ts` | 模块：`backend/kernel/kernel.test.ts`（中断慢轮次）；E2E：`e2e/conversation.e2e.spec.ts`（停止） |
| `agent_respond_approval` | `agent-service.ts`、`kernel/adapter.ts` | 直接：`e2e/approval-queue.e2e.spec.ts`；模块：`backend/kernel/kernel.test.ts`（审批往返） |
| `approval_list_pending` | `agent-service.ts` | 模块：`agent-service.ts` 状态路径由审批 E2E 间接覆盖；缺口：断线恢复命令层无直接用例 |
| `runtime_list` | `state.ts`（RuntimePool） | 模块：`backend/kernel/kernel.test.ts`（供应商环境隔离、崩溃隔离）；E2E：`e2e/orbit.e2e.spec.ts`（Runtime 状态） |
| `request_route_list` | `state.ts` | 直接：`e2e/request-diagnostics.e2e.spec.ts`（真实一轮路由） |
| `runtime_stop` | `state.ts`、`kernel/adapter.ts` | 模块：`backend/kernel/kernel.test.ts`（崩溃/退出清理）；缺口：命令层无直接用例 |
| `file_action` | `workspace/paths.ts`、`electron/native` | 直接：`backend/commands.test.ts`（resolve/read）、`e2e/message-links.e2e.spec.ts`、`e2e/desktop-native.e2e.spec.ts` |
| `file_copy` | `workspace/paths.ts` | 直接：`backend/commands.test.ts`、`e2e/message-links.e2e.spec.ts` |
| `diff_workspace_status` | `workspace/git.ts` | 模块：`workspace/workspace.test.ts`（状态、任务基线隔离）；E2E：`e2e/orbit.e2e.spec.ts`（结构化 Diff） |
| `diff_get_file_hunks` | `workspace/git.ts` | 模块：`workspace/workspace.test.ts`（hunk、增删、二进制/空侧） |
| `settings_get` | `storage/db.ts` | 直接：`backend/commands.test.ts`、`backend/transport.test.ts` |
| `settings_update` | `storage/db.ts`、`static/manager.ts` | 直接：`backend/commands.test.ts`（设置与静态配置重应用、webSearch 归一化、系统提示词持久化） |
| `prompt_defaults_get` | `kernel/context.ts` | 直接：`backend/commands.test.ts` |
| `web_search_status` | `commands.ts`、`storage/credentials.ts` | 直接：`backend/commands.test.ts` |
| `web_search_set_key` | `commands.ts`、`storage/credentials.ts` | 直接：`backend/commands.test.ts` |
| `web_search_test` | `commands.ts`、`kernel/tools/web-search.ts` | 直接：`backend/commands.test.ts`；模块：`backend/kernel/web-search.test.ts` |
| `kernel_capabilities` | `kernel/tools/bash.ts` | 直接：`backend/kernel/backend-kernel.test.ts` |
| `static_server_status` | `static/manager.ts` | 模块：`static/manager.test.ts`（端口回退、目录重定向、越界拦截） |
| `static_server_restart` | `static/manager.ts` | 同上；E2E：静态预览面板用例 |
| `static_site_list` | `static/manager.ts`、`static/catalog.ts` | 模块：`static/manager.test.ts`（列出/发布/删除） |
| `static_site_publish_path` | `static/manager.ts` | 模块：`static/manager.test.ts`（发布并暴露 URL） |
| `static_site_delete` | `static/manager.ts`、`static/catalog.ts` | 模块：`static/manager.test.ts` |
| `static_site_clear` | `static/manager.ts` | 模块：`static/manager.test.ts` |
| `bot_channel_list` | `bot/service.ts`、`storage/db.ts` | 直接：`e2e/bot.e2e.spec.ts`（扫码/状态/保存） |
| `bot_wechat_qr_start` | `bot/service.ts`、`bot/wechat.ts` | E2E 通过测试注入；缺口：真实 iLink 扫码需隔离账号冒烟 |
| `bot_wechat_qr_cancel` | `bot/service.ts` | 缺口：等待真实二维码/取消流程冒烟 |
| `bot_channel_update` | `bot/service.ts`、`storage/db.ts` | 直接：`e2e/bot.e2e.spec.ts`；模块：`storage/db.test.ts`（渠道/绑定/日志往返） |
| `bot_channel_connect` | `bot/gateway.ts`、`bot/wechat.ts` | 模块：`bot/bot.test.ts`（命令解析/格式/工具 schema）；缺口：长轮询重连需 mock/真实账号冒烟 |
| `bot_channel_disconnect` | `bot/gateway.ts` | 同上 |
| `bot_channel_unbind` | `bot/service.ts`、`storage/db.ts` | 模块：`storage/db.test.ts`（绑定唯一性）；缺口：命令层无直接用例 |
| `bot_message_logs` | `bot/service.ts`、`storage/db.ts` | 模块：`storage/db.test.ts`（去重日志）；缺口：命令层无直接用例 |
| `bot_bindings_list` | `bot/service.ts`、`storage/db.ts` | 模块：`storage/db.test.ts`；缺口：命令层无直接用例 |

## 旧 crate 迁移归属

| Rust 归属 | TypeScript 归属 | 证据 |
|---|---|---|
| `orbit-daemon` | `backend/entry.ts`、`backend/transport.ts` | `backend/transport.test.ts`、`electron/supervisor.test.ts` |
| `orbit-core` | `backend/types.ts`、`backend/state.ts`、`backend/events.ts` | `backend/transport.test.ts`、各业务测试 |
| `orbit-app` | `backend/commands.ts`、`backend/agent-service.ts`、`backend/bot/`、`backend/static/` | 本表命令证据 |
| `orbit-storage` | `backend/storage/`、`native/macos/` | `storage/db.test.ts`、`storage/credentials.test.ts` |
| `orbit-runtime-kernel` | `backend/kernel/` | `backend/kernel/*.test.ts` |
| `orbit-provider-ccswitch` | `backend/providers/` | `providers/ccswitch.test.ts` |
| `orbit-git` | `backend/workspace/git.ts` | `workspace/workspace.test.ts` |
| `orbit-static-server` | `backend/static/` | `static/manager.test.ts` |
| `orbit-bot` | `backend/bot/` | `bot/bot.test.ts`、`storage/db.test.ts`、`e2e/bot.e2e.spec.ts` |
| `orbit-testkit` | `testkit/mock-llm-server.ts`、`backend/**/*.test.ts`、`e2e/`、`e2e-desktop/` | 全量测试链 |

## 未自动化与发布门槛

以下项目依赖真实凭据、旧安装包或外部网络，保留为发布记录中的实机证据，而不是单元测试：

- 旧 Rust 客户端创建、只存在于 Keychain 的 Provider/Bot 凭据读取。
- 旧 Electron+Rust 签名包的原地升级与回退（`pnpm electron:verify-upgrade`
  配合 `ORBIT_OLD_ELECTRON_APP` 与历史数据库夹具）。
- 真实模型端点冒烟、真实 CC Switch 配置热刷新。
- 真实微信 iLink 扫码、取消、长轮询重连与消息往返。
- Developer ID 签名、公证与 Gatekeeper 验证（需要发布证书与公证凭据）。
