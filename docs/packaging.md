# Orbit 打包与分发指南

| 项目 | 内容 |
|---|---|
| 适用范围 | macOS 桌面版（Tauri 2） |
| 文档版本 | V1.0 |
| 日期 | 2026-12-12 |
| 关联文档 | `docs/architecture.md`、`docs/daemon-split-plan.md` |

本文档说明如何把当前代码打包成可运行的 macOS 应用（`.app`）和安装镜像（`.dmg`），包括版本管理、内嵌后端的行为、代码签名与公证，以及常见问题排查。

---

## 1. 快速开始

### 1.1 前置条件

| 依赖 | 要求 | 检查命令 |
|---|---|---|
| macOS | 11 或更高（当前产物的最低系统版本） | `sw_vers` |
| Xcode Command Line Tools | 编译与签名需要 | `xcode-select -p` |
| Node.js | 建议 20+ | `node -v` |
| pnpm | 项目使用 pnpm 锁文件 | `pnpm -v` |
| Rust | stable 工具链 | `rustc -vV`、`cargo -V` |

Tauri CLI 已作为 devDependency 安装在项目内，不需要全局安装。

首次打包前安装依赖：

```bash
cd /path/to/orbit
pnpm install
```

### 1.2 一条命令完成打包

```bash
pnpm tauri:build
```

该命令等价于 `tauri build`，会依次完成：

1. 执行 `beforeBuildCommand`：`pnpm build`，即 `tsc --noEmit && vite build`，前端产物写入 `dist/`；
2. 以 release 模式编译 Rust 桌面壳与全部 workspace crate；
3. 根据 `src-tauri/tauri.conf.json` 的 `bundle.targets: "all"` 生成 macOS 的 `.app` 和 `.dmg`。

### 1.3 产物位置

Cargo workspace 的 target 目录在仓库根目录，因此打包结果位于：

```
target/release/bundle/macos/Orbit.app
target/release/bundle/dmg/Orbit_<版本>_<架构>.dmg
```

当前版本的示例（Apple Silicon）：

```
target/release/bundle/macos/Orbit.app
target/release/bundle/dmg/Orbit_0.0.1_aarch64.dmg
```

- `.app` 可以直接拖入 `/Applications` 运行；
- `.dmg` 是面向用户分发的安装镜像，双击挂载后把 Orbit 拖入 Applications 即可。

`dist/`、`target/`、`src-tauri/gen/` 都是生成目录，已加入 `.gitignore`，不要提交。

---

## 2. 打包链路与配置

关键配置在 `src-tauri/tauri.conf.json`：

```json
{
  "productName": "Orbit",
  "version": "0.0.1",
  "identifier": "com.orbit.desktop",
  "build": {
    "beforeDevCommand": "pnpm dev",
    "devUrl": "http://localhost:1420",
    "beforeBuildCommand": "pnpm build",
    "frontendDist": "../dist"
  },
  "bundle": {
    "active": true,
    "targets": "all"
  }
}
```

| 配置 | 作用 |
|---|---|
| `productName` | 应用名，决定 `Orbit.app` 与 DMG 的文件名 |
| `version` | 打包版本号，出现在 DMG 文件名和 `Info.plist` 中 |
| `identifier` | Bundle Identifier，同时决定 Keychain 凭据的归属（见 `crates/orbit-storage/src/credentials.rs`），发布后不要随意修改 |
| `beforeBuildCommand` | 打包前自动构建前端 |
| `frontendDist` | 前端产物目录，打包时嵌入应用资源 |
| `bundle.targets` | macOS 上 `"all"` 表示 `.app` + `.dmg` |

桌面壳本身很薄：`src-tauri/src/lib.rs` 负责启动窗口并注入后端连接信息，业务逻辑全部在 `crates/` 中。

---

## 3. 常用打包方式

### 3.1 只打某一种包

带参数时建议直接调用 `tauri` 脚本：

```bash
# 只要 .app
pnpm tauri build --bundles app

# 只要 .dmg
pnpm tauri build --bundles dmg

# 只编译 release 二进制，不做 bundle
pnpm tauri build --no-bundle

# 构建 debug 版本的 bundle（排查打包问题用）
pnpm tauri build --debug
```

> 注意：不要写成 `pnpm tauri:build -- --bundles app`。pnpm 会把字面量 `--` 一起传给 Tauri，Tauri 会把它当作 runner 参数，命令实际会执行完整构建而不是只打 `.app`。

