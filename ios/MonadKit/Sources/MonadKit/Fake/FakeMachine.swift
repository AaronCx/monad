#if DEBUG
import CryptoKit
import Foundation

/// A computer that is not there: it answers the routes of the app API as monadd does, with made-up sessions, and checks
/// proofs, numbers and signatures like it. For tests, for pictures, and for looking at the app without a computer.
///
/// Every request goes through a `FakeDoor`, in the order of decision record 0014, "Proof on both sides", and the answers and streams are
/// sealed and signed. Not as in monadd: any device may use any number, a number of `challenge` has no time, nobody counts a phone's
/// streams, and questions and sessions outlive another door.
public actor FakeMachine: Transport {
    /// What an agent does when it gets a message.
    public enum Step: Sendable {
        case think(String)
        /// In pieces, word by word. Something else where the last question of the session got a no.
        case say(String, afterNo: String? = nil)
        /// A call that is over at once.
        case call(title: String, kind: String, command: String? = nil, output: String? = nil, change: FileChange? = nil, purpose: String? = nil)
        /// A call that waits for an answer, and then runs or not.
        case ask(title: String, kind: String, command: String? = nil, change: FileChange? = nil, purpose: String? = nil, output: String? = nil)
        case plan([(String, String)])
        /// A call that is refused without a question, for this reason, where Claude decides.
        case refused(title: String, kind: String, command: String? = nil, why: String)
        /// Claude plans, and asks whether it may go on with this plan. A no ends the answer, and it goes on planning with the next one.
        case propose(String)
    }

    public struct Talk: Sendable {
        public var summary: SessionSummary
        public var log: [LogEvent] = []
    }

    /// A message that waits for the turn to end.
    private struct Waiting {
        let prompt: NewPrompt
        let isSigned: Bool
        /// What it was signed for.
        var word = SessionSummary.Permissions.ask
        /// The phone that sent it.
        let device: String?
        let queuedAt: String
    }

    /// A phone that was paired.
    private struct Device {
        let name: String
        /// Of the approval key.
        let key: Data
        let requestKey: String
        /// The pairing that made it. Its id stands for the device when the phone asks for the end of the pairing again.
        var pairingId: String?
        /// Nil for one that was paired without Tailscale, where nobody says who is logged in to that.
        var login: String?
        /// The computer's, as the code of the pairing had it. The phone signs this one for good.
        let address: String
        /// The row stays, so that the phone hears of it.
        var isRevoked = false
    }

    /// `monad device pair`, for as long as the computer knows of it.
    private struct Pairing {
        let id = UUID().uuidString.lowercased()
        let secret = ProofForm.random(32)
        /// The phone that takes it gets this one each time that it asks.
        let random = ProofForm.random(32)
        /// The computer's, as the code has it.
        let address: String
        let openedAt: Int64
        var phone: FakeDoor.Taken?
        var name = ""
        var login: String?
        var reveal: String?
        var wrongEntries = 0
        var isTyped = false
        /// When it failed or was cancelled.
        var failedAt: Int64?

        var end: Int64 { failedAt ?? openedAt + 300_000 }
        func refusal(at now: Int64) -> String? { failedAt != nil ? "pairing_failed" : now >= end ? "pairing_expired" : nil }
    }

    /// What the computer says to the six digits.
    public enum Entry: Hashable, Sendable {
        /// They fit, and it shows these four.
        case done(String)
        /// By monadd's code. Only "wrong_digits" was one of the three tries.
        case refused(String)
    }

    /// One phone that listens.
    private struct Listener {
        let device: String
        /// Nil for the stream of the computer.
        let session: String?
        let way: Way
        let out: AsyncThrowingStream<Data, any Error>.Continuation
        var sealer: StreamSealer
        /// It was not told of a part of its log.
        var hasHole = false
    }

    /// An event as a stream has it.
    private struct Frame {
        let name: String
        let text: String
    }

    /// Something that a test wants for one request of this kind.
    private struct Plan {
        enum Fate {
            case refused(status: Int, code: String, ran: Bool)
            case twice
            case lost
        }
        let route: String
        let fate: Fate
    }

    /// A request as the routes see it: its sender is known, and its body out of the seal.
    private struct Asking {
        /// Its place among all that arrived.
        let number: Int
        let method: String
        let target: String
        /// Behind "/app/v1".
        let path: [String]
        let query: [String: String]
        let data: Data
        /// The id of a device, or of the pairing.
        let sender: String
        let way: Way
        let approval: Approval?

        var body: JSONValue { (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .null }
    }

    public nonisolated let id: String
    public nonisolated let name: String
    /// What a phone signs that was paired before `set(tailnet:)` changed something.
    public nonisolated let address: String

    private var talks: [String: Talk] = [:]
    private var order: [String] = []
    private var questions: [Question] = []
    /// Who settled those that are over, and with which device. Nobody did when the agent took one back.
    private var settled: [String: (by: String?, device: String?)] = [:]
    private var answers: [String: CheckedContinuation<Bool, Never>] = [:]
    /// Sessions whose last question got a no.
    private var denied: Set<String> = []
    /// Sessions that a phone started in a copy of their project.
    private var copies: Set<String> = []
    /// Sessions in a picked folder that was no repository when they started.
    private var unasked: Set<String> = []
    private var turns: [String: Task<Void, Never>] = [:]
    private var queued: [String: [Waiting]] = [:]
    private var heldQueues: Set<String> = []
    /// What a held queue waits for besides a person's message, until a turn starts. Another choice sends nothing where messages are signed.
    private var waitsFor: [String: HeldFor] = [:]
    /// Of each turn whose message the vendor does not have yet: where the log has the message, and what goes back into the queue. Nothing does
    /// for somebody at the computer.
    private var unsent: [String: (seq: Int64, message: Waiting?)] = [:]
    private var queueCapabilities = ["prompt-v1", "queue-signatures-v1"]
    private var usageCapabilities = ["usage-v1", "changes-v1"]
    private var promptReceipts: [String: [String: (prompt: NewPrompt, state: PromptReceipt.State)]] = [:]
    /// How the next messages end without the agent.
    private var ends: [Unreached] = []
    private var longestPage: Int?
    /// What each start made, by the phone and the id of its first message, and why that failed.
    private var starts: [String: (body: Data, word: SessionSummary.Permissions, session: String, refusal: FakeHarnesses.Refusal?)] = [:]
    private var harnesses: FakeHarnesses
    private var permissions = FakePermissions()
    private var photos = FakePhotos()
    private var nextAIs = FakeNext()
    private var arrived = 0
    /// Of the last choice that a phone made in each session, its place among all that arrived.
    private var chosen: [String: Int] = [:]
    /// Nil is a computer without folders-v1.
    private var folders: FakeFolders?
    private var platform = "darwin"
    private var seq: Int64 = 0
    private var clock: Int64 = 0
    private var mixed: FakeMixed?

    private var devices: [String: Device] = [:]
    /// Numbers that nobody used yet, and what each is for: a question's key, the id of a pairing, or "" for anything else.
    private var nonces: [String: String] = [:]
    /// What the answer to a question was answered, by its number: the same one again gets the same.
    private var replies: [String: (asking: Asking, said: (Int, JSONValue))] = [:]
    private var pairing: Pairing?

    /// Who may come in.
    private(set) var door: FakeDoor
    /// The computer's clock less the phone's, in milliseconds.
    private var clockOffset: Int64 = 0
    /// Who is logged in to Tailscale on the phone.
    private var login = FakeMachine.login
    public static let login = "owner@example.com"
    private var plans: [Plan] = []
    private var withheld: Set<String> = []

    private var listeners: [UUID: Listener] = [:]
    /// The streams were told that these are archived. What one of them does later is not told there.
    private var gone: Set<String> = []

    /// How long it takes for a word. Tests have no time.
    public var pace: Duration
    private let keepalive: Duration
    public var script: @Sendable (String) -> [Step]
    /// Where it is in Tailscale now. Nil: it is not in it.
    public private(set) var tailnet: TailnetAddress?
    /// Through Tailscale.
    public private(set) var isReachable = true
    /// Straight in the network of `homes`.
    public private(set) var isHomeReachable = true
    /// Where a phone in the same network finds it. Nil is a computer without ways-v1.
    public private(set) var homes: [HomeAddress]?
    /// To which it keeps a line. A phone is told of it only by a computer with ways-v1.
    public private(set) var relay: RelayAddress?
    public private(set) var isRelayReachable = true
    /// By which a request comes.
    enum Way: CaseIterable { case tailnet, home, relay }
    /// Method and path of everything that was asked.
    public private(set) var requests: [String] = []
    /// What came with those of them that went through the door, out of the seal. Without a name where a test answers in its place.
    public private(set) var bodies: [(request: String, body: Data)] = []
    public var usage: JSONValue = ["timeZone": "Europe/Lisbon", "entries": [], "projects": [:], "sessions": [:]]
    /// Nil is a computer without limits-v1, as all of them are.
    public var limits: JSONValue?
    public var projects: [Project] = []

    /// `address`: the name that Tailscale has for it, when that is another one. Without `hasTailscale` nobody finds it there before `set(tailnet:)`.
    /// `mixedDemo` enables the synthetic mixed routes on this fixture.
    public init(name: String, address host: String? = nil, hasTailscale: Bool = true, id: String = UUID().uuidString.lowercased(), mixedDemo: Bool = false, pace: Duration = .zero, keepalive: Duration = .seconds(15), script: @escaping @Sendable (String) -> [Step] = { [.say("You said: \($0)")] }) {
        self.name = name
        self.id = id
        self.pace = pace
        self.keepalive = keepalive
        self.script = script
        harnesses = FakeHarnesses(machine: name)
        mixed = mixedDemo ? FakeMixed() : nil
        let tailnet = hasTailscale ? TailnetAddress(host: "\(host ?? name.lowercased()).example.ts.net", port: 7332) : nil
        self.tailnet = tailnet
        address = tailnet?.address ?? ProofForm.nowhere
        // Every monadd that can be without Tailscale knows the other ways.
        homes = hasTailscale ? nil : []
        door = FakeDoor(ProofComputer(), address: address, machineId: id)
    }

    // MARK: What a test or a picture does with it

    /// Through Tailscale. The other way is as it was.
    public func set(isReachable: Bool) {
        self.isReachable = isReachable
        if !isReachable { hangUp { $0.way == .tailnet } }
    }

    /// `monad device expose` at a computer that was not in Tailscale, or has another name there by now. Nil: it left Tailscale. No phone is told of it
    /// before it asks, and each goes on signing the address of its pairing.
    public func set(tailnet host: String?) {
        let named = host.map { TailnetAddress(host: $0, port: 7443) }
        if named != tailnet { hangUp { $0.way == .tailnet } }
        tailnet = named
        door.address = signed
    }

    func isInTailnet(at address: String) -> Bool { tailnet?.address == address }

    /// What the next phone will sign.
    private var signed: String { tailnet?.address ?? ProofForm.nowhere }

    /// The same for whoever comes straight to it in its own network.
    public func set(isHomeReachable: Bool) {
        self.isHomeReachable = isHomeReachable
        if !isHomeReachable { hangUp { $0.way == .home } }
    }

    /// `monad device expose --home`, which no phone is told of before it asks. An empty list is a computer that could open its door and has not.
    public func set(homes: [HomeAddress]?) { self.homes = homes }

    /// `monad device expose --relay`, or nil for `unexpose --relay`. What came through the one before ends with it.
    public func set(relay host: String?) {
        let named = host.map { RelayAddress(host: $0, port: 7334, name: RelayAddress.name(of: Base64URL.decode(door.computer.signKey) ?? Data())) }
        if named != relay { hangUp { $0.way == .relay } }
        relay = named
    }

    /// The relay is off, or the computer has no line to it now.
    public func set(isRelayReachable: Bool) {
        self.isRelayReachable = isRelayReachable
        if !isRelayReachable { hangUp { $0.way == .relay } }
    }

    func isBehind(_ relay: RelayAddress, _ signKey: Data) -> Bool {
        isRelayReachable && self.relay == relay && Base64URL.decode(door.computer.signKey) == signKey
    }

    private func isOpen(_ way: Way) -> Bool {
        switch way {
        case .tailnet: isReachable && tailnet != nil
        case .home: isHomeReachable && isNeeded
        case .relay: isRelayReachable
        }
    }

    /// monadd opens its door at home only while a phone is paired, or a pairing is open or ended a minute ago. Here one that was removed finds it too, and
    /// hears why.
    private var isNeeded: Bool { !devices.isEmpty || pairing.map { now < $0.end + 60_000 } == true }

    /// Whether whoever looks for this computer at the address finds it there.
    func isAtHome(_ address: HomeAddress, _ signKey: Data) -> Bool {
        isOpen(.home) && homes?.contains(address) == true && Base64URL.decode(door.computer.signKey) == signKey
    }

    /// Who answers at the computer's address in the place of monadd.
    public enum StandIn: Sendable {
        /// Tailscale, which finds nothing behind it.
        case tailscale
        /// Anybody who does not have monadd's keys.
        case somebodyElse
    }
    private var standIn: StandIn?

    /// Nil for monadd itself again. Nobody else gets between a phone at home and it.
    public func set(standIn: StandIn?) {
        self.standIn = standIn
        hangUp { $0.way == .tailnet }
    }

    private func page(_ request: URLRequest) -> (Data, HTTPURLResponse)? {
        guard let standIn, let url = request.url,
            let head = HTTPURLResponse(url: url, statusCode: standIn == .tailscale ? 502 : 200, httpVersion: nil, headerFields: nil)
        else { return nil }
        return (Data("<html>Not monadd</html>".utf8), head)
    }

    /// Ends every stream, as when the network goes away for a moment.
    public func hangUp() { hangUp { _ in true } }

    private func hangUp(_ isOver: (Listener) -> Bool) {
        for (key, listener) in listeners where isOver(listener) {
            listener.out.finish(throwing: URLError(.networkConnectionLost))
            listeners[key] = nil
        }
    }

    /// The same, in the middle of an event.
    public func cut() {
        for key in listeners.keys {
            guard let bytes = bytes(Self.signOfLife, for: key) else { continue }
            listeners[key]?.out.yield(bytes.prefix(bytes.count / 2))
        }
        hangUp()
    }

    /// monadd is started again. Its door has another id, and with the old one went the numbers, the streams and an open pairing. It does not
    /// know any more that a choice alone would send a message, nor how often a phone changed something. A message that the vendor did not have
    /// waits again.
    public func openDoor() {
        door.openAnew()
        waitsFor = [:]
        for session in order { askAgain(session, .restart) }
        harnesses.forgetChanges()
        nextAIs.forgetChanges()
        (nonces, replies, pairing) = ([:], [:], nil)
        hangUp()
        for (session, (seq, message)) in unsent where turns[session]?.isCancelled == false {
            guard let message else { continue }
            (turns[session], unsent[session]) = (nil, nil)
            putBack(message, "monad stopped before the message was sent. \(whatSends(message, in: session))", ["notSent": .integer(seq)], in: session)
            talks[session]?.summary.state = .error
            announce(session)
        }
    }

    /// The computer's clock less the phone's. More than a minute is too much.
    public func set(clockOffset: Duration) {
        self.clockOffset = clockOffset.components.seconds * 1000 + clockOffset.components.attoseconds / 1_000_000_000_000_000
    }

    /// Somebody else is logged in to Tailscale on the phone than `FakeMachine.login`, or the same one again.
    public func set(login: String) { self.login = login }

    /// What the computer itself says to the next requests of this kind that come in, "POST /sessions/*/prompt" for instance,
    /// where a star is any one part of the path. They do nothing then, unless they `ran` all the same. Of several plans for a kind each
    /// is for one request, in their order.
    public func refuse(_ route: String, _ status: Int, _ code: String, times: Int = 1, ran: Bool = false) {
        plans += Array(repeating: Plan(route: route, fate: .refused(status: status, code: code, ran: ran)), count: times)
    }

    /// What it says then. For two of its codes monadd has a sentence that says no more than the code, and the app knows them.
    public static func sentence(of code: String) -> String {
        let stock = [FakeHarnesses.Refusal.model, .effort].first { $0.body["error"]?["code"]?.string == code }
        return stock?.body["error"]?["message"]?.string ?? "The computer says \(code)."
    }

    /// The computer itself says this to a request that somebody holds, and does nothing that it asks for.
    public func answer(_ request: URLRequest, _ status: Int, _ body: Data) -> (Data, HTTPURLResponse) {
        switch door.admit(request, now: now, { sender($0) }) {
        case .refused(let data, let head): return (data, head)
        case .admitted(let asked, let sent):
            bodies.append(("", sent))
            return door.answer(asked, status: status, body: body)
        }
    }

    /// Somebody in between passes the next request of this kind on twice, and the phone gets the second answer.
    public func sayTwice(_ route: String) { plans.append(Plan(route: route, fate: .twice)) }

    /// The next request of this kind arrives and is done, and the line breaks before the phone has a word of the answer.
    public func loseAnswer(to route: String) { plans.append(Plan(route: route, fate: .lost)) }

    /// The computer says no event of these names any more, until the next call. monadd leaves nothing out of a log, so the
    /// streams that have a hole then end in the same step, unless theirs stays withheld: whatever came next on one of them would hide it from the
    /// phone for good.
    public func withhold(_ events: String?...) {
        let before = withheld
        withheld = Set(events.compactMap(\.self))
        if !before.isSubset(of: withheld) { hangUp(\.hasHole) }
    }

    private static func isOne(_ request: String, of route: String) -> Bool {
        let (parts, kind) = (request.split(separator: "/"), route.split(separator: "/"))
        return parts.count == kind.count && zip(parts, kind).allSatisfy { $0 == $1 || $1 == "*" }
    }

    /// With `limits` it is a computer that has limits-v1.
    public func set(projects: [Project], usage: JSONValue? = nil, limits: JSONValue? = nil) {
        if projects != self.projects { foldersChanged() }
        self.projects = projects
        self.usage = usage ?? self.usage
        self.limits = limits ?? self.limits
    }

    /// The areas and what is in them, in the place of what was there. Until then it is a computer without folders-v1. A folder is registered
    /// when a project has it as its `folder`. `used`: where phones started sessions before, and when.
    public func set(areas: [(area: Area, folders: [Folder])], used: [(folder: FolderRef, at: String)] = []) {
        folders = FakeFolders(areas, picks: (folders?.picks ?? []) + used.map { FakeFolders.Pick(folder: $0.folder, at: $0.at) })
        foldersChanged()
    }

    /// No session is told that its own is another one by it.
    private func foldersChanged() { if hasDetails { tell(frame("folders-changed", [:])) } }

    /// "win32" is a computer that takes no area.
    public func set(platform: String) { self.platform = platform }

    /// An older monadd writes only the name of a device that answered.
    private var namesDevices = true
    public func set(namesDevices: Bool) { self.namesDevices = namesDevices }

    private var held: (path: String, go: [CheckedContinuation<Void, Never>])?

    /// News as a newer computer could write them.
    public func say(_ name: String, _ fields: JSONValue) { tell(frame(name, fields)) }

    /// Answers to this path are made and then kept back, as on a slow line.
    public func hold(_ path: String) { held = (path, []) }
    public var isHolding: Bool { held?.go.isEmpty == false }
    public func letGo() {
        let go = held?.go ?? []
        held = nil
        go.forEach { $0.resume() }
    }

    /// The same question, with another card.
    public func replace(_ key: String, with card: JSONValue) {
        guard let index = questions.firstIndex(where: { $0.key == key }) else { return }
        questions[index].card = String(decoding: (try? JSONEncoder().encode(card)) ?? Data(), as: UTF8.self)
        questions[index].nonce = nonce(for: key)
        tell(frame("question", value(questions[index])))
    }

    /// `monad device pair`: the code that it shows. Whatever pairing there was before is forgotten.
    public func openPairing() -> String {
        let code = openCode()
        return code.toCopy ?? code.onScreen
    }

    /// The same with both of its texts. With an open door at home the code on the screen says where that is, and only a camera may take it. The other one
    /// is there to be copied, and a computer that is not in Tailscale has none.
    public func openCode() -> (onScreen: String, toCopy: String?) {
        let opened = Pairing(address: signed, openedAt: now)
        pairing = opened
        func link(_ homes: [HomeAddress]) -> String? {
            door.computer.link(address: opened.address, pairingId: opened.id, secret: opened.secret, machineId: id, homes: homes)
        }
        let toCopy = tailnet == nil ? nil : link([])
        // It has room for three addresses with one port, and for no name.
        guard let onScreen = link(Array((homes ?? []).filter { !$0.isName }.prefix(3))) else {
            preconditionFailure("this computer has no address for a link")
        }
        return (onScreen, toCopy)
    }

    /// What the person types on the computer. When they are the six digits of the phone, it shows four for the phone.
    public func type(digits: String) -> Entry {
        guard var open = pairing else { return .refused("unknown_pairing") }
        guard let phone = open.phone else { return .refused("no_phone_yet") }
        guard !open.isTyped, open.refusal(at: now) == nil else { return .refused("not_waiting") }
        // Nobody can check them before it came, so that is none of the tries.
        guard let reveal = open.reveal else { return .refused("phone_not_ready") }
        let parts = PairingParts(
            secret: open.secret, approvalKey: phone.approvalKey, requestKey: phone.requestKey, signKey: door.computer.signKey,
            agreeKey: door.computer.agreeKey, reveal: reveal, random: open.random)
        defer { pairing = open }
        guard digits == parts.digits, let done = parts.doneDigits else {
            open.wrongEntries += 1
            if open.wrongEntries == 3 { open.failedAt = now }
            return .refused("wrong_digits")
        }
        open.isTyped = true
        return .done(done)
    }

    /// Ctrl-C there.
    public func cancelPairing() {
        if let open = pairing, open.refusal(at: now) == nil, device(madeBy: open.id) == nil { pairing?.failedAt = now }
    }

    /// A phone that is paired already.
    public func device(named name: String, key: any DeviceKey) -> Credentials {
        let device = UUID().uuidString.lowercased()
        let requestKey = SoftwareRequestKey()
        devices[device] = Device(
            name: name, key: key.publicKey, requestKey: Base64URL.encode(requestKey.publicKey), login: tailnet == nil ? nil : Self.login, address: signed)
        let proof = Credentials.Proof(
            signKey: door.computer.signKey, agreeKey: door.computer.agreeKey, door: door.id, requestKey: requestKey.handle)
        return Credentials(machineId: id, address: signed, deviceId: device, proof: proof)
    }

    /// `monad device list`: the names of the phones that are paired.
    public var deviceList: [String] { devices.values.filter { !$0.isRevoked }.map(\.name) }

    public func revokeAll() {
        for device in devices.keys { revoke(device) }
        hangUp()
    }

    private func revoke(_ device: String) {
        mixed?.revoke(device)
        devices[device]?.isRevoked = true
        // None of its messages runs any more. A hold stays as it was.
        for (session, waiting) in queued where waiting.contains(where: { $0.device == device }) {
            queued[session]?.removeAll { $0.device == device }
            if queued[session]?.isEmpty == true { heldQueues.remove(session) }
            queueChanged(session)
        }
        for (session, choice) in permissions.chosen where choice.device == device { askAgain(session, .computer) }
    }

    /// A session with a past. Without `backend` it is on the first one that has the model, and without `effort` it has a high one where there is
    /// one. A model that is nil is the vendor's own. `pictures`: the photos of the first message, those of the second one and so on, as if a phone
    /// had brought them. `files`: the same of its text files, which stand behind them. Only a computer that takes files can have some.
    @discardableResult
    public func tell(
        _ title: String?, project: String? = nil, backend: String? = nil, model: String? = "opus", effort: String? = nil, mode: SessionSummary.Mode = .interactive, context: Double? = nil,
        pinned: Bool = false, lastLine: String? = nil, at time: String? = nil, turns: [(String, [Step])] = [], pictures: [[Photo]] = [],
        files: [[ReadFile]] = []
    ) async -> String {
        let backend = backend ?? harnesses.backend(with: model) ?? "claude-acp"
        let id = make(title: title, project: project, backend: backend, model: model, effort: effort ?? harnesses.usualEffort(of: model, on: backend), mode: mode)
        for (number, (text, steps)) in turns.enumerated() {
            let own = number < pictures.count ? pictures[number] : [], texts = number < files.count ? files[number] : []
            for bytes in own.map(\.bytes) + texts.map(\.file.bytes) { _ = photos.take(bytes) }
            let named = own.enumerated().map { Attachment(sha256: $1.sha256, name: "Photo \($0 + 1).jpg") } + texts.map { Attachment(sha256: $0.file.sha256, name: $0.name) }
            append(.prompt, ["prompt": photos.blocks(NewPrompt(text: text, attachments: named))], to: id)
            for step in steps { await play(step, in: id, isPast: true) }
            append(.turnEnded, ["stopReason": "end_turn"], to: id)
        }
        talks[id]!.summary.state = .idle
        talks[id]!.summary.pinned = pinned
        if let context { talks[id]!.summary.context = ContextUse(used: Int64(context * 200_000), size: 200_000) }
        if let lastLine { talks[id]!.summary.lastLine = lastLine }
        if let time { (talks[id]!.summary.lastActiveAt, talks[id]!.summary.createdAt) = (time, time) }
        return id
    }

    public func set(state: SessionSummary.State, of session: String) {
        talks[session]?.summary.state = state
        announce(session)
    }

    /// False where phones may only read, as in a folder that is not registered any more.
    public func set(isWritable: Bool, of session: String) {
        talks[session]?.summary.writable = isWritable
        announce(session)
    }

    /// As someone changes it at the computer.
    public func set(mode: SessionSummary.Mode, of session: String) {
        askAgain(session, .mode)
        talks[session]?.summary.mode = mode
        if talks[session]?.summary.signsMessages != nil { talks[session]?.summary.signsMessages = mode == .fix || unasked.contains(session) }
        if waitsFor[session] == .switching {
            waitsFor[session] = nil
            // In fix mode a person decides what becomes of it.
            if mode == .fix { queueChanged(session) } else { goOn(session) }
        } else {
            waitsAnew(session)
        }
        announce(session)
    }

    /// True in a picked folder that is no repository. Nil as from an older computer, which signs in fix mode alone.
    public func set(signsMessages: Bool?, of session: String) {
        talks[session]?.summary.signsMessages = signsMessages
        waitsAnew(session)
        announce(session)
    }

    /// The word alone, as one that this app does not know could come: nobody chose it, and the log says nothing. Nil as from a computer where every
    /// session asks. Where not everything asks, each message is signed.
    public func set(permissions: SessionSummary.Permissions?, of session: String) {
        guard let summary = talks[session]?.summary else { return }
        talks[session]?.summary.permissions = permissions
        let asks = permissions == nil || permissions == .ask
        if !asks || summary.signsMessages != nil { talks[session]?.summary.signsMessages = !asks || summary.mode == .fix || unasked.contains(session) }
        announce(session)
    }

    /// `monad permissions allow`: this phone may choose the word from now on.
    public func allow(_ word: SessionSummary.Permissions, on device: String) { permissions.allow(word, on: device) }

    /// The same, when this phone was named before and is not named any more. Wherever the word holds it still does.
    public func forbid(_ word: SessionSummary.Permissions, on device: String) { permissions.forbid(word, on: device) }

    /// Claude Code can decide by itself there, or cannot for this reason. A session in which it does goes on: a test ends it.
    public func set(cannotDecide reason: NoJudge?) {
        permissions.cannotDecide = reason.map { $0 == .changedAddress ? .changedAddress : .versionTooOld }
    }

    /// The computer has heard of these models that they have no such mode.
    public func set(modelsWithoutJudge: Set<String>) { permissions.modelsWithoutJudge = modelsWithoutJudge }

    /// What it says of the word wherever it offers it.
    public func set(says: String?, of word: SessionSummary.Permissions) { permissions.says[word] = says }

    /// `monad permissions forbid`: no phone may choose it, and wherever it holds the session asks again.
    public func forbid(_ word: SessionSummary.Permissions) {
        permissions.forbid(word)
        nonces = [:]
        for session in order where talks[session]?.summary.permissions == word { askAgain(session, .computer) }
    }

    /// As a phone chooses it between two answers. The computer allows it that by then.
    public func choose(_ word: SessionSummary.Permissions, in session: String, by device: String) {
        guard turns[session] == nil else { return }
        permissions.allow(word, on: device)
        stopAsking(session, word, by: device)
    }

    private func stopAsking(_ session: String, _ word: SessionSummary.Permissions, by device: String) {
        guard let summary = talks[session]?.summary else { return }
        permissions.chosen[session] = (device, inAnHour)
        talks[session]?.summary.permissions = word
        talks[session]?.summary.signsMessages = true
        tellWhoDecides(session, summary.permissions ?? .ask, word, .person, FakePermissions.begins(word, with: summary.backend), by: device)
        announce(session)
    }

    /// A phone sends this, signed for what holds there now.
    public func write(_ text: String, in session: String, by device: String) {
        _ = submit(NewPrompt(text: text), in: session, isSigned: true, for: talks[session]?.summary.permissions ?? .ask, by: device)
    }

    /// The session asks again, for this reason. A person or a switch of the mode is one at the computer.
    public func end(_ session: String, for reason: AsksAgain) { askAgain(session, reason) }

    /// An older computer offers fewer: "prompt-v1" alone, or none of them.
    public func set(queueCapabilities: [String]) { self.queueCapabilities = queueCapabilities }

    /// An older computer has fewer of "usage-v1" and "changes-v1", or none.
    public func set(usageCapabilities: [String]) { self.usageCapabilities = usageCapabilities }

    /// Holds what waits in a session, for a reason that no request of a phone makes. `asking`: not everything asks there, and the first message was
    /// not signed for that. `switching`: its mode is being switched at the computer. `message`: the session was stopped before its first message was
    /// sent. The log has the first message for two of them.
    public func hold(queueOf session: String, for reason: HeldFor) {
        heldQueues.insert(session)
        waitsFor[session] = reason == .message ? nil : reason
        queueChanged(session)
        let why: String? =
            switch reason {
            case .asking: FakePermissions.waits(talks[session]?.summary.permissions ?? .skip)
            case .message: "This session was stopped before its first message was sent. So that waits: send a message, and both are sent. Or take it back."
            case .choice, .switching: nil
            }
        guard let why, hasDetails, let first = queued[session]?.first else { return }
        // Of each message it is said once.
        if reason == .asking {
            if permissions.told[session] == first.prompt.id { return }
            permissions.told[session] = first.prompt.id
        }
        append(.error, ["message": .string(why), "heldFor": .string(reason.rawValue), "promptId": .string(first.prompt.id), "notice": true], to: session)
    }

    /// What it waited for has come: the session asks again, or the switch of its mode failed.
    public func letQueueGo(in session: String) { goOn(session) }

    /// A way in which a turn ends before the agent has the message, without anybody's decision about it.
    public enum Unreached: Sendable {
        /// The agent failed by itself, and says this.
        case failed(String)
        /// The chat is longer than its model takes, in these words.
        case tooLong(String)
        /// A switch of the mode took the agent from the message, and failed.
        case switched
    }

    /// A page of a log has at most so many events from now on, and then it can begin within a turn. monadd cuts one that is very long.
    public func cutPages(to events: Int) { longestPage = events }

    /// The next message that starts ends so. After several calls the next ones do, one after the other.
    public func endNext(_ how: Unreached) { ends.append(how) }

    /// Until then it is a computer without photos-v1, which refuses a message that names some.
    public func set(takesPhotos: Bool) { photos.isOn = takesPhotos }

    /// It takes text files too (files-v1), if it takes photos.
    public func set(takesFiles: Bool) { photos.takesFiles = takesFiles }

    /// From now on a loop of monad's own has room for so many bytes of words and text files in one message. It says so of a longer one with a file, and
    /// its model never has it. A real one counts tokens.
    public func set(room: Int?) { photos.roomInALoop = room }

    /// From now on no photo arrives before monadd stops waiting for it. Nobody signs what it says then: it has not read who is there.
    public func set(isSlow: Bool) { photos.isSlow = isSlow }

    /// This photo had to go for others, or somebody deleted it there.
    public func forget(photo sha256: String) { photos.forget(sha256) }

    /// Who goes on where an AI has reached its limit, each as the route has it, and only who stands as `ready` can. Nil is a computer without next-v1, as
    /// all of them are at first. An empty list is switched off.
    public func set(next list: [JSONValue]?) { nextAIs.list = list }

    /// `monad next set`, while a phone shows the list of before.
    public func computer(sets list: [JSONValue]) { nextAIs.list = list }

    /// A computer with a list that has next-v1 and not next-v2.
    public func set(hasNextAlone: Bool) { nextAIs.hasNextAlone = hasNextAlone }

    /// From now on each answer of this one ends at its limit, until nil takes that away.
    public func set(limit: Limit?, of backend: String) { nextAIs.limits[backend] = limit }

    /// The AI that goes on is slow: from now on it has the chat, and says nothing before it is let go.
    public func holdNextAI() { heldNextAI = heldNextAI ?? [] }
    public func letNextAIGo() {
        let go = heldNextAI ?? []
        heldNextAI = nil
        go.forEach { $0.resume() }
    }
    private var heldNextAI: [CheckedContinuation<Void, Never>]?

    /// Puts these messages into the queue, instead of what waits there. Without `signatures` it is an older computer. An id that begins with
    /// "note-", as monadd makes them, is the note of a denial.
    public func setQueueSample(in session: String, signatures: Bool, held: Bool, rows: [(id: String, text: String, recorded: Bool)]) {
        queueCapabilities = signatures ? ["prompt-v1", "queue-signatures-v1"] : ["prompt-v1"]
        let waiting = rows.map { Waiting(prompt: NewPrompt(id: $0.id, text: $0.text), isSigned: $0.recorded, device: nil, queuedAt: tick()) }
        queued[session] = waiting
        for one in waiting { promptReceipts[session, default: [:]][one.prompt.id] = (one.prompt, .queued) }
        if held { heldQueues.insert(session) } else { heldQueues.remove(session) }
        waitsFor[session] = nil
        queueChanged(session)
    }

    public func add(_ event: LogEvent.Kind, _ payload: JSONValue, to session: String) {
        append(event, payload, to: session)
    }

    /// A question as it is written here, for cards that no agent makes every day.
    public func ask(_ card: JSONValue, in session: String) {
        let key = "card-\(seq)"
        var call: [String: JSONValue] = ["toolCallId": .string(key), "title": card["command"] ?? card["title"] ?? "", "kind": card["kind"] ?? "other", "status": "pending"]
        if let command = card["command"] { call["rawInput"] = ["command": command] }
        update(call.merging(["sessionUpdate": "tool_call"]) { $1 }, session)
        // The log names a choice otherwise than the card does.
        let options = (card["choices"]?.array ?? []).map { choice -> JSONValue in
            ["optionId": choice["id"] ?? .null, "name": choice["name"] ?? .null, "kind": choice["kind"] ?? .null]
        }
        append(.permissionRequested, ["toolCall": .object(call), "options": .array(options)], to: session)
        let question = Question(
            key: key, sessionId: session, sessionTitle: talks[session]?.summary.title, seq: seq, askedAt: tick(),
            card: String(decoding: (try? JSONEncoder().encode(card)) ?? Data(), as: UTF8.self), nonce: nonce(for: key))
        questions.append(question)
        talks[session]?.summary.state = .waiting
        talks[session]?.summary.openQuestions = 1
        announce(session)
        tell(frame("question", value(question)))
    }

    public func log(of session: String) -> [LogEvent] { talks[session]?.log ?? [] }
    public func summary(of session: String) -> SessionSummary? { talks[session]?.summary }
    public func open() -> [Question] { questions }

    /// Someone at the computer answers.
    public func answerAtTheComputer(_ key: String, yes: Bool) { settle(key, yes: yes, by: "computer") }

    /// The agent does not want to know any more, or it stopped: nobody answers.
    public func agentTakesBack(_ key: String) { settle(key, yes: nil, by: nil) }

    /// Has the agent work on a message now, as if it came from the computer. What waits for a person goes on after it.
    public func work(on text: String, in session: String) {
        if heldQueues.remove(session) != nil { queueChanged(session) }
        start(NewPrompt(text: text), in: session, isSigned: nil)
    }

    /// Another thing that a new session can run on, behind all others where no place is named.
    public func add(backend: JSONValue, at place: Int? = nil) { harnesses.add(backend, at: place) }

    /// What it knows of the models there by now. Of Claude's it knows none before the first session that does not run in a copy, and the efforts
    /// of one only once that ran.
    public func set(models: JSONValue, state: String = "ready", ofBackend backend: String) {
        harnesses.set(harnesses.backends.map { known in
            guard known["id"]?.string == backend, let fields = known.object else { return known }
            return .object(fields.merging(["models": models, "state": .string(state)]) { $1 })
        })
    }

    /// All that a new session can run on, each as the computer says it. What Claude Code told before is forgotten.
    public func set(backends: [JSONValue]) { harnesses.set(backends) }

    /// Somebody writes the settings of monad's own loop anew: all providers that they have now, and nil when nobody can read them. A phone hears
    /// nothing of it, and what a message does with it is found out as it goes out. The next `set(backends:)` replaces it.
    public func set(providers: [Provider]?) { harnesses.set(providers) }

    /// The next answer still has what was seen last, and with it a look begins that finds these.
    public func look(finds backends: [JSONValue]) { harnesses.found = { $0.set(backends) } }
    /// The same with the settings of monad's own loop and the servers that are there by then.
    public func look(finds providers: [Provider]) { harnesses.found = { $0.set(providers) } }

    /// The next agent that is no loop does not start, for this reason. Its session is there, and is closed.
    public func set(startFails message: String?) { harnesses.startFails = message }

    /// monadd ends as the next session is written down and its first message is not. It is there again at once, and a session asks after that.
    public func endBeforeTheMessage() { endsBeforeTheMessage = true }
    private var endsBeforeTheMessage = false

    /// A server takes its time. Whoever names a model that the list does not have waits from now on until the look is over, in monadd for 2 s at
    /// most. Everybody else gets an answer meanwhile.
    public func holdLook() { heldLook = heldLook ?? [] }
    public var isLooking: Bool { heldLook?.isEmpty == false }
    public func letLookEnd() {
        let go = heldLook ?? []
        heldLook = nil
        go.forEach { $0.resume() }
    }
    private var heldLook: [CheckedContinuation<Void, Never>]?

    /// An older computer has fewer of "harness-v1", "options-v1", "providers-v1", "details-v1", "modes-v1" and "auto-v1", or none.
    public func set(harnessCapabilities: [String]) { harnesses.capabilities = harnessCapabilities }
    private var hasDetails: Bool { harnesses.capabilities.contains("details-v1") }
    private var hasModes: Bool { harnesses.capabilities.contains("modes-v1") }

    /// What Claude Code told this session itself, as the settings of its folder have it. Nil for the list of the computer.
    public func set(models: [JSONValue]?, of session: String) { harnesses.set(models: models, of: session) }

    /// Nobody knows the models there until a session ran in a chat or in a folder itself. What the list has now is what the vendor tells then.
    public func hideModels(ofBackend backend: String) { harnesses.hideModels(ofBackend: backend) }

    /// Nobody knows the efforts of this model until a message ran on it. Then they are in every list, and no event says so.
    public func hideEfforts(of model: String) { harnesses.hideEfforts(of: model) }

    /// For how long a change counts among the ten that a phone can make. In monadd it is a minute.
    public func set(changeWindow: Duration) { harnesses.changeWindow = changeWindow.components.seconds * 1000 }

    /// Someone at the computer chooses what runs from the next message on. Nil is the vendor's own.
    public func chooseAtTheComputer(model: String?, effort: String? = nil, in session: String) {
        guard let now = choice(of: session) else { return }
        choose(FakeHarnesses.Choice(backend: now.backend, model: model, effort: effort), in: session, by: ["by": "human"])
    }

    /// Claude Code takes none of these from now on. The lists still have them until it tells, which it does as a message starts.
    public func set(refusedModels: Set<String>, refusedEfforts: Set<String> = []) {
        (harnesses.refusedModels, harnesses.refusedEfforts) = (refusedModels, refusedEfforts)
    }

    /// Claude Code takes long to start: what comes into a log from now on runs only when it is let go, with what held when it came.
    public func holdVendor() { heldVendor = heldVendor ?? [] }
    public func letVendorGo() {
        let go = heldVendor ?? []
        heldVendor = nil
        go.forEach { $0.resume() }
    }
    private var heldVendor: [CheckedContinuation<Void, Never>]?

    // MARK: Transport

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await send(request, by: .tailnet) }
    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await open(request, by: .tailnet) }

    func send(_ request: URLRequest, by way: Way) async throws -> (Data, HTTPURLResponse) {
        if !isOpen(way) { throw URLError(.cannotConnectToHost) }
        if way == .tailnet, let page = page(request) { return page }
        let name = note(request)
        let answer = try await come(request, name, way)
        if let held, request.url?.path().hasSuffix(held.path) == true { await withCheckedContinuation { self.held?.go.append($0) } }
        return answer
    }

    func open(_ request: URLRequest, by way: Way) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        if !isOpen(way) { throw URLError(.cannotConnectToHost) }
        if way == .tailnet, let (data, head) = page(request) { return (head, AsyncThrowingStream { $0.yield(data); $0.finish() }) }
        let name = note(request)
        var opened: AsyncThrowingStream<Data, any Error>?
        let (data, head) = try await come(request, name, way, &opened)
        return (head, opened ?? AsyncThrowingStream { if !data.isEmpty { $0.yield(data) }; $0.finish() })
    }

    private func come(_ request: URLRequest, _ name: String, _ way: Way) async throws -> (Data, HTTPURLResponse) {
        var none: AsyncThrowingStream<Data, any Error>?
        return try await come(request, name, way, &none)
    }

    /// The whole answer to a request, or the headers of the stream that it asks for.
    private func come(
        _ request: URLRequest, _ name: String, _ way: Way, _ stream: inout AsyncThrowingStream<Data, any Error>?
    ) async throws -> (Data, HTTPURLResponse) {
        if photos.isSlow, name == "POST /attachments", case .refused(let data, let head) = door.unsigned(408, "request_timeout") { return (data, head) }
        guard let index = plans.firstIndex(where: { Self.isOne(name, of: $0.route) }) else { return await admit(request, way, &stream) }
        let fate = plans[index].fate
        if case .refused = fate { return await admit(request, way, plan: index, &stream) }
        plans.remove(at: index)
        _ = await admit(request, way, &stream)
        if case .lost = fate { throw URLError(.networkConnectionLost) }
        stream = nil
        return await admit(request, way, &stream)
    }

    private func admit(
        _ request: URLRequest, _ way: Way, plan: Int? = nil, _ stream: inout AsyncThrowingStream<Data, any Error>?
    ) async -> (Data, HTTPURLResponse) {
        // monadd's doors at home and behind a relay hang up on whoever names nobody that they know, before anything else is looked at.
        if way != .tailnet, sender(request.value(forHTTPHeaderField: ProofHeader.device.rawValue) ?? "", by: way) == nil { return Self.hangsUp(on: request) }
        switch door.admit(request, now: now, { sender($0, by: way) }) {
        case .refused(let data, let head): return (data, head)
        case .admitted(let asked, let body):
            let asking = asking(asked, body, way)
            bodies.append((requests.last ?? "", body))
            if let plan, case .refused(let status, let code, let ran) = plans.remove(at: plan).fate {
                if ran { _ = answer(asking) }
                let said = encoded((status, Self.refusal(code, Self.sentence(of: code))))
                return door.answer(asked, status: said.0, body: said.1)
            }
            await lookFor(asking)
            if isRevoked(asking.sender) { return door.refuse(asked, 401, "device_revoked") }
            if isStream(asking) {
                let (head, first, sealer) = door.stream(asked)
                stream = listen(asking, first: first, sealer: sealer)
                return (Data(), head)
            }
            let (status, said) = answer(asking)
            return door.answer(asked, status: status, body: said)
        }
    }

    /// monadd looks for a model of its own loop that a start or a choice names and that is not in its list, and at the gated harnesses before each start,
    /// also before a choice where that is a local model in Claude Code. All else is judged after that.
    private func lookFor(_ asking: Asking) async {
        let route = "\(asking.method) \(asking.path.last ?? "")"
        guard ["POST sessions", "PUT options", "POST provider"].contains(route), let backend = asking.body["backend"]?.string,
            FakeHarnesses.isGated(backend) ? route == "POST sessions" || FakeHarnesses.isLocal(backend)
                : FakeHarnesses.loop(backend) != nil && !harnesses.isOffered(backend, to: asking.path.dropFirst().first ?? "")
        else { return }
        if heldLook != nil { await withCheckedContinuation { heldLook?.append($0) } }
        harnesses.look()
    }

    /// The same few bytes for everybody, which nobody signed.
    private static func hangsUp(on request: URLRequest) -> (Data, HTTPURLResponse) {
        guard let url = request.url,
            let head = HTTPURLResponse(url: url, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: ["Content-Length": "0", "Connection": "close"])
        else { preconditionFailure("this is no request") }
        return (Data(), head)
    }

    /// By its name in `requests`.
    private func note(_ request: URLRequest) -> String {
        requests.append("\(request.httpMethod ?? "GET") /\(Self.path(request.url?.path(percentEncoded: true) ?? "").joined(separator: "/"))")
        return requests.last ?? ""
    }

    private static func path(_ path: String) -> [String] {
        path.dropFirst("/app/v1/".count).split(separator: "/").map { $0.removingPercentEncoding ?? "" }
    }

    // MARK: Streams

    private func isStream(_ asking: Asking) -> Bool {
        guard asking.method == "GET", devices[asking.sender] != nil else { return false }
        return asking.path == ["stream"] || asking.path.last == "events" && asking.query["after"] != nil && talks[asking.path.dropFirst().first ?? ""] != nil
    }

    private func listen(_ asking: Asking, first: Data, sealer: StreamSealer) -> AsyncThrowingStream<Data, any Error> {
        let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        let key = UUID()
        // As monadd does. Without a sign of life the phone takes a quiet stream for a dead one after 45 seconds, and opens it anew.
        let alive = Task { [weak self, keepalive] in
            while (try? await Task.sleep(for: keepalive)) != nil { await self?.emit(Self.signOfLife, to: key) }
        }
        out.onTermination = { _ in
            alive.cancel()
            Task { await self.left(key) }
        }
        out.yield(first)
        let session = asking.path == ["stream"] ? nil : asking.path[1]
        if session == nil, !listeners.values.contains(where: { $0.session == nil }) { gone = [] }
        listeners[key] = Listener(device: asking.sender, session: session, way: asking.way, out: out, sealer: sealer)
        if let session {
            let after = Int64(asking.query["after"] ?? "") ?? 0
            for event in talks[session]?.log ?? [] where event.seq > after { emit(frame(event), to: key) }
        } else {
            emit(frame("hello", ["machineId": .string(id)]), to: key)
            for session in order where queued[session]?.isEmpty == false { emit(queueNews(session), to: key) }
        }
        return stream
    }

    private func left(_ key: UUID) { listeners[key] = nil }

    /// To everybody who listens to the computer.
    private func tell(_ frame: Frame) {
        for (key, listener) in listeners where listener.session == nil { emit(frame, to: key) }
    }

    /// The only way into a stream. The seal counts, so an event is sealed and sent in one step: its count is its place.
    private func emit(_ frame: Frame, to key: UUID) {
        guard !withheld.contains(frame.name) else {
            if listeners[key]?.session != nil { listeners[key]?.hasHole = true }
            return
        }
        guard let bytes = bytes(frame, for: key) else { return }
        listeners[key]?.out.yield(bytes)
    }

    private func bytes(_ frame: Frame, for key: UUID) -> Data? {
        listeners[key]?.sealer.seal(Data(frame.text.utf8))
    }

    private static let signOfLife = Frame(name: "", text: ": keepalive\n\n")

    private func frame(_ name: String, _ data: JSONValue, id: Int64? = nil) -> Frame {
        let text = String(decoding: (try? JSONEncoder().encode(data)) ?? Data(), as: UTF8.self)
        return Frame(name: name, text: "\(id.map { "id: \($0)\n" } ?? "")event: \(name)\ndata: \(text)\n\n")
    }

    private func frame(_ event: LogEvent) -> Frame { frame("event", value(event), id: event.seq) }

    private func value(_ body: some Encodable) -> JSONValue {
        (try? JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(body))) ?? .null
    }

    // MARK: Who asks

    static func refusal(_ code: String, _ message: String) -> JSONValue { ["error": ["code": .string(code), "message": .string(message)]] }

    private static let nothing = (404, refusal("not_found", "There is nothing here."))
    private static let reused = (409, refusal("prompt_id_reused", "This message id was already used for something else."))
    private static let gone = (410, refusal("question_gone", "This question does not wait for an answer any more."))
    private static let unseen = (404, refusal("project_unavailable", "A phone cannot use that folder now."))
    private static let invalid = (400, refusal("invalid_request", "The request is not valid."))

    /// The computer's clock.
    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) + clockOffset }

    /// The device that this pairing made, while it is paired.
    private func device(madeBy pairing: String) -> Device? { devices.values.first { $0.pairingId == pairing && !$0.isRevoked } }

    /// Who has this id, or nobody. A pairing without a device is known for one more minute than it is good, and one with a device until it
    /// is over. The device answers for it as long as it is paired. Only on Tailscale's way somebody says who is logged in to it, and that counts where
    /// somebody said it at the pairing too.
    private func sender(_ id: String, by way: Way = .tailnet) -> FakeDoor.Sender? {
        func isOther(_ kept: String?) -> Bool { way == .tailnet && kept != nil && kept != login }
        func sender(_ device: Device) -> FakeDoor.Sender {
            FakeDoor.Sender(
                requestKey: device.requestKey, refusal: device.isRevoked ? "device_revoked" : nil, hasOtherLogin: isOther(device.login),
                address: device.address)
        }
        if let device = devices[id] { return sender(device) }
        let made = device(madeBy: id).map(sender)
        // Nobody pairs through a relay.
        if way == .relay { return made }
        guard let open = pairing, open.id == id, open.phone?.isPaired == true ? made != nil && now < open.end : now < open.end + 60_000 else { return made }
        var known = made ?? FakeDoor.Sender(
            requestKey: open.phone?.requestKey, refusal: open.refusal(at: now), hasOtherLogin: isOther(open.login), address: open.address)
        (known.secret, known.taken) = (open.secret, open.phone)
        return known
    }

    private func asking(_ asked: FakeDoor.Asked, _ body: Data, _ way: Way) -> Asking {
        let request = asked.fields.request
        let parts = request.target.split(separator: "?", maxSplits: 1)
        let pairs = (parts.count == 2 ? parts[1] : "").split(separator: "&").map { pair in
            let sides = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map { $0.removingPercentEncoding ?? "" }
            return (sides[0], sides.count == 2 ? sides[1] : "")
        }
        arrived += 1
        return Asking(
            number: arrived, method: request.method, target: request.target, path: Self.path(String(parts[0])), query: Dictionary(pairs) { $1 }, data: body, sender: asked.id,
            way: way, approval: asked.approval)
    }

    /// As monadd does it: the number first, which is used up by looking, and then the signature over what arrived. Nil when both
    /// are good. An answer takes a number that came with its question, and no other. That one signs nothing else.
    private func refusal(of asking: Asking, with key: String, for purpose: String = "") -> (Int, JSONValue)? {
        let isFresh = nonces.removeValue(forKey: asking.approval?.nonce ?? "") == purpose
        guard isSigned(asking, with: key) else { return (401, Self.refusal("signature_invalid", "The request's signature is not valid.")) }
        if isFresh { return nil }
        return (401, Self.refusal("nonce_refused", "That took too long, was sent before, or was taken back because somebody had a session ask again or a chat went to another AI. Look at it again, then sign once more."))
    }

    private func isSigned(_ asking: Asking, with key: String) -> Bool {
        guard let approval = asking.approval else { return false }
        let fields = SignedRequestFields(
            method: asking.method, target: asking.target, machineId: id, subjectId: asking.sender, nonce: approval.nonce, body: asking.data)
        return ProofSignature.fits(approval.signature, of: fields.text, by: key)
    }

    private func nonce(for purpose: String = "") -> String {
        let nonce = ProofForm.random(32)
        nonces[nonce] = purpose
        return nonce
    }

    // MARK: Routes

    private func encoded(_ answer: (Int, JSONValue)) -> (Int, Data) { (answer.0, (try? JSONEncoder().encode(answer.1)) ?? Data()) }

    /// These bytes and no others go out: a confirmation of a mixed turn has their hash.
    private func answer(_ asking: Asking) -> (Int, Data) {
        let said = route(asking)
        // It comes back as it was sent, and is no JSON.
        if said.0 == 200, asking.path == ["attachments", "read"], let photo = photos.kept[asking.body["sha256"]?.string ?? ""] { return (200, photo) }
        let answer = encoded(said)
        if answer.0 == 200, asking.method == "POST", asking.path.count == 3, asking.path[0] == "mixed", asking.path[2] == "preview",
            let confirmation = said.1["confirmation"]?.string
        {
            mixed?.seal(confirmation, in: asking.path[1], response: answer.1)
        }
        return answer
    }

    /// Who is to say yes, as an address names it. Nil for a word that monadd does not know, and for any word at a computer of before.
    private func word(_ query: [String: String], atStart: Bool = true) -> SessionSummary.Permissions? {
        guard let name = query["permissions"] else { return atStart ? .ask : nil }
        let word = SessionSummary.Permissions(rawValue: name)
        return hasModes && ([.auto, .skip].contains(word) || atStart && word == .ask) ? word : nil
    }

    /// What monadd looks at of a backend, as if the session were one in a registered folder itself.
    private func about(_ backend: String, model: String? = nil) -> FakePermissions.About {
        let hasNone = model.map(permissions.modelsWithoutJudge.contains) == true
        return .init(backend: backend, cannotDecide: !harnesses.capabilities.contains("auto-v1") ? .notAvailable : hasNone ? .modelCannot : permissions.cannotDecide)
    }

    private func about(_ summary: SessionSummary) -> FakePermissions.About {
        var about = about(summary.backend, model: summary.model)
        about.mode = summary.mode
        about.isRegistered = summary.writable
        about.origin = summary.picked == true ? .picked : summary.project == nil ? .chat : copies.contains(summary.id) ? .copy : nil
        return about
    }

    /// All that there are for a phone, each with the names that its query may have.
    private static let routes: [String: Set<String>] = [
        "POST /challenge": [], "GET /machine": [], "GET /stream": [], "GET /projects": [], "POST /folders": [], "GET /permissions": [], "GET /limits": [], "POST /search": [],
        "DELETE /device": [], "GET /usage": ["from", "to"], "GET /sessions": ["cursor", "limit", "archived"], "POST /sessions": ["permissions"], "GET /sessions/*": [],
        "PATCH /sessions/*": [], "GET /sessions/*/events": ["before", "after", "limit"], "GET /sessions/*/queue": ["signatures"],
        "DELETE /sessions/*/queue/*": [], "POST /sessions/*/prompt": ["permissions"], "POST /sessions/*/asking": ["permissions"], "POST /sessions/*/ask-again": [],
        "POST /sessions/*/cancel": [], "POST /sessions/*/close": [],
        "GET /sessions/*/options": [], "PUT /sessions/*/options": [], "POST /sessions/*/provider": [], "POST /sessions/*/permissions/*": [], "GET /sessions/*/changes": [],
        "GET /sessions/*/changes/*": ["version"], "GET /mixed": ["before"], "GET /mixed/destinations": [], "POST /mixed": [],
        "POST /attachments": [], "POST /attachments/read": [], "GET /next": [], "PUT /next": [], "POST /sessions/*/back": [],
        "GET /mixed/*": ["before", "after"], "POST /mixed/*/preview": [], "POST /mixed/*/confirm": [], "POST /mixed/*/cancel": [],
    ]

    private func route(_ asking: Asking) -> (Int, JSONValue) {
        let (method, path, query, body, nothing) = (asking.method, asking.path, asking.query, asking.body, Self.nothing)
        if method == "POST", path == ["pair"] { return pair(asking) }
        // The id of a pairing may ask for its device and for nothing else, and that of a device for everything but that.
        guard let key = devices[asking.sender].map({ Base64URL.encode($0.key) }) else {
            return method == "POST" && path == ["pair", "token"] ? token(asking) : nothing
        }
        if path.first == "mixed", mixed == nil { return nothing }
        if path.first == "attachments", !photos.isOn { return nothing }
        let route = "\(method) /\(path.joined(separator: "/"))"
        guard let names = Self.routes.first(where: { Self.isOne(route, of: $0.key) })?.value else { return nothing }
        guard names.isSuperset(of: query.keys) else { return Self.invalid }
        let device = asking.sender
        func signed(answering question: String = "", _ then: () -> (Int, JSONValue)) -> (Int, JSONValue) {
            refusal(of: asking, with: key, for: question) ?? then()
        }
        if path.first == "mixed" {
            let route = Array(path.dropFirst())
            switch method {
            case "GET": return mixed?.read(route, query: query, device: device) ?? nothing
            case "POST" where mixed != nil: return signed { mixed?.write(route, body: body, device: device) ?? nothing }
            default: return nothing
            }
        }
        switch (method, path.first ?? "", path.count) {
        case ("POST", "challenge", 1): return (200, ["nonce": .string(nonce()), "expiresInMs": 60_000])
        case ("GET", "machine", 1):
            let newest = photos.capabilities + nextAIs.capabilities
            let capabilities = ["sessions"] + usageCapabilities + (mixed == nil ? [] : ["mixed-v1"]) + queueCapabilities + harnesses.capabilities
                + (folders == nil ? [] : ["folders-v1"]) + (limits == nil ? [] : ["limits-v1"]) + (homes == nil ? [] : ["ways-v1"]) + newest
            defer { harnesses.look() }
            var info: [String: JSONValue] = [
                "id": .string(id), "name": .string(name), "platform": .string(platform), "version": "0.1.0", "capabilities": value(capabilities),
                "backends": .array(harnesses.listed.map { one in
                    guard hasModes, let fields = one.object, let backend = fields["id"]?.string else { return one }
                    return .object(fields.merging(["permissions": permissions.offers(to: device, about: about(backend))]) { $1 })
                }),
            ]
            if let homes {
                let doors = homes.map { value(MachineInfo.Way(kind: .home, hosts: [$0.host], port: Int($0.port))) }
                func way(_ kind: String, _ to: some Encodable) -> JSONValue { .object((value(to).object ?? [:]).merging(["kind": .string(kind)]) { $1 }) }
                // Where it is in Tailscale is news only to a phone that signs another address.
                let named = tailnet.flatMap { $0.address == devices[device]?.address ? nil : way("tailnet", $0) }
                info["ways"] = .array(doors + [named, relay.map { way("relay", $0) }].compactMap(\.self))
            }
            return (200, photos.said(.object(info)))
        case ("POST", "attachments", 1): return photos.take(asking.data)
        case ("POST", "attachments", 2):
            guard let sha256 = body["sha256"]?.string else { return Self.invalid }
            return photos.kept[sha256] == nil ? nothing : (200, .null)
        case ("GET", "next", 1): return nextAIs.answer ?? nothing
        case ("PUT", "next", 1):
            guard nextAIs.list != nil else { return nothing }
            return nextAIs.change(body, by: device, at: now, within: harnesses.changeWindow) ?? Self.invalid
        case ("GET", "projects", 1):
            guard let folders else { return (200, ["projects": value(projects)]) }
            return (200, ["projects": value(projects), "areas": value(folders.areas.map(\.area)), "recent": .array(folders.recent(projects: projects))])
        case ("POST", "folders", 1):
            guard let folders else { return nothing }
            guard let ref = FakeFolders.ref(body) else { return Self.invalid }
            return folders.level(ref, projects: projects).map { (200, $0) } ?? Self.unseen
        case ("GET", "permissions", 1):
            // Each list has new numbers. The older ones are still good.
            for index in questions.indices { questions[index].nonce = nonce(for: questions[index].key) }
            return (200, ["questions": value(questions)])
        case ("GET", "usage", 1):
            guard usageCapabilities.contains("usage-v1") else { return nothing }
            return used(from: query["from"], to: query["to"]).map { (200, $0) } ?? Self.invalid
        case ("GET", "limits", 1): return limits.map { (200, $0) } ?? nothing
        case ("POST", "search", 1):
            // The words are not in the target, which is not sealed.
            guard let fields = body.object, let words = fields["q"]?.string, Set(fields.keys).isSubset(of: ["q", "limit"]) else { return Self.invalid }
            return (200, ["hits": .array(search(words))])
        case ("DELETE", "device", 1):
            revoke(device)
            hangUp { $0.device == device }
            return (200, [:])
        case ("GET", "sessions", 1):
            let sorted = order.compactMap { talks[$0]?.summary }.filter { !$0.archived }.sorted { ($0.lastActiveAt, $0.id) > ($1.lastActiveAt, $1.id) }
            let from = Int(query["cursor"] ?? "") ?? 0
            let limit = Int(query["limit"] ?? "") ?? 50
            let next: JSONValue = from + limit < sorted.count ? .string(String(from + limit)) : .null
            return (200, ["sessions": .array(sorted.dropFirst(from).prefix(limit).map(news)), "next": next])
        case ("POST", "sessions", 1):
            guard let word = word(query) else { return Self.invalid }
            return signed {
                // A start that comes again gives the session that the first one made, or fails like it.
                guard let prompt = photos.read(body["prompt"]) else { return Self.invalid }
                let key = "\(device) \(prompt.id)", shown = body["shown"]
                if let shown, !hasDetails || !Self.isShown(shown, hasFolder: body["projectId"]?.string != nil || body["folder"]?.object != nil) { return Self.invalid }
                if let start = starts[key] {
                    guard start.body == asking.data, start.word == word else { return reused(for: start.session) }
                    if let refusal = start.refusal { return (refusal.status, refusal.body) }
                    // One that never went in goes in now.
                    if promptReceipts[start.session]?[prompt.id] == nil {
                        if let refusal = photos.refusal(of: prompt) { return refusal }
                        self.start(prompt, in: start.session, isSigned: true, for: word, by: device)
                    }
                    return (200, summary(start.session))
                }
                let (named, isCopy, isFix) = (body["projectId"]?.string, body["ownCopy"] == true, body["mode"] == "fix")
                let ref = FakeFolders.ref(body["folder"])
                if body["folder"] != nil, folders == nil || named != nil || ref?.isArea != false { return Self.invalid }
                let isChat = named == nil && ref == nil
                if isFix, !isCopy || isChat { return (400, Self.refusal("mode_refused", "A phone starts interactive sessions, or fix sessions in their own copy.")) }
                if isChat, isCopy { return Self.invalid }
                let choice = FakeHarnesses.Choice(backend: body["backend"]?.string ?? "", model: body["model"]?.string, effort: body["effort"]?.string)
                if let refusal = harnesses.refusal(of: choice, inFolder: !isChat, isFix: isFix, text: prompt.text) { return (refusal.status, refusal.body) }
                let project = if let ref { folders?.project(at: ref, among: projects) } else { projects.first { $0.id == named } }
                let picked = project == nil ? ref.flatMap { folders?.folder(at: $0) } : nil
                // Where a test named no folder at all, any is one.
                if !isChat, project == nil, picked == nil, ref != nil || !projects.isEmpty { return Self.unseen }
                // Before anything is made: what is refused later is refused for good.
                if let refusal = photos.refusal(of: prompt) { return refusal }
                // What the person saw before the finger has to be so still. monadd registers no folder but a repository.
                if let folder = shown?["folder"] {
                    let now = ["registered": picked == nil, "repository": picked?.isRepository != false]
                    guard now.allSatisfy({ folder[$0.key] == nil || folder[$0.key] == .bool($0.value) }) else {
                        return (409, Self.refusal("folder_changed", "That folder changed while the session was starting. Nothing was sent. Choose it again."))
                    }
                }
                if let provider = shown?["provider"], !harnesses.isAsShown(provider, on: choice.backend) {
                    return (FakeHarnesses.Refusal.agreement.status, FakeHarnesses.Refusal.agreement.body)
                }
                if picked != nil, isCopy {
                    return (400, Self.refusal("not_registered", "Its own copy and fix mode need a folder that is registered on the computer: monad project add <folder>."))
                }
                if word != .ask {
                    var about = about(choice.backend, model: choice.model)
                    (about.mode, about.origin) = (isFix ? .fix : .interactive, isChat ? .chat : isCopy ? .copy : picked != nil ? .picked : nil)
                    if let reason = permissions.reason(against: word, for: device, about: about) { return FakePermissions.refused(reason, word, with: choice.backend) }
                }
                let id = make(
                    title: nil, project: project?.name ?? picked?.name ?? named, backend: choice.backend, model: choice.model, effort: choice.effort,
                    mode: .init(rawValue: body["mode"]?.string ?? "interactive"))
                if isCopy { copies.insert(id) }
                if let picked, let ref, let summary = talks[id]?.summary {
                    talks[id]?.summary.project?.id = folders?.pick(ref, at: summary.createdAt) ?? ""
                    talks[id]?.summary.picked = true
                    if !picked.isRepository { unasked.insert(id) }
                }
                if folders != nil { talks[id]?.summary.signsMessages = isFix || unasked.contains(id) }
                // While the agent starts, so the log has it before the first message.
                if word != .ask { stopAsking(id, word, by: device) }
                let failure = harnesses.failure(ofStarting: choice, in: id, at: place(of: id))
                starts[key] = (asking.data, word, id, failure?.refusal)
                if let (refusal, message) = failure {
                    append(.error, ["message": .string(message)], to: id)
                    close(id, by: device)
                    return (refusal.status, refusal.body)
                }
                if endsBeforeTheMessage {
                    endsBeforeTheMessage = false
                    askAgain(id, .restart)
                    return (500, Self.refusal("internal", "Something went wrong on the computer."))
                }
                start(prompt, in: id, isSigned: true, for: word, by: device)
                return (200, summary(id))
            }
        case (_, "sessions", 2...):
            guard var talk = talks[path[1]] else { return nothing }
            let id = path[1]
            switch (method, path.dropFirst(2).first ?? "", path.count) {
            case ("GET", "", 2): return (200, summary(id))
            case ("PATCH", "", 2):
                // No session in which not a person says yes goes out of sight.
                if body["archived"] == true, let word = talk.summary.permissions, word != .ask {
                    nonces = [:]
                    // Its news come a moment later, as one: that it is gone, and not that it asks.
                    talks[id]?.summary.archived = true
                    askAgain(id, .person, by: device)
                    talk = talks[id] ?? talk
                }
                if let title = body["title"] { talk.summary.title = title.string }
                if case .bool(let pinned)? = body["pinned"] { talk.summary.pinned = pinned }
                if case .bool(let archived)? = body["archived"] { talk.summary.archived = archived }
                talks[id] = talk
                announce(id)
                return (200, summary(id))
            case ("GET", "events", 3):
                let before = Int64(query["before"] ?? "") ?? .max
                let limit = Int(query["limit"] ?? "") ?? 300
                let known = talk.log.filter { $0.seq < before }
                var from = max(0, known.count - limit)
                while from > 0, known[from].kind != .prompt { from -= 1 }
                if let longestPage { from = max(from, known.count - longestPage) }
                return (200, ["events": value(Array(known[from...])), "isFirst": .bool(from == 0), "startsInTurn": .bool(from > 0 && known[from].kind != .prompt)])
            case ("GET", "queue", 3):
                guard queueCapabilities.contains("prompt-v1") else { return nothing }
                let includeSignatures = queueCapabilities.contains("queue-signatures-v1") && query == ["signatures": "true"]
                guard query.isEmpty || includeSignatures else { return (400, Self.refusal("invalid_request", "Unsupported queue query.")) }
                return (200, queue(of: id, includeSignatures: includeSignatures))
            case ("POST", "prompt", 3):
                guard let prompt = photos.read(body), let word = word(query) else { return Self.invalid }
                // That word is never taken from an address that nobody signed.
                if talk.summary.needsSignature || word != .ask {
                    if asking.approval == nil {
                        return (
                            401,
                            Self.refusal(
                                "signature_required",
                                "This message must be signed: not everything asks a person in this session, or its folder is not a repository. If nothing asks there and this app cannot sign it, have the session ask again. On the computer: monad permissions ask <session>")
                        )
                    }
                    return signed { submit(prompt, in: id, isSigned: true, for: word, by: device) }
                }
                return submit(prompt, in: id, isSigned: false, by: device)
            case ("POST", "asking", 3):
                guard hasModes else { return nothing }
                guard let word = word(query, atStart: false) else { return Self.invalid }
                return signed {
                    guard body == [:] else { return Self.invalid }
                    if talk.summary.state == .closed { return (409, Self.refusal("session_closed", "This session is closed.")) }
                    if let reason = permissions.reason(against: word, for: device, about: about(talk.summary)) {
                        return FakePermissions.refused(reason, word, with: talk.summary.backend)
                    }
                    if talk.summary.permissions != word {
                        if turns[id] != nil { return (409, Self.refusal("turn_running", "The agent is still answering. Wait until it is done, or stop it first.")) }
                        stopAsking(id, word, by: device)
                    }
                    return (200, summary(id))
                }
            case ("POST", "ask-again", 3):
                guard hasModes else { return nothing }
                guard body == [:] else { return Self.invalid }
                // First every open number, of every phone and also where it asks already: a choice that got stuck on its way must not undo this.
                nonces = [:]
                askAgain(id, .person, by: device)
                return (200, summary(id))
            case ("POST", "back", 3):
                guard nextAIs.list != nil else { return nothing }
                return body == [:] ? goBack(in: id, by: device) : Self.invalid
            case ("DELETE", "queue", 4):
                guard talk.summary.writable else { return (403, Self.refusal("not_writable", "A phone can read this session but not write to it.")) }
                return withdraw(path[3], from: id, releasesHold: !talk.summary.needsSignature)
            case ("POST", "cancel", 3):
                // In a closed one a turn can still run.
                guard talk.summary.writable || talk.summary.state == .closed else {
                    return (403, Self.refusal("not_writable", "A phone can read this session but not write to it."))
                }
                guard let fields = body.object else { return Self.invalid }
                if let turn = fields["promptSeq"] {
                    guard fields.count == 1, let turn = turn.integer, turn > 0 else { return Self.invalid }
                    // Another turn than the one that runs, or none at all: nothing is stopped, and that is no error.
                    if turns[id] != nil, turn == talk.log.last(where: { $0.kind == .prompt })?.seq { cancel(id, by: device) }
                } else {
                    guard fields.isEmpty else { return Self.invalid }
                    cancel(id, by: device)
                }
                return (200, summary(id))
            case ("POST", "close", 3):
                close(id, by: device)
                return (200, [:])
            case ("GET", "options", 3): return harnesses.capabilities.contains("options-v1") ? (200, options(of: id, for: device)) : nothing
            case ("PUT", "options", 3):
                guard harnesses.capabilities.contains("options-v1") else { return nothing }
                do { return try change(id, to: FakeHarnesses.change(in: body, knowsProviders: harnesses.capabilities.contains("providers-v1")), by: device, at: asking.number) }
                catch { return (error.status, error.body) }
            case ("POST", "provider", 3):
                guard harnesses.capabilities.contains("providers-v1") else { return nothing }
                return signed {
                    guard let fields = body.object, fields.count == 3, let backend = fields["backend"]?.string, (1...300).contains(backend.utf16.count),
                        Self.isRead(.object(fields.filter { $0.key != "backend" }))
                    else { return Self.invalid }
                    return change(id, to: .backend(backend), with: body, by: device, at: asking.number)
                }
            case ("POST", "permissions", 4):
                guard settled[path[3]] != nil || questions.contains(where: { $0.key == path[3] && $0.sessionId == id }) else { return Self.gone }
                if let last = replies[asking.approval?.nonce ?? ""], last.asking.target == asking.target, last.asking.data == asking.data,
                    isSigned(asking, with: key)
                { return last.said }
                let said = signed(answering: path[3]) {
                    guard let question = questions.first(where: { $0.key == path[3] && $0.sessionId == id }) else {
                        guard let last = settled[path[3]] else { return Self.gone }
                        return (200, ["accepted": false, "by": last.device == device ? "this" : last.by.map(JSONValue.string) ?? .null])
                    }
                    guard talk.summary.writable else {
                        return talk.summary.state == .closed ? (409, Self.refusal("session_closed", "This session is closed."))
                            : (403, Self.refusal("not_writable", "A phone can read this session but not write to it."))
                    }
                    guard body["cardSha256"]?.string == SHA256.hex(Data(question.card.utf8)), let card = try? question.readCard(),
                        let choice = card.choices.first(where: { $0.id == body["choiceId"]?.string })
                    else { return (409, Self.refusal("card_changed", "The question is another one by now.")) }
                    settle(question.key, yes: choice.kind == .allowOnce, choice: choice.id, by: devices[device]?.name ?? "", device: device)
                    // A message of its own, which nobody signed for a session that does not ask.
                    if let words = body["note"]?.string {
                        _ = submit(NewPrompt(id: "note-\(UUID().uuidString.lowercased())", text: words), in: id, isSigned: true, withDenial: true, by: device)
                    }
                    return (200, ["accepted": true, "by": "this"])
                }
                // A number that was refused is used up too, and has no answer of its own.
                if let nonce = asking.approval?.nonce, said.0 != 401 { replies[nonce] = (asking, said) }
                return said
            case ("GET", "changes", _) where !usageCapabilities.contains("changes-v1"): return nothing
            case ("GET", "changes", 3): return (200, ["version": "1", "files": .array(changes(of: id).map { ["path": .string($0.path), "status": $0.old == nil ? "added" : "modified", "added": .integer(Int64(LineDiff($0, onCard: false).added)), "removed": .integer(Int64(LineDiff($0, onCard: false).removed))] })])
            case ("GET", "changes", 4):
                let all = changes(of: id)
                guard let index = Int(path[3]), all.indices.contains(index) else { return nothing }
                return (200, ["old": all[index].old.map(JSONValue.string) ?? .null, "new": .string(all[index].new), "cut": false])
            default: return nothing
            }
        default: return nothing
        }
    }

    /// Nil when these are no days, are in the wrong order or are more than 31.
    private func used(from: String?, to: String?) -> JSONValue? {
        let day = Date.ISO8601FormatStyle().year().month().day()
        // The form is looked at by writing the day anew: the style also takes a day that has words behind it.
        guard let from, let to, let first = try? day.parse(from), let last = try? day.parse(to), day.format(first) == from, day.format(last) == to,
            (0..<31 * 86400).contains(last.timeIntervalSince(first)), var said = usage.object
        else { return nil }
        said["entries"] = .array((usage["entries"]?.array ?? []).filter { (from...to).contains($0["day"]?.string ?? "") })
        return .object(said)
    }

    /// The phone takes the code, or asks once more. Whoever comes with anything else was refused by the door.
    private func pair(_ asking: Asking) -> (Int, JSONValue) {
        guard var open = pairing else { return Self.invalid }
        if open.phone == nil {
            func text(_ name: String) -> String { asking.body[name]?.string ?? "" }
            open.phone = FakeDoor.Taken(approvalKey: text("approvalKey"), requestKey: text("requestKey"), commit: text("commit"))
            (open.name, open.login) = (DeviceName.clean(text("name")), asking.way == .tailnet ? login : nil)
            pairing = open
        }
        return (200, ["status": "requested", "random": .string(open.random)])
    }

    /// How the pairing stands, and with the approval key's yes the device. In the order of the contract.
    private func token(_ asking: Asking) -> (Int, JSONValue) {
        func paired(_ device: String) -> (Int, JSONValue) { (200, ["status": "paired", "deviceId": .string(device)]) }
        guard let fields = asking.body.object, fields.count == 2, fields["pairingId"]?.string == asking.sender, let reveal = fields["reveal"]?.string,
            ProofForm.isBytes(reveal, 32)
        else { return Self.invalid }
        if let made = devices.first(where: { $0.value.pairingId == asking.sender && !$0.value.isRevoked }) { return paired(made.key) }
        guard let open = pairing, let phone = open.phone, PairingParts.commit(to: reveal) == phone.commit else { return Self.invalid }
        pairing?.reveal = reveal
        guard asking.approval != nil else {
            return (200, open.isTyped ? ["status": "confirmed", "nonce": .string(nonce(for: open.id))] : ["status": "waiting"])
        }
        // There is no number before the six digits were typed.
        if let refusal = refusal(of: asking, with: phone.approvalKey, for: open.id) { return refusal }
        let device = UUID().uuidString.lowercased()
        devices[device] = Device(
            name: open.name, key: Base64URL.decode(phone.approvalKey) ?? Data(), requestKey: phone.requestKey, pairingId: open.id, login: open.login,
            address: open.address)
        pairing?.phone?.isPaired = true
        return paired(device)
    }

    private func search(_ words: String) -> [JSONValue] {
        order.reversed().compactMap { id in
            guard let talk = talks[id] else { return nil }
            for event in talk.log {
                let text = event.kind == .prompt ? event.payload["prompt"]?.array?.last?["text"]?.string : event.payload["update"]?["content"]?["text"]?.string
                guard let text, let range = text.range(of: words, options: [.caseInsensitive, .diacriticInsensitive]) else { continue }
                return [
                    "sessionId": .string(id), "title": talk.summary.title.map(JSONValue.string) ?? .null, "kind": event.kind == .prompt ? "prompt" : "agent",
                    "firstSeq": .integer(event.seq), "lastSeq": .integer(event.seq), "ts": .string(event.ts),
                    "snippet": .string(text.replacingCharacters(in: range, with: "\u{AB}\(text[range])\u{BB}")),
                ]
            }
            return nil
        }
    }

    private func changes(of session: String) -> [FileChange] {
        var builder = TranscriptBuilder()
        log(of: session).forEach { builder.apply($0) }
        return builder.takeChanges().compactMap(\.call).filter { $0.status == .completed }.flatMap(\.changes)
    }

    // MARK: What a session runs on

    private func choice(of session: String) -> FakeHarnesses.Choice? {
        talks[session].map { FakeHarnesses.Choice(backend: $0.summary.backend, model: $0.summary.model, effort: $0.summary.effort) }
    }

    private func place(of session: String) -> FakeHarnesses.Place {
        talks[session]?.summary.project == nil ? .chat : copies.contains(session) ? .copy : .folder
    }

    private func options(of session: String, for device: String) -> JSONValue {
        let now = talks[session]?.summary
        let models = choice(of: session).map { harnesses.models(of: session, on: $0) } ?? [], own = harnesses.own(of: session)
        var fields = value(SessionOptions(models: models, model: now?.model, effort: now?.effort)).object ?? [:]
        if hasDetails { fields["backend"] = now.map { .string($0.backend) } }
        // What is known of the model itself counts first.
        fields["seesPictures"] = models.first { $0.id == now?.model }?.seesPictures.map(JSONValue.bool)
            ?? (harnesses.backends + own).first { $0["id"]?.string == now?.backend }?["seesPictures"]
        if !own.isEmpty { fields["own"] = .array(own) }
        // Nothing is chosen in a closed one.
        if hasModes, let now, now.state != .closed { fields["permissions"] = permissions.offers(to: device, about: about(now)) }
        return photos.said(.object(fields))
    }

    /// What a phone asks for. One that is closed is called closed, although nobody can write to it either. `number`: the place of the request. While
    /// it waited for a look, a later one can have been taken, and then this one changes nothing and the answer says what holds.
    private func change(_ session: String, to change: ChangeOptions, with agreement: JSONValue? = nil, by device: String, at number: Int) -> (Int, JSONValue) {
        guard let summary = talks[session]?.summary, let now = choice(of: session) else { return Self.nothing }
        if summary.state == .closed { return (409, Self.refusal("session_closed", "This session is closed.")) }
        guard summary.writable else { return (403, Self.refusal("not_writable", "A phone can read this session but not write to it.")) }
        if chosen[session] ?? 0 > number { return (200, options(of: session, for: device)) }
        var who: [String: JSONValue] = ["by": .string(devices[device]?.name ?? ""), "deviceId": .string(device)]
        do {
            if let backend = change.backend {
                if let move = try harnesses.move(session, on: now, to: backend, with: agreement, by: device, at: self.now) {
                    who["agreed"] = move.agreed.map(JSONValue.string)
                    choose(move.next, in: session, by: who)
                } else {
                    // The settings can have been put right since, so the same one named again sends what waits for a choice.
                    sendRefused(session)
                }
            } else if let next = try harnesses.change(session, on: now, to: change, by: device, at: self.now) {
                choose(next, in: session, by: who)
            }
        } catch { return (error.status, error.body) }
        chosen[session] = number
        return (200, options(of: session, for: device))
    }

    /// From the next message on. The log has it first, and then the news.
    private func choose(_ choice: FakeHarnesses.Choice, in session: String, by who: [String: JSONValue]) {
        guard talks[session] != nil else { return }
        var next = choice
        next.follow()
        (talks[session]!.summary.backend, talks[session]!.summary.model, talks[session]!.summary.effort) = (next.backend, next.model, next.effort)
        // A model of monad's own goes by its name, and one of the first AI is that one again.
        talks[session]!.summary.standsIn = nextAIs.standsIn(in: session, on: next)
        harnesses.run(session, on: next.backend)
        var payload = who
        payload["backend"] = .string(next.backend)
        payload["model"] = next.model.map(JSONValue.string)
        payload["effort"] = next.effort.map(JSONValue.string)
        append(.optionsChanged, .object(payload), to: session)
        sendRefused(session)
        announce(session)
    }

    /// Where a message has to be signed, a choice is no signature.
    private func sendRefused(_ session: String) {
        if waitsFor[session] == .choice, talks[session]?.summary.needsSignature == false { goOn(session) }
    }

    /// What the held queue waited for has come.
    private func goOn(_ session: String) {
        waitsFor[session] = nil
        if heldQueues.remove(session) != nil { queueChanged(session) }
        startNext(in: session)
    }

    /// A held queue that waited for more than a message can wait for something else now.
    private func waitsAnew(_ session: String) { if waitsFor[session] != nil, heldQueues.contains(session) { queueChanged(session) } }

    // MARK: Sessions

    private func make(title: String?, project: String?, backend: String, model: String?, effort: String?, mode: SessionSummary.Mode) -> String {
        let id = UUID().uuidString.lowercased()
        let time = tick()
        talks[id] = Talk(
            summary: SessionSummary(
                id: id, title: title, project: project.map { .init(id: $0, name: $0) }, backend: backend, model: model ?? FakeHarnesses.model(in: backend),
                effort: effort, mode: mode, state: .idle, openQuestions: 0, createdAt: time, lastActiveAt: time, pinned: false, archived: false, writable: true, lastSeq: 0))
        order.append(id)
        harnesses.run(id, on: backend)
        harnesses.give(id, to: backend)
        append(.sessionCreated, .null, to: id)
        return id
    }

    /// As a phone gets it, with the place that its folder has in an area now. Nobody is told when that is another one.
    private func seen(_ summary: SessionSummary) -> SessionSummary {
        var summary = summary
        guard hasDetails else {
            summary.picked = nil
            return summary
        }
        if summary.state != .closed, let project = summary.project, let folders {
            let ref = summary.picked == true ? folders.picks.first { $0.id == project.id }?.folder : projects.first { [$0.id, $0.name].contains(project.id) }?.folder
            summary.folder = ref.flatMap { folders.folder(at: $0) == nil ? nil : $0 }
        }
        return summary
    }

    /// The same with who had it stop asking. Between two answers it says when that ends.
    private func news(_ summary: SessionSummary) -> JSONValue {
        guard let word = summary.permissions, let (device, until) = permissions.chosen[summary.id], var fields = value(seen(summary)).object else {
            return value(seen(summary))
        }
        fields["mode"] = .string(word.rawValue)
        fields["permissionsBy"] = ["deviceId": .string(device), "name": .string(devices[device]?.name ?? "")]
        if turns[summary.id] == nil { fields["permissionsUntil"] = .string(until) }
        return .object(fields)
    }

    private func summary(_ session: String) -> JSONValue { talks[session].map { news($0.summary) } ?? .null }

    private func tick() -> String {
        clock += 1
        return Date(timeIntervalSince1970: 1_797_500_000 + Double(clock)).formatted(.iso8601)
    }

    private var inAnHour: String { Date(timeIntervalSince1970: 1_797_500_000 + Double(clock) + 3600).formatted(.iso8601) }

    private func append(_ kind: LogEvent.Kind, _ payload: JSONValue, to session: String) {
        guard talks[session] != nil else { return }
        seq += 1
        let event = LogEvent(seq: seq, ts: tick(), kind: kind, payload: payload)
        talks[session]!.log.append(event)
        talks[session]!.summary.lastSeq = seq
        talks[session]!.summary.lastActiveAt = event.ts
        if case .agentText(let text, _) = SessionUpdate(payload: payload), kind == .update { talks[session]!.summary.lastLine = text }
        for (key, listener) in listeners where listener.session == session { emit(frame(event), to: key) }
    }

    private func announce(_ session: String) {
        guard let summary = talks[session]?.summary else { return }
        if summary.archived {
            guard gone.insert(session).inserted else { return }
            tell(frame("session-gone", ["id": .string(session)]))
        } else {
            gone.remove(session)
            tell(frame("session", news(summary)))
        }
    }

    /// What the stream of the machine says of a queue. The texts are only in the queue itself.
    private func queueNews(_ session: String) -> Frame {
        frame("queue", queue(of: session, (queued[session] ?? []).map { ["id": .string($0.prompt.id), "queuedAt": .string($0.queuedAt)] }))
    }

    private func queue(of session: String, _ prompts: [JSONValue]) -> JSONValue {
        var fields: [String: JSONValue] = ["sessionId": .string(session), "held": .bool(heldQueues.contains(session)), "prompts": .array(prompts)]
        if hasDetails, heldQueues.contains(session) { fields["heldFor"] = .string(heldFor(session).rawValue) }
        return .object(fields)
    }

    /// As it is now: no choice sends anything where only a signed message does.
    private func heldFor(_ session: String) -> HeldFor {
        guard let waits = waitsFor[session], waits != .choice || talks[session]?.summary.needsSignature == false else { return .message }
        return waits
    }

    private func queue(of session: String, includeSignatures: Bool = false) -> JSONValue {
        queue(of: session, (queued[session] ?? []).map { waiting -> JSONValue in
            var fields: [String: JSONValue] = [
                "id": .string(waiting.prompt.id), "text": .string(waiting.prompt.text), "queuedAt": .string(waiting.queuedAt),
                "deviceId": waiting.device.map(JSONValue.string) ?? .null,
            ]
            fields["attachments"] = photos.row(waiting.prompt)
            if hasDetails, waiting.prompt.id.hasPrefix("note-") { fields["withDenial"] = true }
            if includeSignatures {
                fields["signatureRecorded"] = .bool(waiting.isSigned)
                if hasModes { fields["permissions"] = .string(waiting.word.rawValue) }
            }
            return .object(fields)
        })
    }

    private func queueChanged(_ session: String) { tell(queueNews(session)) }

    /// The first start with this id arrived, and a phone that lost its answer finds the session by this.
    private func reused(for session: String) -> (Int, JSONValue) {
        guard hasDetails, let error = Self.reused.1["error"]?.object else { return Self.reused }
        return (409, ["error": .object(error.merging(["sessionId": .string(session)]) { $1 })])
    }

    /// Whether `shown` of a start has nothing but what it may have.
    static func isShown(_ shown: JSONValue, hasFolder: Bool) -> Bool {
        func has(_ part: JSONValue, only names: Set<String>) -> Bool { part.object.map { names.isSuperset(of: $0.keys) } == true }
        guard has(shown, only: ["provider", "folder"]) else { return false }
        if let provider = shown["provider"], !isRead(provider) { return false }
        guard let folder = shown["folder"] else { return true }
        return hasFolder && has(folder, only: ["registered", "repository"])
            && folder.object?.values.allSatisfy { if case .bool = $0 { true } else { false } } == true
    }

    /// The sentence and the mark that a person read, and nothing else.
    private static func isRead(_ provider: JSONValue) -> Bool {
        guard let fields = provider.object, fields.count == 2, let ask = fields["ask"]?.string, let mark = fields["mark"]?.string else { return false }
        return (1...2000).contains(ask.utf16.count) && (1...64).contains(mark.utf16.count)
    }

    /// `withDenial`: a person signed the no that it came with, which is good for no other word than ask.
    private func submit(
        _ prompt: NewPrompt, in session: String, isSigned: Bool, for word: SessionSummary.Permissions = .ask, withDenial: Bool = false, by device: String
    ) -> (Int, JSONValue) {
        if let receipt = promptReceipts[session]?[prompt.id] {
            guard receipt.prompt.says(prompt.text, with: prompt.photos.map(\.sha256)) else { return Self.reused }
            return (200, value(PromptReceipt(id: prompt.id, state: receipt.state)))
        }
        // One that it knows already is said again also where nothing new is taken.
        if let summary = talks[session]?.summary, !summary.writable {
            return summary.state == .closed ? (409, Self.refusal("session_closed", "This session is closed."))
                : (403, Self.refusal("not_writable", "A phone can read this session but not write to it."))
        }
        let now = talks[session]?.summary.permissions ?? .ask
        if now != .ask, !withDenial {
            guard word == now else {
                return (
                    409,
                    Self.refusal(
                        "permissions_changed",
                        "Who says yes in this session has changed. Look at it again, then send the message once more. If the same comes back, have the session ask again. On the computer: monad permissions ask <session>")
                )
            }
            if let refusal = permissions.refusal(of: word, on: device) { return refusal }
        }
        if let refusal = photos.refusal(of: prompt) { return refusal }
        let mayGo = now == .ask || word == now
        if turns[session] != nil || queued[session]?.isEmpty == false || !mayGo {
            guard (queued[session]?.count ?? 0) < 20 else {
                return (409, Self.refusal("queue_full", "Too many messages wait for this session already."))
            }
            queued[session, default: []].append(Waiting(prompt: prompt, isSigned: isSigned, word: word, device: device, queuedAt: tick()))
            promptReceipts[session, default: [:]][prompt.id] = (prompt, .queued)
            if mayGo { release(session) }
            queueChanged(session)
            startNext(in: session)
            return (200, value(PromptReceipt(id: prompt.id, state: .queued)))
        }
        start(prompt, in: session, isSigned: isSigned, for: word, by: device)
        return (200, value(PromptReceipt(id: prompt.id, state: .started)))
    }

    private func withdraw(_ id: String, from session: String, releasesHold: Bool) -> (Int, JSONValue) {
        guard let index = queued[session]?.firstIndex(where: { $0.prompt.id == id }),
            let waiting = queued[session]?.remove(at: index)
        else { return (409, Self.refusal("not_queued", "This message does not wait any more.")) }
        promptReceipts[session, default: [:]][id] = (waiting.prompt, .withdrawn)
        if releasesHold || queued[session]?.isEmpty == true { release(session) }
        queueChanged(session)
        if releasesHold { startNext(in: session) }
        return (200, queue(of: session))
    }

    /// A person decided about the queue.
    private func release(_ session: String) {
        heldQueues.remove(session)
        if waitsFor[session] == .asking { waitsFor[session] = nil }
    }

    /// Why a phone's message may not go out now. monadd judges it as it leaves the queue and once more as the agent gets it.
    private enum KeptBack: String {
        case notWritable =
            "When the message was about to be sent, a phone could not write to this session any more: its folder changed or was taken off the list, its mode was changed at the computer, or monad could not check it. So the message was not sent."
        case notSigned =
            "Somebody at the computer switched this session to fix mode before the message was sent. There a message needs a signature, and this one has none. So it was not sent."
    }

    private func keepsBack(_ message: Waiting, in session: String) -> KeptBack? {
        guard let summary = talks[session]?.summary, summary.writable else { return .notWritable }
        return summary.needsSignature && !message.isSigned ? .notSigned : nil
    }

    private func startNext(in session: String) {
        guard turns[session] == nil, !heldQueues.contains(session), let next = queued[session]?.first else { return }
        // It may have waited since the session asked for each step, or since phones could write there.
        if let now = talks[session]?.summary.permissions, now != .ask, talks[session]?.summary.writable == true,
            next.word != now || permissions.refusal(of: now, on: next.device) != nil
        { return hold(queueOf: session, for: .asking) }
        guard keepsBack(next, in: session) == nil else {
            heldQueues.insert(session)
            queueChanged(session)
            return
        }
        start(next.prompt, in: session, isSigned: next.isSigned, for: next.word, by: next.device, hasWaited: true)
    }

    /// `isSigned` is nil for a message of somebody at the computer. `hasWaited`: it is the first one in the queue, and leaves it.
    private func start(
        _ prompt: NewPrompt, in session: String, isSigned: Bool?, for word: SessionSummary.Permissions = .ask, by device: String? = nil, hasWaited: Bool = false
    ) {
        waitsFor[session] = nil
        promptReceipts[session, default: [:]][prompt.id] = (prompt, .started)
        if prompt.text.isEmpty {
            // Photos alone make no title. Until the agent says something the list has their names.
            talks[session]?.summary.lastLine = prompt.photos.map(\.name).joined(separator: ", ")
        } else if talks[session]?.summary.title == nil { talks[session]?.summary.title = String(prompt.text.prefix(60)) }
        append(.prompt, ["prompt": photos.blocks(prompt), "_meta": ["monad.sh/promptId": .string(prompt.id)]], to: session)
        let number = seq
        unsent[session] = (number, isSigned.map { Waiting(prompt: prompt, isSigned: $0, word: word, device: device, queuedAt: tick()) })
        if hasWaited {
            _ = queued[session]?.removeFirst()
            queueChanged(session)
        }
        talks[session]?.summary.state = .running
        announce(session)
        // A change from now on is for the next message. Only another provider is for this one too, as long as none has it.
        var runsOn = choice(of: session)
        turns[session] = Task {
            if heldVendor != nil { await withCheckedContinuation { heldVendor?.append($0) } }
            // Closed, or monadd ended meanwhile.
            guard unsent[session]?.seq == number else { return }
            if !ends.isEmpty, !Task.isCancelled { return end(session, ends.removeFirst()) }
            while let now = runsOn {
                if let complaint = harnesses.complaint(about: now, in: session, at: place(of: session)) { return refuse(in: session, on: now, complaint) }
                guard let next = choice(of: session), !FakeHarnesses.isProvider(next.backend, sameAs: now.backend) else { break }
                runsOn = next
            }
            if !Task.isCancelled, let message = unsent[session]?.message {
                if isRevoked(message.device) { return end(session, wasCancelled: false, isTakenBack: true) }
                if let kept = keepsBack(message, in: session) { return keep(in: session, "\(kept.rawValue) \(whatSends(message, in: session))") }
            }
            if !Task.isCancelled, runsOn?.backend.hasPrefix("native:") == true, let why = photos.hasNoRoom(for: prompt) { return end(session, .tooLong(why)) }
            if !Task.isCancelled {
                unsent[session] = nil
                if let runsOn { harnesses.give(session, to: runsOn.backend) }
            }
            // One at its limit begins with the message, and the next one of the list has all of it again. That one can be at its limit too.
            while !Task.isCancelled, let now = runsOn, let limit = nextAIs.limits[now.backend] {
                let steps = script(prompt.text).prefix(limit.after)
                for (index, step) in steps.enumerated() where !Task.isCancelled {
                    if await !play(step, in: session, isPast: false, isCutOff: index == steps.count - 1) { return end(session, wasCancelled: true) }
                }
                if Task.isCancelled { break }
                guard let next = passOn(session, from: now, at: limit, with: prompt.text, number: number) else { return }
                runsOn = next
                harnesses.give(session, to: next.backend)
                if heldNextAI != nil { await withCheckedContinuation { heldNextAI?.append($0) } }
            }
            for step in script(prompt.text) {
                if Task.isCancelled { break }
                if await !play(step, in: session, isPast: false) {
                    end(session, wasCancelled: true)
                    return
                }
            }
            end(session, wasCancelled: Task.isCancelled)
        }
    }

    /// The vendor does not run on what the session has, or the settings give nobody the message, so nobody got it. It is the first one in the
    /// queue again, unless somebody cancelled it, sits at the computer, or took the phone off the list. A loop asks its own server, and there the
    /// turn fails like any other.
    private func refuse(in session: String, on runsOn: FakeHarnesses.Choice, _ complaint: FakeHarnesses.Complaint) {
        guard let (seq, message) = unsent[session], let summary = talks[session]?.summary else { return turns[session] = nil }
        guard let message, !Task.isCancelled, !complaint.hasMessage else {
            if complaint.hasMessage { unsent[session] = nil }
            return fail(session, complaint.message)
        }
        var fields: [String: JSONValue] = ["notSent": .integer(seq)]
        if let option = complaint.option { (fields["refused"], fields["promptId"]) = (.string(option.rawValue), .string(message.prompt.id)) }
        (turns[session], unsent[session]) = (nil, nil)
        var goesOn = true
        if isRevoked(message.device) {
            // The end of that pairing has passed the queue already.
            append(.error, .object(fields.merging(["message": .string(complaint.message)]) { $1 }.merging(becomes(.dropped)) { $1 }), to: session)
        } else {
            let choiceSends = complaint.option != nil && !summary.needsSignature
            // Somebody chose another one meanwhile.
            goesOn = choiceSends && choice(of: session) != runsOn
            if goesOn {
                putBack(message, complaint.message, fields, in: session, goesOn: true)
            } else {
                if complaint.option != nil { fields["waits"] = choiceSends && summary.writable ? "choice" : "message" }
                let middle = complaint.option == nil ? "The message was not sent. " : ""
                putBack(message, "\(complaint.message). \(middle)\(whatSends(message, in: session, complaint.option))", fields, in: session, for: complaint.option.map { _ in .choice })
            }
        }
        talks[session]?.summary.state = goesOn ? .idle : .error
        startNext(in: session)
        if turns[session] == nil { announce(session) }
    }

    private func isRevoked(_ device: String?) -> Bool { device.flatMap { devices[$0] }?.isRevoked == true }

    /// An older computer does not say it.
    private func becomes(_ becomes: LogEvent.Becomes) -> [String: JSONValue] { hasDetails ? ["becomes": .string(becomes.rawValue)] : [:] }

    /// The message goes back, and waits for a person.
    private func keep(in session: String, _ why: String) {
        turns[session] = nil
        guard let (seq, message) = unsent.removeValue(forKey: session), let message else { return }
        putBack(message, why, ["notSent": .integer(seq)], in: session)
        talks[session]?.summary.state = .error
        announce(session)
    }

    /// In front of all others, and the log says why. `goesOn`: monadd sends it by itself, where it may go out still.
    private func putBack(
        _ message: Waiting, _ why: String, _ fields: [String: JSONValue], in session: String, goesOn: Bool = false, for reason: HeldFor? = nil
    ) {
        queued[session, default: []].insert(message, at: 0)
        promptReceipts[session, default: [:]][message.prompt.id] = (message.prompt, .queued)
        let isSent = goesOn && keepsBack(message, in: session) == nil && !heldQueues.contains(session)
        if !goesOn { heldQueues.insert(session) }
        waitsFor[session] = reason
        append(.error, .object(fields.merging(["message": .string(why)]) { $1 }.merging(becomes(isSent ? .goesOn : .waits)) { $1 }), to: session)
        queueChanged(session)
    }

    /// What a person does to send a message that waits again, in monadd's words.
    private func whatSends(_ message: Waiting, in session: String, _ refused: OptionRefused.Option? = nil) -> String {
        let keepsModel = talks[session].map { FakeHarnesses.isLocal($0.summary.backend) } == true
        let other = refused == .effort ? "another effort or a model" : keepsModel ? "its model again" : "another model"
        let waits = refused == nil ? "It waits" : "The message waits: choose \(other)"
        guard let summary = talks[session]?.summary, summary.writable else {
            let unsigned = message.isSigned ? "" : " In fix mode take it back instead and send it again: it has no signature."
            return "\(waits)\(refused == nil ? ": once" : ". Once") a phone may write here again, send a message, and both are sent.\(unsigned)"
        }
        if summary.needsSignature, !message.isSigned { return "\(waits)\(refused == nil ? ":" : ", then") take it back and send it again." }
        if refused == nil { return "\(waits): send a message, and both are sent." }
        return summary.needsSignature ? "\(waits) and send a message, and both are sent." : "\(waits), and it is sent."
    }

    private func end(_ session: String, _ how: Unreached) {
        guard let (seq, message) = unsent[session] else { return }
        switch how {
        case .failed(let words): fail(session, words)
        case .tooLong(let words):
            append(.error, ["message": .string(words)], to: session)
            holdRest(of: session)
            end(session, wasCancelled: false, stopReason: "max_tokens")
        case .switched:
            // monadd says first why the agent stopped, and then what becomes of the message.
            let mode = talks[session]?.summary.mode.rawValue ?? ""
            append(.error, ["message": .string("switching to fix failed, so the session's vendor process was stopped and it stays in \(mode) mode: no answer")], to: session)
            guard let message else { return fail(session, "The message was not sent while the mode of this session was being switched.") }
            (turns[session], unsent[session]) = (nil, nil)
            let isSent = keepsBack(message, in: session) == nil && !heldQueues.contains(session)
            let next = isSent ? "It is sent now." : whatSends(message, in: session)
            putBack(message, "The message was not sent while the mode of this session was being switched. \(next)", ["notSent": .integer(seq)], in: session, goesOn: true)
            talks[session]?.summary.state = .idle
            startNext(in: session)
            if turns[session] == nil { announce(session) }
        }
    }

    /// The turn failed, and what waits behind it waits for a person. `limit`: what the log has beside the words where an AI was at its limit.
    private func fail(_ session: String, _ words: String, limit: JSONValue? = nil) {
        turns[session] = nil
        var fields: [String: JSONValue] = ["message": .string(words)]
        fields["limit"] = limit
        if let (seq, _) = unsent.removeValue(forKey: session) { fields = fields.merging(["notSent": .integer(seq)]) { $1 }.merging(becomes(.dropped)) { $1 } }
        append(.error, .object(fields), to: session)
        holdRest(of: session)
        permissions.chosen[session]?.until = inAnHour
        talks[session]?.summary.state = .error
        announce(session)
    }

    /// The one that has the message of this number says that it is at its limit. Who goes on with it, or nil where nobody does and the turn is over.
    private func passOn(_ session: String, from now: FakeHarnesses.Choice, at limit: Limit, with text: String, number: Int64) -> FakeHarnesses.Choice? {
        guard let summary = talks[session]?.summary else { return nil }
        update(["sessionUpdate": "agent_message_chunk", "messageId": .string("limit-\(seq)"), "content": ["type": "text", "text": .string(limit.says)]], session)
        // Who goes on gets the whole chat. A person agreed to that for a session to talk with, in a folder that is registered.
        let isForIt = summary.mode == .interactive && summary.picked != true && summary.writable
        switch nextAIs.passOn(session, from: now, at: limit, with: text, number: number, isForIt: isForIt) {
        case .ends(let words, let field):
            fail(session, words, limit: field)
            return nil
        case .goesOn(let next, let line):
            takeBack(questionsOf: session)
            for call in FakeNext.openCalls(in: log(of: session), since: number) {
                update(["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "status": "failed", "_meta": ["monad.sh/cutOff": true]], session)
            }
            hand(session, to: next, line)
            return next
        }
    }

    /// The AI that the session began with has it again from the next message on, whether its limit is over or not. Where nobody stands in for it nothing
    /// changes.
    private func goBack(in session: String, by device: String) -> (Int, JSONValue) {
        guard let before = talks[session]?.summary, let now = choice(of: session) else { return Self.nothing }
        if before.state == .closed { return (409, Self.refusal("session_closed", "This session is closed.")) }
        guard before.writable else { return (403, Self.refusal("not_writable", "A phone can read this session but not write to it.")) }
        if before.standsIn != nil, turns[session] != nil {
            return (409, Self.refusal("turn_running", "The agent is still answering. Wait until it is done, or stop it first."))
        }
        guard let (first, line) = nextAIs.goBack(in: session, from: now) else { return (200, summary(session)) }
        takeBack(questionsOf: session)
        // What waits until the session asks would else go out to the one before.
        let waits = waitsFor.removeValue(forKey: session)
        hand(session, to: first, line, by: device)
        if waits == .asking { goOn(session) } else if waits != nil, heldQueues.contains(session) { queueChanged(session) }
        return (200, summary(session))
    }

    /// What the one before asked ends with its program. One can be open between two answers too.
    private func takeBack(questionsOf session: String) {
        for question in questions where question.sessionId == session { settle(question.key, yes: nil, by: nil) }
    }

    /// Another AI has the session from here on, and `line` is what the log says of it. What was signed for the one before is void, and what nothing asked
    /// about was chosen for that one.
    private func hand(_ session: String, to next: FakeHarnesses.Choice, _ line: JSONValue, by device: String? = nil) {
        nonces = [:]
        askAgain(session, .handover, by: device)
        append(.error, line, to: session)
        talks[session]?.summary.backend = next.backend
        talks[session]?.summary.model = next.model
        talks[session]?.summary.effort = next.effort
        talks[session]?.summary.standsIn = nextAIs.standsIn(in: session, on: next)
        // What the one before told of its models is not what this one has.
        harnesses.set(models: nil, of: session)
        harnesses.run(session, on: next.backend)
        announce(session)
    }

    /// Those of a no are the next message by themselves.
    private func wordsFollow(in session: String) -> Bool { queued[session]?.contains { $0.prompt.id.hasPrefix("note-") } == true }

    private func holdRest(of session: String) { if queued[session]?.isEmpty == false, heldQueues.insert(session).inserted { queueChanged(session) } }

    /// `isTakenBack`: its phone was taken off the list before the agent had the message, and that is no end that a person waits for.
    private func end(_ session: String, wasCancelled: Bool, isTakenBack: Bool = false, stopReason: String = "end_turn") {
        turns[session] = nil
        var fields: [String: JSONValue] = ["stopReason": wasCancelled || isTakenBack ? "cancelled" : .string(stopReason)]
        if let (seq, _) = unsent.removeValue(forKey: session) { fields = fields.merging(["notSent": .integer(seq)]) { $1 }.merging(becomes(.dropped)) { $1 } }
        append(.turnEnded, .object(fields), to: session)
        permissions.chosen[session]?.until = inAnHour
        // The end of its last turn does not open a closed session again.
        if talks[session]?.summary.state != .closed { talks[session]?.summary.state = .idle }
        startNext(in: session)
        if turns[session] == nil { announce(session) }
    }

    private func close(_ session: String, by device: String) {
        // What waits never runs then.
        for waiting in queued[session] ?? [] { promptReceipts[session]?[waiting.prompt.id]?.state = .withdrawn }
        if queued.removeValue(forKey: session)?.isEmpty == false {
            heldQueues.remove(session)
            queueChanged(session)
        }
        cancel(session, by: device)
        if unsent[session] != nil { end(session, wasCancelled: true) }
        askAgain(session, .closed)
        append(.closed, .null, to: session)
        talks[session]?.summary.state = .closed
        talks[session]?.summary.writable = false
        announce(session)
    }

    /// monadd names whoever stops a turn as it names one who answers.
    private func cancel(_ session: String, by device: String) {
        // Whatever the queue waited for, now it waits for a person, and whoever shows it hears that.
        let hasWaited = waitsFor.removeValue(forKey: session) != nil
        if queued[session]?.isEmpty == false, heldQueues.insert(session).inserted || hasWaited { queueChanged(session) }
        interrupt(session, by: device)
    }

    private func interrupt(_ session: String, by device: String?) {
        turns[session]?.cancel()
        for question in questions where question.sessionId == session { settle(question.key, yes: nil, by: device.flatMap { devices[$0]?.name }, device: device) }
    }

    /// Whoever or whatever has it ask. An answer in which Claude decides is stopped by it, since nothing of it could be asked about any more. That
    /// is no Stop of a person's: what waits goes on, and asks.
    private func askAgain(_ session: String, _ why: AsksAgain, by device: String? = nil) {
        guard let summary = talks[session]?.summary, let word = summary.permissions, word != .ask else { return }
        // A message that has not left yet goes to an agent that asks.
        let isStopped = word == .auto && ![.closed, .restart, .handover].contains(why) && turns[session] != nil && unsent[session] == nil
        if isStopped { interrupt(session, by: device) }
        permissions.chosen[session] = nil
        talks[session]?.summary.permissions = .ask
        talks[session]?.summary.signsMessages = summary.mode == .fix || unasked.contains(session)
        tellWhoDecides(session, word, .ask, why, FakePermissions.ends(word, why, wasStopped: isStopped), by: device)
        if waitsFor[session] == .asking { goOn(session) }
        announce(session)
    }

    private func tellWhoDecides(
        _ session: String, _ from: SessionSummary.Permissions, _ to: SessionSummary.Permissions, _ why: AsksAgain, _ words: String, by device: String?
    ) {
        let isAtTheComputer = why == .person || why == .mode
        var fields: [String: JSONValue] = [
            "from": .string(from.rawValue), "to": .string(to.rawValue), "reason": .string(why.rawValue), "message": .string(words),
            "by": .string(device.map { devices[$0]?.name ?? "" } ?? (isAtTheComputer ? "human" : "monad")),
        ]
        fields["deviceId"] = device.map(JSONValue.string)
        append(.permissionsChanged, .object(fields), to: session)
    }

    private func update(_ update: [String: JSONValue], _ session: String) { append(.update, ["update": .object(update)], to: session) }

    /// Whether the answer goes on. opencode ends it after a no. `isCutOff`: the AI reaches its limit before a call ends that runs.
    @discardableResult
    private func play(_ step: Step, in session: String, isPast: Bool, isCutOff: Bool = false) async -> Bool {
        let call = "call-\(seq)", folder = "~/code/\(talks[session]?.summary.project?.name ?? "chat")"
        func pause(_ factor: Int = 1) async { if !isPast, pace > .zero { try? await Task.sleep(for: pace * factor) } else { await Task.yield() } }
        func describe(_ title: String, _ kind: String, _ command: String?, _ change: FileChange?, _ purpose: String?, _ status: String) -> [String: JSONValue] {
            var fields: [String: JSONValue] = ["toolCallId": .string(call), "title": .string(title), "kind": .string(kind), "status": .string(status)]
            var input: [String: JSONValue] = [:]
            input["command"] = command.map(JSONValue.string)
            input["description"] = purpose.map(JSONValue.string)
            if !input.isEmpty { fields["rawInput"] = .object(input) }
            if let change { fields["content"] = [["type": "diff", "path": .string(change.path), "oldText": change.old.map(JSONValue.string) ?? .null, "newText": .string(change.new)]] }
            return fields
        }
        func text(_ words: String) -> JSONValue { [["type": "content", "content": ["type": "text", "text": .string(words)]]] }
        /// `isAsked`: a person or monad said yes or no to it. Without that it was Claude where Claude decides.
        func finish(_ status: String, _ output: String?, isAsked: Bool = false) {
            if isCutOff, status == "completed" { return }
            var fields: [String: JSONValue] = ["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "status": .string(status)]
            if let output { fields["content"] = text("```console\n\(output)\n```") }
            if !isAsked, talks[session]?.summary.permissions == .auto { fields["_meta"] = ["monad.sh/decidedBy": "claude"] }
            update(fields, session)
        }
        /// The person's yes or no to a card, and nil where nobody waits for it: in the past, and where nothing asks.
        func question(_ card: [String: JSONValue], about fields: [String: JSONValue]) async -> Bool? {
            let options = (card["choices"]?.array ?? []).map { ["optionId": $0["id"] ?? .null, "name": $0["name"] ?? .null, "kind": $0["kind"] ?? .null] as JSONValue }
            append(.permissionRequested, ["toolCall": .object(fields), "options": .array(options)], to: session)
            if !isPast, talks[session]?.summary.permissions == .skip {
                append(
                    .permissionResolved,
                    ["outcome": ["outcome": "selected", "optionId": card["choices"]?.array?.first?["id"] ?? .null], "toolCallId": .string(call), "by": "policy:skip",
                     "requestSeq": .integer(seq)], to: session)
                return nil
            }
            let question = Question(
                key: call, sessionId: session, sessionTitle: talks[session]?.summary.title, seq: seq, askedAt: tick(),
                card: String(decoding: (try? JSONEncoder().encode(JSONValue.object(card))) ?? Data(), as: UTF8.self), nonce: nonce(for: call))
            questions.append(question)
            talks[session]?.summary.state = .waiting
            talks[session]?.summary.openQuestions = 1
            announce(session)
            tell(frame("question", value(question)))
            return isPast ? nil : await withCheckedContinuation { answers[call] = $0 }
        }
        switch step {
        case .think(let text):
            update(["sessionUpdate": "agent_thought_chunk", "messageId": .string(call), "content": ["type": "text", "text": .string(text)]], session)
            await pause(4)
        case .say(let words, let afterNo):
            let text = denied.contains(session) ? afterNo ?? words : words
            var rest = text[...]
            while !rest.isEmpty, !Task.isCancelled {
                let end = isPast ? rest.endIndex : rest.dropFirst().firstIndex { $0 == " " || $0 == "\n" } ?? rest.endIndex
                update(["sessionUpdate": "agent_message_chunk", "messageId": .string(call), "content": ["type": "text", "text": .string(String(rest[..<end]))]], session)
                rest = rest[end...]
                await pause()
            }
            talks[session]?.summary.lastLine = text.split(separator: "\n").first.map(String.init)
            if !isPast { announce(session) }
        case .call(let title, let kind, let command, let output, let change, let purpose):
            update(describe(title, kind, command, change, purpose, "in_progress").merging(["sessionUpdate": "tool_call"]) { $1 }, session)
            await pause(6)
            finish("completed", output)
        case .ask(let title, let kind, let command, let change, let purpose, let output):
            let fields = describe(title, kind, command, change, purpose, "pending")
            update(fields.merging(["sessionUpdate": "tool_call"]) { $1 }, session)
            var card: [String: JSONValue] = ["title": .string(title), "kind": .string(kind), "folder": .string(folder), "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]]
            card["command"] = command.map(JSONValue.string)
            card["reason"] = purpose.map(JSONValue.string)
            if let change { card["changes"] = [["path": .string(change.path), "old": change.old.map(JSONValue.string) ?? .null, "new": .string(change.new)]] }
            let said = await question(card, about: fields)
            if isPast { return true }
            let isAllowed = said ?? true
            if isAllowed { denied.remove(session) } else { denied.insert(session) }
            if isAllowed { await pause(6) }
            if !isAllowed, !Task.isCancelled, talks[session]?.summary.backend == FakeHarnesses.opencode {
                let said: JSONValue = [["type": "content", "content": ["type": "text", "text": "The user declined this tool call"]]]
                update(["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "status": "failed", "content": said], session)
                update(["sessionUpdate": "usage_update", "used": 12, "size": 432_000, "cost": ["amount": .number(0.000576), "currency": "USD"]], session)
                let isFollowed = wordsFollow(in: session), more = isFollowed ? "" : " Write a message to go on: what waits goes out then too."
                append(.error, ["message": .string("A no ends opencode's answer.\(more)"), "notice": true], to: session)
                if !isFollowed { holdRest(of: session) }
                return false
            }
            finish(isAllowed ? "completed" : "failed", isAllowed ? output : nil, isAsked: true)
        case .plan(let entries):
            update(["sessionUpdate": "plan", "entries": .array(entries.map { ["content": .string($0.0), "status": .string($0.1)] })], session)
        case .refused(let title, let kind, let command, let why):
            update(describe(title, kind, command, nil, nil, "in_progress").merging(["sessionUpdate": "tool_call"]) { $1 }, session)
            await pause(6)
            update(
                ["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "status": "failed", "content": text("Permission denied: \(why)"),
                 "_meta": ["monad.sh/decidedBy": "claude"]], session)
            // For Claude and not for the person, and without a status.
            let more = "Permission for this action was denied by the Claude Code auto mode classifier. Reason: \(why). If you have other tasks that don't depend on this action, continue working on those."
            update(["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "content": text(more)], session)
        case .propose(let plan):
            func mode(_ id: String) { update(["sessionUpdate": "current_mode_update", "currentModeId": .string(id)], session) }
            mode("plan")
            await pause(6)
            let isAuto = talks[session]?.summary.permissions == .auto, title = #"Approve Plan {"planFilePath":"/plans/plan.md"}"#
            let fields = describe(title, "switch_mode", nil, nil, nil, "pending")
            update(fields.merging(["sessionUpdate": "tool_call"]) { $1 }, session)
            let said = await question([
                "title": .string(title), "tool": "ExitPlanMode", "kind": "switch_mode", "command": .string(plan), "folder": .string(folder),
                "choices": [
                    ["id": isAuto ? "exit-plan-auto" : "exit-plan-default", "name": isAuto ? "Yes, and use auto mode" : "Yes, and manually approve edits", "kind": "allow_once"],
                    ["id": "reject", "name": "No, keep planning", "kind": "reject_once"],
                ],
            ], about: fields)
            if isPast { return true }
            finish(said == false ? "failed" : "completed", nil, isAsked: true)
            if said != false {
                mode(isAuto ? "auto" : "default")
                return true
            }
            // The agent ends it, and then only the words of the no go on by themselves.
            if !wordsFollow(in: session) { holdRest(of: session) }
            turns[session]?.cancel()
        }
        return true
    }

    /// `choice`: the id of the one that was tapped. Without it the card says which one a yes or a no is.
    private func settle(_ key: String, yes: Bool?, choice: String? = nil, by: String?, device: String? = nil) {
        guard let index = questions.firstIndex(where: { $0.key == key }) else { return }
        let question = questions.remove(at: index)
        settled[key] = (by, device)
        let named = yes.map { yes in choice ?? (try? question.readCard())?.choices.first { ($0.kind == .allowOnce) == yes }?.id ?? (yes ? "y" : "n") }
        let outcome: JSONValue = named.map { ["outcome": "selected", "optionId": .string($0)] } ?? ["outcome": "cancelled"]
        // The log has other words for it than the news.
        let name = by.map { $0 == "computer" ? "human" : $0 } ?? "agent"
        var answer: [String: JSONValue] = ["outcome": outcome, "toolCallId": .string(key), "by": .string(name), "requestSeq": .integer(question.seq)]
        if namesDevices, let device { answer["deviceId"] = .string(device) }
        append(.permissionResolved, .object(answer), to: question.sessionId)
        // One can be open between two answers too, and an answer does not open a closed session again.
        if talks[question.sessionId]?.summary.state != .closed {
            talks[question.sessionId]?.summary.state = turns[question.sessionId] == nil ? .idle : .running
        }
        talks[question.sessionId]?.summary.openQuestions = 0
        tell(frame("question-settled", ["key": .string(key), "by": by.map(JSONValue.string) ?? .null]))
        announce(question.sessionId)
        answers.removeValue(forKey: key)?.resume(returning: yes == true)
    }
}
#endif
