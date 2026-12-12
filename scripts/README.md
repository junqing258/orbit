# macOS signing

`.cargo/config.toml` runs Orbit through `run-signed.sh` for `cargo run` and
`pnpm tauri:dev`. `pnpm tauri:build`, `pnpm tauri build`, and `pnpm tauri bundle`
use `tauri.sh` to pass the same certificate selection to Tauri's bundle signer.
The application identifier remains `com.orbit.desktop`.

Both entry points share `signing-identity.sh`: `APPLE_SIGNING_IDENTITY` takes
priority, followed by `ORBIT_CODESIGN_IDENTITY`, then the first available Apple
Development or Developer ID Application certificate. Fingerprints are resolved to
certificate names for Tauri. Missing certificates and explicit ad-hoc signing (`-`)
stop the build. Other platforms and Cargo test executables pass through unchanged.

Keep the same certificate across builds. After switching from an ad-hoc build,
authorize the signed application once with “Always Allow”. Local Apple Development
signing preserves identity; public distribution still requires Developer ID signing
and notarization. Direct `pnpm exec tauri build` bypasses the wrapper, so supply
`APPLE_SIGNING_IDENTITY` explicitly in that case.

## Electron packaging

`pnpm electron:build` calls `electron-build.sh`, which builds the renderer and
main/preload bundles, builds the target-architecture daemon through
`build-electron-daemon.sh`, and then runs Electron Forge with the same
`signing-identity.sh` selection. The daemon is signed first with
`com.orbit.desktop`, Hardened Runtime, and a timestamp; Forge then signs the
outer app and creates the DMG. `pnpm electron:smoke` starts the packaged app
against an isolated `HOME` and completes one real daemon conversation.

After the release gates pass, `run-signed.sh`, `tauri.sh`, and the Tauri
workspace member can be removed together once no shared script consumer
remains. Keep `signing-identity.sh` for Electron packaging.
