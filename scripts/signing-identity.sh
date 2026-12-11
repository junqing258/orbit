#!/bin/sh
# Shared by the Cargo runner and Tauri wrapper. Return the certificate name:
# Tauri resolves identities by name, while codesign accepts names or fingerprints.
orbit_signing_identity() {
    requested=${APPLE_SIGNING_IDENTITY:-${ORBIT_CODESIGN_IDENTITY:-}}
    identities=$(/usr/bin/security find-identity -v -p codesigning)
    if [ -n "$requested" ]; then
        if [ "$requested" = '-' ]; then
            echo 'Orbit: ad-hoc signing cannot retain Keychain authorization. Select a certificate.' >&2
            return 1
        fi
        resolved=$(printf '%s\n' "$identities" | /usr/bin/awk -v requested="$requested" '
            $2 == requested { sub(/^[^"]*"/, ""); sub(/".*$/, ""); print; exit }')
        printf '%s\n' "${resolved:-$requested}"
        return
    fi
    identity=$(printf '%s\n' "$identities" | /usr/bin/awk '
        /"Apple Development:|"Developer ID Application:/ {
            sub(/^[^"]*"/, ""); sub(/".*$/, ""); print; exit
        }')
    if [ -z "$identity" ]; then
        echo 'Orbit: no signing certificate found. Set ORBIT_CODESIGN_IDENTITY or APPLE_SIGNING_IDENTITY to a stable code-signing identity.' >&2
        return 1
    fi
    printf '%s\n' "$identity"
}
