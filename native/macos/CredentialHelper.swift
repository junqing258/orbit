// Minimal macOS Keychain bridge for the Orbit TypeScript backend.
//
// Reads one JSON request from stdin and writes one JSON response to stdout.
// Secrets are only carried over the inherited pipe; never argv, the
// environment, or logs. The Keychain service/account pair matches the item
// created by the previous Rust `keyring` client:
//
//   service = "com.orbit.desktop"
//   account = credential reference (e.g. "orbit:provider:<id>")
//
// Build: swiftc -O -o bin/orbit-credentials native/macos/CredentialHelper.swift

import Foundation
import Security

private let serviceName = "com.orbit.desktop"

struct Request: Decodable {
    let op: String
    let ref: String
    let value: String?
}

func emit(_ object: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: object, options: [])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func failure(_ message: String) -> Never {
    emit(["ok": false, "error": message])
    exit(1)
}

func baseQuery(_ ref: String) -> [String: Any] {
    [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: serviceName,
        kSecAttrAccount as String: ref,
    ]
}

func readSecret(_ ref: String) -> String? {
    var query = baseQuery(ref)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
        failure("Keychain read failed (status \(status))")
    }
    return String(data: data, encoding: .utf8)
}

func writeSecret(_ ref: String, _ value: String) -> Never {
    guard let data = value.data(using: .utf8) else { failure("invalid secret encoding") }
    let query = baseQuery(ref)
    let update: [String: Any] = [kSecValueData as String: data]
    let updated = SecItemUpdate(query as CFDictionary, update as CFDictionary)
    if updated == errSecSuccess { emit(["ok": true]); exit(0) }
    if updated != errSecItemNotFound {
        failure("Keychain update failed (status \(updated))")
    }
    var item = query
    item[kSecValueData as String] = data
    let added = SecItemAdd(item as CFDictionary, nil)
    if added != errSecSuccess {
        failure("Keychain add failed (status \(added))")
    }
    emit(["ok": true])
    exit(0)
}

func deleteSecret(_ ref: String) -> Never {
    let status = SecItemDelete(baseQuery(ref) as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound {
        failure("Keychain delete failed (status \(status))")
    }
    emit(["ok": true])
    exit(0)
}

let raw = FileHandle.standardInput.readDataToEndOfFile()
guard let request = try? JSONDecoder().decode(Request.self, from: raw) else {
    failure("invalid request JSON")
}

switch request.op {
case "get":
    let secret = readSecret(request.ref)
    emit(["ok": true, "secret": secret as Any? ?? NSNull()])
case "set":
    guard let value = request.value else { failure("missing value") }
    writeSecret(request.ref, value)
case "delete":
    deleteSecret(request.ref)
default:
    failure("unknown operation")
}
