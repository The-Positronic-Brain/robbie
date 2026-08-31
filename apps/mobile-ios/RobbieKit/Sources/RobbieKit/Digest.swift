import Crypto
import Foundation

/**
 SHA-256 of a file, streamed.

 A recording does not need to be in memory to be hashed, and on a phone it should not be: a long
 note is tens of megabytes, and reading it whole to hash it is how a background task gets killed
 for memory pressure at the exact moment it was about to succeed.

 This is the same digest the object store computes on arrival, so a truncated upload is caught
 at completion rather than at playback.
 */
public func sha256Of(fileAt url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }

    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 1 << 16), !chunk.isEmpty {
        hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

public func sha256Of(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}
