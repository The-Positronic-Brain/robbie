// swift-tools-version: 5.9
import PackageDescription

/**
 A Swift package rather than an Xcode framework target, for the same reason `:core` on Android
 is a plain Kotlin module rather than an Android library: everything in here — the wire client,
 the outbox, the resume logic — is ordinary Foundation code, and keeping it free of UIKit and
 AVFoundation means `swift test` runs it on any machine with a toolchain, without a simulator
 and without a Mac.

 That matters more than it sounds. The part of this app most worth testing is where an
 interrupted upload resumes from, and that is also the part hardest to reach through a real
 socket on a real device.
 */
let package = Package(
    name: "RobbieKit",
    platforms: [.iOS(.v17), .watchOS(.v10), .macOS(.v14)],
    products: [
        .library(name: "RobbieKit", targets: ["RobbieKit"]),
    ],
    dependencies: [
        // On Apple platforms this re-exports CryptoKit, so `import Crypto` is CryptoKit and
        // nothing is linked that would not have been. Elsewhere it supplies the same API over
        // BoringSSL, which is what lets the digest be tested on Linux rather than assumed.
        .package(url: "https://github.com/apple/swift-crypto.git", from: "3.0.0"),
    ],
    targets: [
        .target(
            name: "RobbieKit",
            dependencies: [.product(name: "Crypto", package: "swift-crypto")]
        ),
        .testTarget(name: "RobbieKitTests", dependencies: ["RobbieKit"]),
    ]
)
