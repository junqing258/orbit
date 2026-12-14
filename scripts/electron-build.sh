#!/bin/sh
set -eu

# Build the macOS Electron app and DMG.
# Usage: pnpm electron:build [arm64|x64|universal]
arch=${1:-arm64}
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

case "$arch" in
  aarch64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  arm64|x64|universal) ;;
  *) echo "不支持的 Electron 架构：$arch" >&2; exit 1 ;;
esac

cd "$root"
pnpm build
node scripts/build-electron.mjs
sh scripts/build-native-helpers.sh

. scripts/signing-identity.sh
identity=$(orbit_signing_identity)
export APPLE_SIGNING_IDENTITY="$identity"
export ORBIT_CODESIGN_IDENTITY="$identity"
export ORBIT_ELECTRON_ARCH="$arch"

pnpm exec electron-forge make --platform darwin --arch "$arch"
