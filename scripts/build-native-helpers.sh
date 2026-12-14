#!/bin/sh
set -eu

# Build the small, signed macOS helpers used by the TypeScript backend.
# Requires only the Swift toolchain that ships with Xcode; no Rust, Cargo or
# network access. Called from electron-build.sh and the development/test
# bootstrap; safe to run repeatedly.
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
out_dir="$root/native/macos/bin"
mkdir -p "$out_dir"
build_dir=$(mktemp -d "$out_dir/.build-XXXXXX")
trap 'rm -rf "$build_dir"' EXIT HUP INT TERM
sdk=$(xcrun --sdk macosx --show-sdk-path)

compile() {
  source=$1
  output=$2
  if [ -x "$output" ] && [ "$output" -nt "$source" ] &&
    lipo "$output" -verify_arch arm64 2>/dev/null &&
    lipo "$output" -verify_arch x86_64 2>/dev/null; then
    return 0
  fi
  name=$(basename "$output")
  for target_arch in arm64 x86_64; do
    xcrun swiftc -O -sdk "$sdk" -target "${target_arch}-apple-macos11.0" \
      -o "$build_dir/$name-$target_arch" "$source"
  done
  lipo -create "$build_dir/$name-arm64" "$build_dir/$name-x86_64" \
    -output "$build_dir/$name"
  lipo "$build_dir/$name" -verify_arch arm64
  lipo "$build_dir/$name" -verify_arch x86_64
  mv "$build_dir/$name" "$output"
}

compile "$root/native/macos/CredentialHelper.swift" "$out_dir/orbit-credentials"
compile "$root/native/macos/LockHelper.swift" "$out_dir/orbit-lock-helper"

chmod +x "$out_dir/orbit-credentials" "$out_dir/orbit-lock-helper"
echo "native helpers built in $out_dir"
