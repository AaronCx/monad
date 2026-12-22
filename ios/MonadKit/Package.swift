// swift-tools-version: 6.2
import PackageDescription

// The app's engine and the models of its screens, without a view: both build and are tested on a Mac as well, with
// `swift test`.
let package = Package(
    name: "MonadKit",
    platforms: [.iOS("27.1"), .macOS("26.0")],
    products: [.library(name: "MonadKit", targets: ["MonadKit"]), .library(name: "MonadModels", targets: ["MonadModels"])],
    targets: [
        .target(name: "MonadKit", swiftSettings: [.treatAllWarnings(as: .error)]),
        .target(name: "MonadModels", dependencies: ["MonadKit"], swiftSettings: [.treatAllWarnings(as: .error)]),
        .testTarget(name: "MonadModelsTests", dependencies: ["MonadModels", "MonadKit"], swiftSettings: [.treatAllWarnings(as: .error)]),
        .testTarget(
            name: "MonadKitTests",
            dependencies: ["MonadKit"],
            resources: [.copy("Fixtures")],
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ],
    swiftLanguageModes: [.v6]
)
