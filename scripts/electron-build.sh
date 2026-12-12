#!/bin/sh
set -eu

# Build the macOS Electron app and DMG for one architecture.
# Usage: pnpm electron:build [arm64|x64]
arch=${1:-arm64}
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

case "$arch" in
  arm64|aarch64) target=aarch64-apple-darwin ;;
  x64|x86_64) target=x86_64-apple-darwin ;;
  *) echo "不支持的 Electron 架构：$arch（首版只验证 arm64）" >&2; exit 1 ;;
esac

cd "$root"
pnpm build
node scripts/build-electron.mjs
sh scripts/build-electron-daemon.sh "$target"

. scripts/signing-identity.sh
identity=$(orbit_signing_identity)
export APPLE_SIGNING_IDENTITY="$identity"
export ORBIT_CODESIGN_IDENTITY="$identity"
export ORBIT_DAEMON_RESOURCE="$root/electron-resources/orbit-daemon"
export ORBIT_ELECTRON_ARCH="$arch"

pnpm exec electron-forge make --platform darwin --arch "$arch"
