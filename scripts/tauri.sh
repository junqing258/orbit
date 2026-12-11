#!/bin/sh
set -eu

# Use Tauri's native bundle signing so the .app is signed before DMG creation.
case "$(uname -s):${1:-}" in
Darwin:build|Darwin:bundle)
    . "$(dirname "$0")/signing-identity.sh"
    APPLE_SIGNING_IDENTITY=$(orbit_signing_identity)
    export APPLE_SIGNING_IDENTITY
    printf 'Orbit: signing bundles with %s\n' "$APPLE_SIGNING_IDENTITY" >&2
    ;;
esac

exec tauri "$@"
