#!/bin/sh
set -eu

binary=$1
shift

# Cargo also uses the runner for tests and other workspace binaries.
case "$(basename "$binary")" in
Orbit|orbit-daemon)
    . "$(dirname "$0")/signing-identity.sh"
    identity=$(orbit_signing_identity)
    /usr/bin/codesign --force --sign "$identity" --identifier com.orbit.desktop "$binary"
    /usr/bin/codesign --verify --strict "$binary"
    ;;
esac

exec "$binary" "$@"
