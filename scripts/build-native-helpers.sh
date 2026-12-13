#!/bin/sh
set -eu

# Build the small, signed macOS helpers used by the TypeScript backend.
# Requires only the Swift toolchain that ships with Xcode; no Rust, Cargo or
# network access. Called from electron-build.sh and the development/test
# bootstrap; safe to run repeatedly.
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
out_dir="$root/native/macos/bin"
mkdir -p "$out_dir"

compile() {
  source=$1
  output=$2
  if [ -x "$output" ] && [ "$output" -nt "$source" ]; then
    return 0
  fi
  swiftc -O -o "$output" "$source"
}

compile "$root/native/macos/CredentialHelper.swift" "$out_dir/orbit-credentials"
compile "$root/native/macos/LockHelper.swift" "$out_dir/orbit-lock-helper"

chmod +x "$out_dir/orbit-credentials" "$out_dir/orbit-lock-helper"
echo "native helpers built in $out_dir"