`--bundles` 在当前 macOS 上可选值为 `app`、`dmg`。

### 3.2 指定 CPU 架构

默认只为当前主机架构构建。这台开发机是 `aarch64-apple-darwin`（Apple Silicon）。

构建 Intel 版本：

```bash
rustup target add x86_64-apple-darwin
pnpm tauri build --target x86_64-apple-darwin
```

构建同时支持 Intel 和 Apple Silicon 的通用包：

```bash
rustup target add x86_64-apple-darwin
pnpm tauri build --target universal-apple-darwin
```

产物会写到对应 target 子目录，例如：

```
target/universal-apple-darwin/release/bundle/macos/Orbit.app
target/universal-apple-darwin/release/bundle/dmg/Orbit_0.0.1_universal.dmg
```

> `universal-apple-darwin` 需要 `aarch64-apple-darwin` 和 `x86_64-apple-darwin` 两个 target 都已安装。

### 3.3 只构建前端

如果只想确认 TypeScript 和前端构建是否通过：

```bash
pnpm typecheck   # tsc --noEmit
pnpm build       # typecheck + vite build
```

`pnpm build` 不生成桌面应用。

---

## 4. 版本与元信息

发布新版本时至少同步修改以下两处：

1. `src-tauri/tauri.conf.json` 的 `version` —— 决定 DMG 文件名与 `Info.plist` 版本；
2. 根目录 `Cargo.toml` 中 `workspace.package.version` —— Rust crate 版本。

建议两者保持一致，例如都改为 `0.1.0`。DMG 文件名和 `Info.plist` 中的版本取自 `tauri.conf.json`，Rust crate 版本不参与 bundle 命名。

其他注意事项：

- `identifier`（`com.orbit.desktop`）同时用于 Keychain 凭据服务和窗口 capability，发布后修改会导致用户需要重新授权或丢失凭据绑定，非必要不要改。
- 应用图标位于 `src-tauri/icons/`，由 `bundle.icon` 引用；更换图标后重新打包即可。
- 当前没有配置自动更新（updater）或 sidecar 外部二进制。

---

## 5. 发布版的运行机制

打包后的 Orbit 是**单进程应用**，理解这一点对测试和排障很重要。

### 5.1 内嵌后端

`src-tauri/src/lib.rs` 在未设置 `ORBIT_DAEMON_URL` / `ORBIT_DAEMON_TOKEN` 时，会在应用进程内启动 `orbit-daemon`：

- 监听 `127.0.0.1` 的随机端口；
- 每次启动生成随机令牌；
- 把连接信息通过初始化脚本注入为 `window.__ORBIT_DAEMON__`；
- 应用退出时关闭内嵌服务。

因此打包时**不需要**额外拷贝 `orbit-daemon` 二进制，`tauri.conf.json` 中也没有 `externalBin` 或 sidecar 配置。

### 5.2 数据目录与单实例锁

macOS 上默认数据目录为：

```
~/Library/Application Support/Orbit/
├── orbit.db      # SQLite 数据库
└── orbit.lock    # 单实例文件锁
```

- 后端启动时会对 `orbit.lock` 加独占锁，拿不到锁会报错退出，提示已有实例在使用数据目录。
- 开发用的独立 `orbit-daemon` 如果使用默认数据目录，同样会占用这把锁。此时再启动发布版 Orbit，发布版会因锁冲突退出。先停止开发服务，或用 `ORBIT_DAEMON_DATA_DIR` 给开发服务指定独立目录。
- 同一份数据目录不能被两个后端同时写入，这是预期行为，不是打包缺陷。

### 5.3 不要误连开发后端

如果启动应用的环境中设置了：

```bash
ORBIT_DAEMON_URL=http://127.0.0.1:43917
ORBIT_DAEMON_TOKEN=orbit-dev-token
```

桌面壳会连接这个外部开发服务，而不是启动内嵌后端。如果开发服务没有运行，页面会连不上后端。

验证发布版是否使用内嵌服务时，请确保这两个变量未设置：

```bash
env -u ORBIT_DAEMON_URL -u ORBIT_DAEMON_TOKEN \
  "/Applications/Orbit.app/Contents/MacOS/Orbit"
```

从 Finder 双击启动通常不会继承终端环境变量；从终端直接运行二进制时才需要特别注意。

### 5.4 日志

