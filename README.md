# Orbit

内置独立 Agent 内核的桌面 Coding Agent 工作台，集中管理本地项目、会话和模型供应商。使用 Electron、React 与 TypeScript 构建，支持 OpenAI Responses、OpenAI Chat Completions 与 Anthropic Messages 三种协议，无需安装任何外部 CLI。

## 界面预览

### 项目与会话

在侧边栏切换项目和会话，在工作区发送任务、查看流式回复、Markdown 与代码块。

![Orbit 项目与会话界面](docs/screenshots/conversation.png)

### 设置与供应商

统一配置供应商、内核审批/沙箱、界面外观、静态预览和微信 Bot。供应商配置由 CC Switch 管理，Orbit 只读同步。

![Orbit 设置与供应商管理界面](docs/screenshots/settings.png)

> 截图来自实际运行的前端与隔离测试后端，会话内容由测试 mock 模型服务生成；设置截图展示未配置 CC Switch 时的状态。

## 主要功能

- **项目与多会话管理**：添加本地项目，创建、切换和恢复会话。
- **Agent 任务交互**：流式回复、Markdown、代码高亮、内置 bash 沙箱、工具执行与权限审批。
- **多协议模型供应商**：读取 CC Switch 的 Codex 与 Claude Code 供应商配置（Responses / Chat Completions / Anthropic Messages），支持会话中跨模型与跨协议切换。
- **工作区辅助面板**：查看文件、Git Diff 和运行状态，支持静态页面预览。
- **本地存储**：通过 SQLite 保存项目、会话和配置。
- **微信 Bot**：通过 Bot 连接与管理 Agent 任务。

## 快速开始

当前桌面打包流程面向 macOS，其他平台的构建支持以实际脚本为准。

### 环境准备

- Node.js 24+（使用内置 `node:sqlite`）与 pnpm。
- Git；macOS 开发需要 Xcode Command Line Tools，用于编译 Swift 原生 helper。
- 至少配置一个 API 供应商（CC Switch 或自定义供应商）；独立内核不依赖本机 Codex CLI。

### 启动桌面开发环境

```sh
pnpm install --frozen-lockfile
pnpm native:build
pnpm electron:dev
```

启动后添加本地项目并创建会话。请在「设置」中确认默认供应商、审批策略与沙箱模式。

### 浏览器开发

在两个终端分别启动后端与前端：

```sh
# 终端一：TypeScript 后端
pnpm dev:daemon
```

```sh
# 终端二：Vite 前端
pnpm dev
```

访问 `http://127.0.0.1:1420`。浏览器开发后端默认监听 `127.0.0.1:43917`；桌面模式由 Electron 管理后端生命周期。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm build` | 前端类型检查与生产构建 |
| `pnpm typecheck` | 前端类型检查 |
| `pnpm backend:typecheck` | 后端类型检查 |
| `pnpm electron:typecheck` | Electron 类型检查 |
| `pnpm test` | 前端单元与组件测试 |
| `pnpm test:backend` | 后端单元与集成测试 |
| `pnpm test:electron:unit` | Electron 单元测试 |
| `pnpm test:e2e` | 浏览器端到端测试 |
| `pnpm test:e2e:electron` | 桌面端到端测试 |
| `pnpm test:e2e:live` | 使用真实 DeepSeek Flash 的 Agent 集成测试 |
| `pnpm test:all` | 运行脚本定义的类型检查与测试集合 |
| `pnpm electron:build arm64` | 构建 macOS Apple Silicon 应用与 DMG |
| `pnpm electron:build x64` | 构建 macOS Intel 应用与 DMG |

macOS 打包需要可用的签名证书，可参考 `scripts/README.md` 与 `docs/electron-release-candidate.md`。

### 真实模型集成测试

通过运行环境提供 `DEEPSEEK_API_KEY` 后执行 `pnpm test:e2e:live`。用例在临时工作区验证源码修复、拒绝越界写入后的回退，以及重启 daemon 后续跑原会话。文件读写用例要求 Agent 读取两份 JSON、编写并运行报表脚本，再由测试程序替换输入、独立复跑并验证结果。默认关闭思考模式，设置 `ORBIT_LIVE_THINKING=1` 可用思考模式运行同一用例。每次运行会调用付费 API，串行执行且关闭测试重试。

使用 `pnpm test:e2e:live -g 'invokes'` 单独验证工具调用。需要将 `officecli`、`unzip` 和已配置的 `ego-browser` 加入 PATH。用例验证 Agent 通过 officecli 创建并回读 DOCX，以及通过 ego-browser 操作本机测试页面并提取点击后显示的随机值。

可靠性用例的诊断文件 `deepseek-live.json` 位于 `test-results/live/` 的用例目录内，包含请求次数、模型返回的 token 用量、路由、审批决定和命令退出码。

## 构建打包

```sh
# 构建 macOS Apple Silicon 应用与 DMG
pnpm electron:build arm64
# 构建 macOS Intel 应用与 DMG
pnpm electron:build x64
# 构建 macOS Universal 应用与 DMG
pnpm electron:build universal
# 构建 Windows x64 应用与 NSIS 安装包
pnpm electron:build win-x64
# 构建 Linux x64 应用与 AppImage
pnpm electron:build linux-x64
```

## 项目结构

```text
src/          React 界面与状态管理
backend/      Fastify + TypeScript 后端、独立 Agent 内核、存储与工作区能力
electron/     Electron 主进程、preload 与后端生命周期管理
native/       macOS 原生 helper
scripts/      开发、构建、签名与验证脚本
e2e/          浏览器端到端测试
e2e-desktop/  Electron 桌面端到端测试
testkit/      mock LLM 服务等测试工具
docs/         设计文档与界面截图
```

## 更多文档

- [产品需求](docs/superpowers/plans/prd.md)
- [技术架构](docs/architecture.md)
- [独立内核规划](docs/superpowers/plans/independent-kernel-plan.md)
- [开发与测试脚本说明](scripts/README.md)
- [Electron 发布候选验证](docs/electron-release-candidate.md)
