# Orbit scripts

## Development

- `pnpm dev` starts Vite on `127.0.0.1:1420`.
- `pnpm dev:daemon` compiles `dist-electron/backend.cjs` and runs the
  TypeScript backend on `127.0.0.1:43917` with the development token
  `orbit-dev-token`; the browser dev page connects to it.
- `pnpm electron:dev` builds the Electron main/preload bundles, starts Vite,
  and launches the desktop shell. The shell owns the backend lifecycle.
- `pnpm native:build` compiles the macOS Keychain and `flock` helpers
  (`native/macos/bin/`). Requires only the Swift toolchain from Xcode.

## Tests

- `pnpm test` — renderer unit/component tests (Vitest + jsdom).
- `pnpm test:backend` — TypeScript backend unit and integration tests.
- `pnpm test:electron:unit` — Electron main/preload unit tests.
- `pnpm test:e2e` — browser E2E against a real backend process.
- `pnpm test:e2e:electron` — packaged-shell-style desktop E2E.
- `pnpm test:all` runs the typecheckers and all of the above.

The E2E fixtures start the backend from `dist-electron/backend.cjs` and use
`testkit/mock-llm-server.ts` as the local model endpoint; no external CLI or
local Rust toolchain is required.

## macOS signing

`signing-identity.sh` selects the certificate used by the Electron build.
`APPLE_SIGNING_IDENTITY` takes priority, followed by
`ORBIT_CODESIGN_IDENTITY`, then the first available Apple Development or
Developer ID Application certificate. Fingerprints are resolved to certificate
names. Missing certificates and explicit ad-hoc signing (`-`) stop the build.

Keep the same certificate across builds. After switching from an ad-hoc build,
authorize the signed application once with “Always Allow”. Local Apple
Development signing preserves identity; public distribution still requires
Developer ID signing and notarization.

## Packaging

`pnpm electron:build [arm64|x64]` calls `electron-build.sh`, which:

1. builds the renderer (`pnpm build`),
2. bundles `electron/main.ts`, `electron/preload.ts` and `backend/entry.ts`
   into `dist-electron/`,
3. compiles and signs the macOS native helpers,
4. runs Electron Forge with `signing-identity.sh`, embedding `backend.cjs` and
   the helpers as extra resources, signs the outer app, and creates the DMG.

`pnpm electron:smoke` starts the packaged app against an isolated `HOME` and
completes one real backend conversation. `pnpm electron:verify-upgrade` reads a
seeded data directory through the packaged app and then through a rollback
reader. Set `ORBIT_OLD_ELECTRON_APP=/Applications/Orbit-old.app` to use the
backend embedded in a signed old package as the rollback reader; otherwise the
current TypeScript backend is used.