发布版通过 `tracing` 输出到 stdout/stderr。从 Finder 启动时看不到终端输出；排查问题可以从终端运行：

```bash
"/Applications/Orbit.app/Contents/MacOS/Orbit"
```

或提高日志级别：

```bash
RUST_LOG=debug "/Applications/Orbit.app/Contents/MacOS/Orbit"
```

---

## 6. 代码签名与公证

### 6.1 当前状态

`scripts/run-signed.sh` 通过 `.cargo/config.toml` 为开发运行签名；
`pnpm tauri:build`、`pnpm tauri build`、`pnpm tauri bundle` 通过 `scripts/tauri.sh`
把稳定证书传给 Tauri，由 Tauri 在生成 DMG 前完成应用签名。

两者共用 `scripts/signing-identity.sh`，选择顺序为：

1. `APPLE_SIGNING_IDENTITY`；
2. `ORBIT_CODESIGN_IDENTITY`（支持证书指纹）；
3. 钥匙串中第一个有效的 Apple Development 或 Developer ID Application 证书。

没有证书时直接报错，不再静默生成 ad-hoc 签名的包。建议固定指定同一证书，
避免安装新证书后自动选择发生变化。直接运行 `pnpm exec tauri build` 会绕过脚本，
此时需自行设置 `APPLE_SIGNING_IDENTITY`。

Apple Development 证书适合本机验证和保持 Keychain 身份；正式对外分发仍需
Developer ID 签名与公证。首次从 ad-hoc 版本切换后可能仍需授权一次。

### 6.2 内部测试分发

未签名/未公证的包在另一台 Mac 上首次打开时会被 Gatekeeper 拦截。内部测试可以：

- 右键点击应用 →「打开」→ 再次确认；或
- 在测试机上去除隔离属性（仅限内部可信包）：

```bash
xattr -dr com.apple.quarantine /Applications/Orbit.app
```

不要把这种方式作为正式分发方案。

### 6.3 Developer ID 签名与公证

正式分发需要：

1. Apple Developer Program 账号；
2. 钥匙串中的 **Developer ID Application** 证书；
3. Team ID；
4. App 专用密码（或 App Store Connect API Key）。

使用 Apple ID 方式打包：

```bash
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
APPLE_ID="you@example.com" \
APPLE_PASSWORD="xxxx-xxxx-xxxx-xxxx" \
APPLE_TEAM_ID="TEAMID" \
pnpm tauri:build
```

Tauri 会完成：

- 使用指定证书对 `.app` 签名；
- 提交 Apple 公证（notarization）；
- 将公证票据 staple 到应用上；
- 生成可正常通过 Gatekeeper 的 DMG。

CI 环境通常没有预装证书，可以把 `.p12` 以 base64 形式放入 secret，并设置：

```bash
APPLE_CERTIFICATE="<base64 编码的 .p12>"
APPLE_CERTIFICATE_PASSWORD="<p12 密码>"
APPLE_SIGNING_IDENTITY="Developer ID Application: ..."
APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID
```

也可以使用 App Store Connect API Key 公证，具体变量以 Tauri v2 的 macOS 签名文档为准。

如果签名配置写在配置文件里，可以在 `tauri.conf.json` 的 `bundle.macOS` 下设置 `signingIdentity`；环境变量优先级更高，推荐 CI 使用环境变量。

### 6.4 验证签名与公证

```bash
# 查看签名信息
codesign -dv --verbose=4 target/release/bundle/macos/Orbit.app

# 校验签名完整性
codesign --verify --deep --strict --verbose=2 target/release/bundle/macos/Orbit.app

# 校验 Gatekeeper 结果
spctl -a -vvv -t exec target/release/bundle/macos/Orbit.app

# 校验公证票据
xcrun stapler validate target/release/bundle/macos/Orbit.app
```

签名并公证成功的预期结果：

- `codesign -dv` 显示 `Authority=Developer ID Application: ...`，不再是 `Signature=adhoc`；
- `spctl` 输出 `accepted`，来源类似 `Notarized Developer ID`；
- `stapler validate` 输出 `The validate action worked`。

### 6.5 Keychain 提醒

开发期签名使用的是 Apple Development 证书，正式包使用 Developer ID 证书，两者不是同一身份。用户从开发版切换到正式版时，Keychain 可能重新弹出一次授权提示，这是正常现象。

---

## 7. 分发

