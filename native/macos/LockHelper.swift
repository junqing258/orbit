// Cross-version data-directory lock helper.
//
// Uses flock(2) on <data-dir>/orbit.lock, the same advisory lock the previous
// Rust backend (fs2::try_lock_exclusive) held for the lifetime of the process.
// Holds the lock until stdin closes, SIGTERM/SIGINT arrives, or the process
// exits, so the OS always releases it on crash.
//
// Build: swiftc -O -o bin/orbit-lock-helper native/macos/LockHelper.swift

import Foundation
import Darwin

guard CommandLine.arguments.count >= 2 else {
    FileHandle.standardError.write("usage: orbit-lock-helper <lock-file>\n".data(using: .utf8)!)
    exit(64)
}

let lockPath = CommandLine.arguments[1]
let fd = open(lockPath, O_CREAT | O_RDWR, 0o644)
guard fd >= 0 else {
    FileHandle.standardError.write("cannot open lock file\n".data(using: .utf8)!)
    exit(74)
}

if flock(fd, LOCK_EX | LOCK_NB) != 0 {
    FileHandle.standardOutput.write("busy\n".data(using: .utf8)!)
    close(fd)
    exit(73)
}

FileHandle.standardOutput.write("locked\n".data(using: .utf8)!)

// Block until the owning backend closes our stdin (parent exit) or a signal
// terminates the process. Either way the kernel releases flock.
let stdinHandle = FileHandle.standardInput
while true {
    let data = stdinHandle.availableData
    if data.isEmpty { break }
}

flock(fd, LOCK_UN)
close(fd)
exit(0)
