import AVFoundation
import MonadKit
import MonadModels
import Network
import SwiftUI
import UIKit

extension AppEnvironment {
    /// The phone as it is: the Keychain, the Secure Enclave and the network.
    @MainActor static func phone() -> AppEnvironment {
        var phone = AppEnvironment(
            secrets: Keychain(), folder: URL.applicationSupportDirectory.appending(path: "computers"),
            transport: {
                #if DEBUG
                // A test's monadd listens on this device.
                if let port = NetworkTransport.loopbackPort() { return NetworkTransport(loopbackPort: port) }
                #endif
                return NetworkTransport()
            },
            newKey: {
                #if DEBUG && targetEnvironment(simulator)
                // A simulator has no Secure Enclave. monadd refuses this key, unless a test started it to take one.
                return SoftwareKey()
                #else
                return AskingKey(key: try SecureEnclaveKey())
                #endif
            },
            key: { handle in
                #if DEBUG && targetEnvironment(simulator)
                return try SoftwareKey(rawRepresentation: handle)
                #else
                return AskingKey(key: try SecureEnclaveKey(handle: handle))
                #endif
            },
            handle: { key in
                #if DEBUG && targetEnvironment(simulator)
                return (key as? SoftwareKey)?.rawRepresentation ?? Data()
                #else
                return ((key as? AskingKey)?.key as? SecureEnclaveKey)?.handle ?? Data()
                #endif
            }, phoneName: UIDevice.current.name)
        phone.mayOpen = { await Lock.mayOpen() }
        phone.keepsGoing = {
            let short = ShortTime()
            return { short.end() }
        }
        #if DEBUG
        // The monadd of a test is on this device, and nobody has to look around for it.
        if NetworkTransport.loopbackPort() == nil { phone.homeNet = .phone }
        #else
        phone.homeNet = .phone
        #endif
        #if DEBUG && targetEnvironment(simulator)
        return phone.withRequestKeysInSoftware()
        #else
        return phone
        #endif
    }

    #if DEBUG && targetEnvironment(simulator)
    /// On a phone they are in the Secure Enclave, like the ones that need a finger.
    private func withRequestKeysInSoftware() -> AppEnvironment {
        var phone = self
        phone.requestKey = { handle throws(KeyMiss) in try SoftwareRequestKey(handle: handle) }
        phone.newRequestKey = { SoftwareRequestKey() }
        return phone
    }
    #endif
}

/// The time that iOS gives an app to finish something after it was left: some seconds, and none that anybody can count on.
@MainActor private final class ShortTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    // iOS ends an app that keeps it for longer.
    init() { id = UIApplication.shared.beginBackgroundTask { self.end() } }

    func end() {
        if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
        id = .invalid
    }
}

/// A key that says when the phone asks for a finger or a face, because the app is not in front then, and its cover must stay
/// away from what is being confirmed.
private struct AskingKey: DeviceKey {
    var key: any DeviceKey
    var kind: String { key.kind }
    var publicKey: Data { key.publicKey }

    func signature(for data: Data, reason: String) async throws -> Data {
        await Lock.asks(1)
        do {
            let signature = try await key.signature(for: data, reason: reason)
            await Lock.asks(-1)
            return signature
        } catch {
            await Lock.asks(-1)
            throw error
        }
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

    @MainActor static func ask() async -> Bool {
        Lock.asks(1)
        defer { Lock.asks(-1) }
        return await AVCaptureDevice.requestAccess(for: .video)
    }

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