- 推荐分发 `.dmg`：用户双击挂载后拖入 Applications。
- 也可以直接分发 `.app`（例如压缩成 zip），但 DMG 更符合 macOS 使用习惯，也便于放置安装说明。
- 当前没有配置自动更新；升级需要用户手动下载新版本覆盖安装。
- 分发包必须完成签名和公证，否则 Gatekeeper 会拦截。
- 发布前确认包内没有开发用的环境变量、调试数据或本地数据库。

---

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `tsc --noEmit` 报错，打包中断 | 前端类型检查未通过 | 先运行 `pnpm typecheck` 修复类型错误 |
| `no signing certificate found` | 只影响 `cargo run` / `tauri dev`，`run-signed.sh` 找不到 Apple Development / Developer ID 证书 | 安装证书，或设置 `ORBIT_CODESIGN_IDENTITY` |
| 启动提示「数据目录 ... 已被另一个 Orbit 后端使用」 | 已有发布版实例，或开发用 `orbit-daemon` 占用了默认数据目录 | 退出已有实例；给开发服务设置 `ORBIT_DAEMON_DATA_DIR` |
| 打开后白屏 / 连不上后端 | 环境里设置了 `ORBIT_DAEMON_URL`、`ORBIT_DAEMON_TOKEN`，但外部服务未运行 | 取消这两个变量后启动 |
| `target ... not installed` | 缺少目标架构 Rust target | `rustup target add x86_64-apple-darwin` 等 |
| Gatekeeper 提示「无法打开，因为无法验证开发者」 | 包未签名或未公证 | 正式分发前完成 Developer ID 签名与公证；内部测试右键打开 |
| `spctl` 报 `code has no resources but signature indicates they must be present` | ad-hoc 签名或签名后应用内容被修改 | 使用正确的证书重新打包签名，不要手动修改 `.app` 内容 |
| `--bundles` 参数没生效，仍然执行完整构建 | 使用了 `pnpm tauri:build -- --bundles app`，`--` 被传给 Tauri | 改用 `pnpm tauri build --bundles app` |
| 应用体积异常大 | 使用了 debug 构建或未开启 strip 的 release 构建 | 确认使用默认 `tauri build`，不要加 `--debug` |

---

## 9. 发布检查清单

- [ ] `src-tauri/tauri.conf.json` 与 `Cargo.toml` 的版本号已同步更新
- [ ] `pnpm typecheck` 通过
- [ ] 单元测试与集成测试通过（`pnpm test`、`pnpm test:rust`）
- [ ] `pnpm tauri:build` 成功，确认目标架构正确
- [ ] 针对目标架构已配置 Developer ID 签名与公证
- [ ] `codesign --verify --deep --strict` 通过
- [ ] `spctl -a -vvv -t exec` 返回 `accepted`
- [ ] `xcrun stapler validate` 通过
- [ ] 在一台没有开发环境的 Mac 上做首次启动、创建项目、发送消息的冒烟测试
- [ ] 确认启动时未设置 `ORBIT_DAEMON_URL` / `ORBIT_DAEMON_TOKEN`
- [ ] 检查 DMG 文件名中的版本与架构，上传到发布渠道

---

## 附录：CI 参考

以下仅为 GitHub Actions 的结构示例，证书和密码需通过仓库 Secret 注入：

```yaml
name: release-macos
on: workflow_dispatch

jobs:
  build:
    runs-on: macos-14
    steps:
      - uses: actions/checkout@v4

      - uses: pnpm/action-setup@v4
        with:
          version: 10
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      - uses: dtolnay/rust-toolchain@stable

      - run: pnpm install --frozen-lockfile

      - name: Build, sign and notarize
        env:
          APPLE_CERTIFICATE: ${{ secrets.APPLE_CERTIFICATE }}
          APPLE_CERTIFICATE_PASSWORD: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}
          APPLE_SIGNING_IDENTITY: ${{ secrets.APPLE_SIGNING_IDENTITY }}
          APPLE_ID: ${{ secrets.APPLE_ID }}
          APPLE_PASSWORD: ${{ secrets.APPLE_PASSWORD }}
          APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
        run: pnpm tauri build

      - uses: actions/upload-artifact@v4
        with:
          name: orbit-macos
          path: target/release/bundle/dmg/*.dmg
```

实际使用时请根据团队的分发方式（DMG、zip、私有更新源）调整上传步骤。
