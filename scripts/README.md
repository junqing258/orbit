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
