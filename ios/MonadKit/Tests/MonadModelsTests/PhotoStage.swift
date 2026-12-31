import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import MonadKit
@testable import MonadModels

extension Photo {
    /// As small as one can be of which a computer sees no more than its two ends. `room`: how much is between them.
    static func tiny(_ number: UInt8, room: Int = 0) -> Photo { Photo(jpeg: Data([0xFF, 0xD8, 0xFF, number]) + Data(count: room) + Data([0xFF, 0xD9])) }

    /// One that can be seen: a grey square, drawn here.
    static func square(_ edge: Int, grey: Double) throws -> Photo {
        let context = try #require(
            CGContext(
                data: nil, width: edge, height: edge, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(srgbRed: grey, green: grey, blue: grey, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: edge, height: edge))
        let (image, data) = (try #require(context.makeImage()), NSMutableData())
        let to = try #require(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, image, nil)
        #expect(CGImageDestinationFinalize(to))
        return Photo(jpeg: data as Data)
    }
}

/// A disk that does nothing for a while.
final class StillStore: Sendable {
    private let end = DispatchSemaphore(value: 0)

    /// Comes back once nobody gets anything from the store any more.
    func stop(_ store: MachineStore) async {
        await withCheckedContinuation { begun in Task { await store.stands(until: end) { begun.resume() } } }
    }
    func goOn() { end.signal() }
}

extension MachineStore {
    /// It takes the place of whatever is asked for meanwhile. A test that gives up does not keep it for good.
    fileprivate func stands(until end: DispatchSemaphore, _ begun: () -> Void) {
        begun()
        _ = end.wait(timeout: .now() + 30)
    }
}

/// A conversation on a phone that sends photos. "first" waits for an answer there, and everything else is over at once.
@MainActor struct PhotoStage {
    /// The screen of the conversation, and the row of a message there.
    nonisolated static let here = UUID(), row = UUID()

    let host: FakeMachine
    let line: Line
    let app: AppModel
    let session: String
    /// Held here as a screen does it.
    let talk: ConversationModel
    let asked = Read()

    /// `signs`: each message needs a finger there. `set`: what is so at the computer before the phone comes. `phone`: what is not as on others.
    init(
        signs: Bool = false, model: String? = "opus", backend: String? = nil, set: (FakeMachine) async -> Void = { _ in },
        phone: (inout AppEnvironment) -> Void = { _ in }
    ) async throws {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok")] }
        await host.set(takesPhotos: true)
        await set(host)
        let session = await host.tell("Build fix", project: "loglens", backend: backend, model: model)
        await host.set(signsMessages: signs, of: session)
        try await self.init(host, Line(host), session, phone: phone)
    }

    private init(
        _ host: FakeMachine, _ line: Line, _ session: String, phone: (inout AppEnvironment) -> Void = { _ in }, before: (MachineModel) async throws -> Void = { _ in }
    ) async throws {
        var services = environment([host])
        services.transport = { line }
        services.key = { [asked] in ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: asked) }
        phone(&services)
        let app = AppModel(services), key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        try await before(app.machines[0])
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online && app.machines.first?.info != nil }
        let talk = app.machines[0].conversation(session)
        talk.enter(Self.here, isCovered: false)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend && talk.options != nil }
        (self.host, self.line, self.app, self.session, self.talk) = (host, line, app, session, talk)
    }

    var machine: MachineModel { app.machines[0] }

    func end() async {
        await talk.close()
        await app.end()
    }

    /// The app ends at this moment and is started again: the next one knows only what was written.
    func endAndStart() async throws -> PhotoStage {
        let (draft, outbox) = (try await machine.store.draft(for: session), try await machine.store.outbox(for: session))
        var photos: [String: Data] = [:]
        let named = outbox.flatMap(ConversationModel.photos(in:)) ?? []
        for sha256 in named { photos[sha256] = try await machine.store.picture(sha256, in: session) }
        let new = try await PhotoStage(host, line, session, before: { [session] in
            try await $0.store.save(draft: draft, outbox: outbox, photos: photos, naming: named, for: session)
        })
        await end()
        return new
    }

    // MARK: On the phone

    var states: [ConversationModel.Outgoing.State] { talk.outbox.map(\.state) }

    func choose(_ photos: Photo...) async { await choose(photos) }
    private func choose(_ photos: [Photo]) async { await talk.tray.add(photos.map { photo in { photo } }) }

    /// Until it is known what became of it.
    func send(_ text: String, _ photos: Photo...) async {
        await choose(photos)
        talk.draft = text
        await talk.send()
    }

    /// Gives what goes on. Nothing is in the field any more, and the message can be seen.
    func tap(_ text: String, _ photos: Photo..., isSeen: Bool = true) async throws -> Task<Void, Never> {
        await choose(photos)
        talk.draft = text
        let sending = Task { await talk.send() }
        try await eventually("sent") { talk.isFieldEmpty && !talk.outbox.isEmpty }
        if isSeen { try talk.sees(#require(talk.outbox.last).id, true, on: Self.here, by: Self.row) }
        return sending
    }

    /// The hashes of the photos of this conversation that are on the disk.
    func kept(_ photos: Photo...) async throws -> [Photo] {
        var kept: [Photo] = []
        for photo in photos where try await machine.store.picture(photo.sha256, in: session) == photo.jpeg { kept.append(photo) }
        return kept
    }

    // MARK: On the way

    /// What happens right before the upload with this number, of those from now on.
    func before(upload number: Int, times: Int = 1, _ event: @escaping Line.Event) async {
        if number > 1 { await line.before("POST attachments", times: number - 1) {} }
        await line.before("POST attachments", times: times, event)
    }

    // MARK: At the computer

    /// The messages that the agent got: the words, and then the numbers of its photos.
    func messages() async -> [String] {
        await host.log(of: session).filter { $0.kind == .prompt }.map { event in
            let blocks = event.payload["prompt"]?.array ?? []
            let photos = blocks.compactMap { $0["uri"]?.string }.map { uri in
                (UInt8(1)...9).first { uri == "monad-attachment:\(Photo.tiny($0).sha256)" }.map(String.init) ?? "?"
            }
            return (blocks.compactMap { $0["text"]?.string } + photos).joined(separator: " ")
        }
    }
    /// And the phone has read in the log that it has them.
    func got(_ messages: String...) async throws {
        try await eventually("the agent has \(messages)") { await self.messages() == messages && !states.contains(.sent) }
    }
    func ids() async -> [String] {
        await host.log(of: session).filter { $0.kind == .prompt }.compactMap { $0.payload["_meta"]?["monad.sh/promptId"]?.string }
    }
    /// What the phone asked for to send something, in its order.
    func requests() async -> [String] {
        await host.requests.compactMap { request in
            switch request {
            case "POST /attachments": "photo"
            case "POST /challenge": "number"
            case "POST /sessions/\(session)/prompt": "message"
            default: nil
            }
        }
    }
    func uploads() async -> Int { await requests().count { $0 == "photo" } }
}
