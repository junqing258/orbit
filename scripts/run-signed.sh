#!/bin/sh
set -eu

binary=$1
shift

# Cargo also uses the runner for tests and other workspace binaries.
case "$(basename "$binary")" in
Orbit|orbit-daemon)
    identity=${ORBIT_CODESIGN_IDENTITY:-}
    if [ -z "$identity" ]; then
        identity=$(/usr/bin/security find-identity -v -p codesigning |
            /usr/bin/awk '/"Apple Development:|"Developer ID Application:/ { print $2; exit }')
    fi
    if [ -z "$identity" ]; then
        echo 'Orbit: no signing certificate found. Set ORBIT_CODESIGN_IDENTITY to a stable code-signing identity.' >&2
        echo 'A certificate is required to retain Keychain authorization across rebuilds.' >&2
        exit 1
    fi
    /usr/bin/codesign --force --sign "$identity" --identifier com.orbit.desktop "$binary"
    /usr/bin/codesign --verify --strict "$binary"
    ;;
esac

exec "$binary" "$@"
