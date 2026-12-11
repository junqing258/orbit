# macOS development signing

`.cargo/config.toml` runs Orbit through `run-signed.sh` when using `cargo run`
or `pnpm tauri:dev` on macOS. The runner signs the linked executable with a
certificate and the fixed identifier `com.orbit.desktop` before launching it.
This preserves its Keychain identity across rebuilds, unlike linker ad hoc signing.
Other Cargo executables, including tests, pass through unchanged.

The runner selects the first available Apple Development or Developer ID Application
identity. Set `ORBIT_CODESIGN_IDENTITY` to a certificate fingerprint to select one
explicitly. Without an identity it stops with instructions rather than silently
launching Orbit with an unstable signature. Other platforms are unaffected.

After switching from an ad hoc build, restart Orbit and authorize the new signed
identity once with “Always Allow”. Keep using the same certificate on subsequent
builds. Packaged release builds need their own bundle signing configuration.
