import AVFoundation
import MonadKit
import MonadModels
import Network
import SwiftUI
import UIKit

extension AppEnvironment {
    /// The phone as it is: the Keychain, the Secure Enclave and the network.
    @MainActor static func phone() -> AppEnvironment {
        AppEnvironment(
            secrets: Keychain(), folder: URL.applicationSupportDirectory.appending(path: "computers"), transport: { NetworkTransport() },
            newKey: {
                #if targetEnvironment(simulator)
                // A simulator has no Secure Enclave. monadd refuses this key, unless a test started it to take one.
                return SoftwareKey()
                #else
                return try SecureEnclaveKey()
                #endif
            },
            key: { handle in
                #if targetEnvironment(simulator)
                return try SoftwareKey(rawRepresentation: handle)
                #else
                return try SecureEnclaveKey(handle: handle)
                #endif
            },
            handle: { key in
                #if targetEnvironment(simulator)
                return (key as? SoftwareKey)?.rawRepresentation ?? Data()
                #else
                return (key as? SecureEnclaveKey)?.handle ?? Data()
                #endif
            }, phoneName: UIDevice.current.name)
    }
}

/// Tells when the way to the network changes: Wi-Fi to mobile, or Tailscale on.
final class NetworkWatch: Sendable {
    private let monitor = NWPathMonitor()

    func changes() -> AsyncStream<Void> {
        AsyncStream { out in
            monitor.pathUpdateHandler = { _ in out.yield() }
            out.onTermination = { [monitor] _ in monitor.cancel() }
            monitor.start(queue: .global(qos: .utility))
        }
    }
}

/// What the camera sees, until a code is in it. Nothing is kept.
struct CodeCamera: UIViewRepresentable {
    var found: @MainActor (String) -> Void

    static var isAllowed: Bool { AVCaptureDevice.authorizationStatus(for: .video) == .authorized }

    static func ask() async -> Bool { await AVCaptureDevice.requestAccess(for: .video) }

    final class Eye: UIView {
        override static var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    /// Starting and stopping a camera blocks, so it has a queue of its own.
    final class Reader: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
        let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "camera")
        private let found: @MainActor (String) -> Void

        init(found: @escaping @MainActor (String) -> Void) { self.found = found }

        func start() {
            queue.async { [self] in
                guard session.inputs.isEmpty, let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) else { return }
                session.addInput(input)
                let output = AVCaptureMetadataOutput()
                guard session.canAddOutput(output) else { return }
                session.addOutput(output)
                output.setMetadataObjectsDelegate(self, queue: queue)
                output.metadataObjectTypes = [.qr]
                session.startRunning()
            }
        }

        func stop() { queue.async { [self] in session.stopRunning() } }

        func metadataOutput(_: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from _: AVCaptureConnection) {
            guard let text = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
            Task { @MainActor [found] in found(text) }
        }
    }

    func makeCoordinator() -> Reader { Reader(found: found) }

    func makeUIView(context: Context) -> Eye {
        let view = Eye()
        view.preview.session = context.coordinator.session
        view.preview.videoGravity = .resizeAspectFill
        context.coordinator.start()
        return view
    }

    func updateUIView(_: Eye, context _: Context) {}

    static func dismantleUIView(_: Eye, coordinator: Reader) { coordinator.stop() }
}

/// The icons of the app.
enum AppIcon: String, CaseIterable, Identifiable {
    case ring, full

    var id: String { rawValue }
    var name: String? { self == .ring ? nil : "AppIconFull" }
    var picture: String { self == .ring ? "IconRing" : "IconFull" }
    var title: LocalizedStringKey { self == .ring ? "Ring" : "Paint" }

    @MainActor static var current: AppIcon { allCases.first { $0.name == UIApplication.shared.alternateIconName } ?? .ring }
}
