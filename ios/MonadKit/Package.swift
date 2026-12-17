// swift-tools-version: 6.2
import PackageDescription

// The app's engine, without a screen: it builds and is tested on a Mac as well, with `swift test`.
let package = Package(
    name: "MonadKit",
    platforms: [.iOS("27.1"), .macOS("26.0")],
    products: [.library(name: "MonadKit", targets: ["MonadKit"])],
    targets: [
        .target(name: "MonadKit", swiftSettings: [.treatAllWarnings(as: .error)]),
        .testTarget(
            name: "MonadKitTests",
            dependencies: ["MonadKit"],
            resources: [.copy("Fixtures")],
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ],
    swiftLanguageModes: [.v6]
)
