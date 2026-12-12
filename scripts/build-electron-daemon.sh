#!/bin/sh
set -eu

# Build the daemon for the requested Electron architecture and place it where
# Forge's extraResource picks it up. Signing happens before the outer app so
# the nested binary keeps its own identifier and hardened runtime.
target=${1:-aarch64-apple-darwin}
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
resource_dir="$root/electron-resources"
resource="$resource_dir/orbit-daemon"

case "$target" in
  aarch64-apple-darwin|x86_64-apple-darwin) ;;
  *) echo "不支持的 daemon 目标架构：$target" >&2; exit 1 ;;
esac

cd "$root"
cargo build --locked --release -p orbit-daemon --target "$target"

mkdir -p "$resource_dir"
cp "$root/target/$target/release/orbit-daemon" "$resource"
chmod +x "$resource"

. "$root/scripts/signing-identity.sh"
identity=$(orbit_signing_identity)

/usr/bin/codesign \
  --force \
  --sign "$identity" \
  --identifier com.orbit.desktop \
  --options runtime \
  --timestamp \
  "$resource"
/usr/bin/codesign --verify --strict "$resource"

/usr/bin/file "$resource"
/usr/bin/codesign -d -r- "$resource"
/usr/bin/codesign -dv --verbose=4 "$resource"
