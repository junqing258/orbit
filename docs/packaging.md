# Orbit 构建、签名与发布

> 当前生产链只依赖 Electron、pnpm/Node、Swift（macOS helper）以及外部 Git/Codex CLI。
> 不需要 Cargo、rustc 或 Rust 构建缓存。历史迁移与回退记录见
> `docs/superpowers/plans/`。

## 1. 环境

| 依赖 | 要求 |
|---|---|
| Node / pnpm | 仓库锁定的 pnpm 版本；Node 24+（包含 `node:sqlite`） |
| Xcode Command Line Tools | `swiftc`，用于 `native/macos/` helper |
| Electron | 45.7.0（devDependency） |
| Codex CLI | 用户机器上的外部工具；路径可在设置中指定 |
| Git | 外部工具，工作区功能依赖 |

```sh
pnpm install --frozen-lockfile
pnpm native:build
```

`pnpm native:build` 生成 `native/macos/bin/orbit-credentials` 与
`orbit-lock-helper`。打包时二者作为 extra resources 进入
`Contents/Resources/`。

## 2. 开发

```sh
pnpm dev            # Vite：http://127.0.0.1:1420
pnpm dev:daemon     # TypeScript 后端：http://127.0.0.1:43917，token orbit-dev-token
pnpm electron:dev   # Electron 窗口 + 自有后端 + Vite
```

浏览器开发直连后端；桌面开发由 Electron main 持有 loopback 连接与令牌。
桌面开发实例使用隔离临时数据目录和 0600 fallback 凭据文件，不读写用户 Keychain。

## 3. 测试与检查

```sh
pnpm typecheck
pnpm backend:typecheck
pnpm test
pnpm test:backend
pnpm test:electron:unit
pnpm test:e2e
pnpm test:e2e:electron
pnpm test:all
```

E2E 的 global setup 会构建 `dist-electron/backend.cjs`、`e2e-dist/test-main.cjs` 和
native helper，并使用 `testkit/mock-codex.mjs`。全部步骤无需 Cargo。

## 4. 打包

```sh
pnpm electron:build arm64
pnpm electron:build x64
```

`scripts/electron-build.sh`：

1. `pnpm build`：类型检查 + renderer 构建；
2. `node scripts/build-electron.mjs`：打包 main/preload/backend 为 CJS；
3. `sh scripts/build-native-helpers.sh`：编译 Swift helper；
4. 读取 `signing-identity.sh` 的证书选择；
5. `electron-forge make --platform darwin --arch <arch>`。

Forge 配置（`forge.config.cjs`）：

- bundle id 保持 `com.orbit.desktop`，图标位于 `assets/icons/`；
- `backend.cjs`、`orbit-credentials`、`orbit-lock-helper` 作为 extra resources；
- `asar` 开启，源码、测试、node_modules、Swift 源码与工具链不进入包；
- 签名时启用 Hardened Runtime，helper 使用独立标识符并带时间戳；
- 配置 `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` 时执行公证。

产物位于 `out/Orbit-<arch>/Orbit.app`，DMG 名称为
`Orbit-<version>-<arch>.dmg`。

## 5. 签名与公证

`scripts/signing-identity.sh` 选择顺序：

1. `APPLE_SIGNING_IDENTITY`
2. `ORBIT_CODESIGN_IDENTITY`
3. 第一张可用的 Apple Development / Developer ID Application 证书

指纹会解析为证书名称。缺少证书、显式 ad-hoc (`-`) 都会失败。发布使用 Developer ID
签名并公证；本地开发可用 Apple Development 证书。切换证书后首次运行需在
“始终允许”中授权一次。

```sh
APPLE_ID=... APPLE_PASSWORD=... APPLE_TEAM_ID=... pnpm electron:build arm64
```

## 6. 冒烟与升级/回退

```sh
pnpm electron:smoke [path/to/Orbit.app]
pnpm electron:verify-upgrade [path/to/Orbit.app] [fixture-home]
```

- `electron:smoke` 在隔离 `HOME` 中启动签名包，校验：后端就绪、生产页面、开发 daemon
  凭据未注入、测试 RPC 不可用、工作区/会话创建、一次真实 mock Codex 流式回复、
  退出后无遗留后端进程。
- `electron:verify-upgrade` 使用已存在的数据库夹具启动新版 Electron，读取旧版 Tauri/
  Electron+Rust 会话，写入新消息，然后关闭应用并用回退读取器检查旧数据与新消息仍可读。
  回退读取器优先使用 `ORBIT_OLD_ELECTRON_APP=/path/Orbit-old.app` 内的
  `Contents/Resources/orbit-daemon`；未提供时使用当前 TypeScript 后端做 schema 级检查。

回退包必须来自签名旧版本；保留其校验值、源码标签与安装包。新版写入的新数据若旧版无法
读取，按发布记录先导出/归档新版数据目录，再恢复升级前的一致性备份。

## 7. 发布门槛

| 项目 | 通过条件 |
|---|---|
| 兼容性 | RPC/事件、旧库与旧凭据对照证据齐备，真实冒烟通过 |
| 生命周期 | 后端崩溃、Electron 强退、重启与跨版本锁不遗留写进程 |
| 回退 | 可获取签名旧包及源码标签，升级与回退演练通过 |
| 清理 | 无 Cargo/rustc 环境可安装依赖、测试、打包；包内无 Rust daemon |
