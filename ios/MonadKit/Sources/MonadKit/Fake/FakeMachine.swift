#if DEBUG
import CryptoKit
import Foundation

/// A computer that is not there: it answers the routes of the app API as monadd does, with made-up sessions, and checks
/// proofs, numbers and signatures like it. For tests, for pictures, and for looking at the app without a computer.
///
/// A phone with a token is answered as before decision record 0014 had "Proof on both sides". A request with a proof goes through a
/// `FakeDoor`, in the order of that record, and its answers and streams are sealed and signed. Not as in monadd: any device may use any
/// number, a number of `challenge` has no time, nobody counts a phone's streams, and questions and sessions outlive another door.
public actor FakeMachine: Transport {
    /// What an agent does when it gets a message.
    public enum Step: Sendable {
        case think(String)
        /// In pieces, word by word.
        case say(String)
        /// A call that is over at once.
        case call(title: String, kind: String, command: String? = nil, output: String? = nil, change: FileChange? = nil, purpose: String? = nil)
        /// A call that waits for an answer, and then runs or not.
        case ask(title: String, kind: String, command: String? = nil, change: FileChange? = nil, purpose: String? = nil, output: String? = nil)
        case plan([(String, String)])
    }

    public struct Talk: Sendable {
        public var summary: SessionSummary
        public var log: [LogEvent] = []
    }

    /// A message that waits for the turn to end.
    private struct Waiting {
        let prompt: NewPrompt
        let isSigned: Bool
        let queuedAt: String
    }

    /// A phone that was paired.
    private struct Device {
        let name: String
        /// Of the approval key.
        let key: Data
        /// It has one or the other.
        var token: String?
        var requestKey: String?
        /// The pairing that made it. Its id stands for the device when the phone asks for the end of the pairing again.
        var pairingId: String?
        var login = FakeMachine.login
        /// The row stays, so that the phone hears of it.
        var isRevoked = false
    }

    /// `monad device pair`, for as long as the computer knows of it.
    private struct Pairing {
        let id = UUID().uuidString.lowercased()
        let secret = ProofForm.random(32)
        /// The phone that takes it gets this one each time that it asks.
        let random = ProofForm.random(32)
        let openedAt: Int64
        var phone: FakeDoor.Taken?
        var name = ""
        var login = ""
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
        let out: AsyncThrowingStream<Data, any Error>.Continuation
        /// Nil for a phone with a token.
        var sealer: StreamSealer?
    }

    /// An event as a stream has it.
    private struct Frame {
        let name: String
        let text: String
    }

    /// Something that a test wants for one request of this kind.
    private struct Plan {
        let route: String
        /// Nil for one that comes twice.
        let refusal: (status: Int, code: String, ran: Bool)?
    }

    /// A request as the routes see it: its sender is known, and its body out of the seal.
    private struct Asking {
        let method: String
        let target: String
        /// Behind "/app/v1".
        let path: [String]
        let query: [String: String]
        let data: Data
        /// The id of a device, or of the pairing.
        let sender: String
        let approval: Approval?
        var isProven = false

        var body: JSONValue { (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .null }
    }

    public nonisolated let id: String
    public nonisolated let name: String
    public nonisolated let address: String

    private var talks: [String: Talk] = [:]
    private var order: [String] = []
    private var questions: [Question] = []
    /// Who settled those that are over, and with which device. Nobody did when the agent took one back.
    private var settled: [String: (by: String?, device: String?)] = [:]
    private var answers: [String: CheckedContinuation<Bool, Never>] = [:]
    private var turns: [String: Task<Void, Never>] = [:]
    private var queued: [String: [Waiting]] = [:]
    private var heldQueues: Set<String> = []
    private var queueCapabilities = ["prompt-v1", "queue-signatures-v1"]
    private var promptReceipts: [String: [String: (text: String, state: PromptReceipt.State)]] = [:]
    /// What each start made, by the id of its first message.
    private var starts: [String: (body: Data, session: String)] = [:]
    private var seq: Int64 = 0
    private var clock: Int64 = 0
    private var mixed: FakeMixed?

    private var devices: [String: Device] = [:]
    /// Numbers that nobody used yet, and what each is for: a question's key, the id of a pairing, or "" for anything else.
    private var nonces: [String: String] = [:]
    /// What the answer to a question was answered, by its number: the same one again gets the same.
    private var replies: [String: (asking: Asking, said: (Int, JSONValue))] = [:]
    private var tokenPairing: (id: String, secret: Data, key: Data?, isConfirmed: Bool)?
    private var pairing: Pairing?

    /// Who may come in with a proof.
    private(set) var door: FakeDoor
    /// The computer's clock less the phone's, in milliseconds.
    private var clockOffset: Int64 = 0
    /// Who is logged in to Tailscale on the phone.
    private var login = FakeMachine.login
    public static let login = "owner@example.com"
    private var plans: [Plan] = []
    private var withheld: String?

    private var listeners: [UUID: Listener] = [:]
    /// The streams were told that these are archived. What one of them does later is not told there.
    private var gone: Set<String> = []

    /// How long it takes for a word. Tests have no time.
    public var pace: Duration
    private let keepalive: Duration
    public var script: @Sendable (String) -> [Step]
    public private(set) var isReachable = true
    /// Method and path of everything that was asked.
    public private(set) var requests: [String] = []
    /// What came with those of them that had a proof and went through the door, out of the seal.
    public private(set) var bodies: [(request: String, body: Data)] = []
    public var usage: JSONValue = ["timeZone": "Europe/Lisbon", "entries": [], "projects": [:], "sessions": [:]]
    public var limits: JSONValue = ["windows": []]
    public var projects: [Project] = []

    /// `address`: the name that Tailscale has for it, when that is another one.
    /// `mixedDemo` enables the synthetic mixed routes on this fixture.
    public init(name: String, address host: String? = nil, id: String = UUID().uuidString.lowercased(), mixedDemo: Bool = false, pace: Duration = .zero, keepalive: Duration = .seconds(15), script: @escaping @Sendable (String) -> [Step] = { [.say("You said: \($0)")] }) {
        self.name = name
        self.id = id
        self.pace = pace
        self.keepalive = keepalive
        self.script = script
        mixed = mixedDemo ? FakeMixed() : nil
        address = "https://\(host ?? name.lowercased()).example.ts.net:7332"
        door = FakeDoor(ProofComputer(), address: address, machineId: id)
    }

    // MARK: What a test or a picture does with it

    public func set(isReachable: Bool) {
        self.isReachable = isReachable
        if !isReachable { hangUp() }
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

    /// monadd is started again. Its door has another id, and with the old one went the numbers, the streams and an open pairing.
    public func openDoor() {
        door.openAnew()
        (nonces, replies, pairing) = ([:], [:], nil)
        hangUp()
    }

    /// The computer's clock less the phone's. More than a minute is too much.
    public func set(clockOffset: Duration) {
        self.clockOffset = clockOffset.components.seconds * 1000 + clockOffset.components.attoseconds / 1_000_000_000_000_000
    }

    /// Somebody else is logged in to Tailscale on the phone than `FakeMachine.login`, or the same one again.
    public func set(login: String) { self.login = login }

    /// What the computer itself says to the next requests of this kind that come in with a proof, "POST /sessions/*/prompt" for instance,
    /// where a star is any one part of the path. They do nothing then, unless they `ran` all the same. Of several plans for a kind each
    /// is for one request, in their order.
    public func refuse(_ route: String, _ status: Int, _ code: String, times: Int = 1, ran: Bool = false) {
        plans += Array(repeating: Plan(route: route, refusal: (status, code, ran)), count: times)
    }

    /// The computer itself says this to a request that somebody holds, and does nothing that it asks for.
    public func answer(_ request: URLRequest, _ status: Int, _ body: Data) -> (Data, HTTPURLResponse) {
        guard Self.hasProof(request) else { return (body, head(request, status)) }
        switch door.admit(request, now: now, sender) {
        case .refused(let data, let head): return (data, head)
        case .admitted(let asked, _): return door.answer(asked, status: status, body: body)
        }
    }

    /// Somebody in between passes the next request of this kind on twice, and the phone gets the second answer.
    public func sayTwice(_ route: String) { plans.append(Plan(route: route, refusal: nil)) }

    /// The computer says no event of this name any more, until it is another one or nil.
    public func withhold(_ event: String?) { withheld = event }

    private static func isOne(_ request: String, of route: String) -> Bool {
        let (parts, kind) = (request.split(separator: "/"), route.split(separator: "/"))
        return parts.count == kind.count && zip(parts, kind).allSatisfy { $0 == $1 || $1 == "*" }
    }

    public func set(projects: [Project], usage: JSONValue? = nil, limits: JSONValue? = nil) {
        self.projects = projects
        self.usage = usage ?? self.usage
        self.limits = limits ?? self.limits
    }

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
        let opened = Pairing(openedAt: now)
        pairing = opened
        guard let link = door.computer.link(address: address, pairingId: opened.id, secret: opened.secret, machineId: id) else {
            preconditionFailure("this computer has no address for a link")
        }
        return link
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

    /// The code of a monadd that gives out tokens.
    public func openTokenPairing() -> String {
        let secret = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        let id = UUID().uuidString.lowercased()
        tokenPairing = (id, secret, nil, false)
        let place = address.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(["-", ".", "_"])) ?? ""
        return "monad-pair://v1?u=\(place)&p=\(id)&s=\(Base64URL.encode(secret))&m=\(self.id)"
    }

    /// What the person types there. False when they are not the digits of the phone that asked.
    public func type(tokenDigits digits: String) -> Bool {
        guard let now = tokenPairing, let key = now.key, digits == PairingLink.digits(secret: now.secret, publicKey: key) else { return false }
        tokenPairing?.isConfirmed = true
        return true
    }

    /// A phone that is paired already.
    public func device(named name: String, key: any DeviceKey) -> Credentials {
        let device = UUID().uuidString.lowercased()
        let requestKey = SoftwareRequestKey()
        devices[device] = Device(name: name, key: key.publicKey, requestKey: Base64URL.encode(requestKey.publicKey))
        let proof = Credentials.Proof(
            signKey: door.computer.signKey, agreeKey: door.computer.agreeKey, door: door.id, requestKey: requestKey.handle)
        return Credentials(machineId: id, address: address, deviceId: device, proof: proof)
    }

    /// One that was paired with a token.
    public func tokenDevice(named name: String, key: any DeviceKey) -> Credentials {
        let (device, token) = (UUID().uuidString.lowercased(), ProofForm.random(32))
        devices[device] = Device(name: name, key: key.publicKey, token: token)
        return Credentials(machineId: id, address: address, deviceId: device, token: token)
    }

    /// `monad device list`: the names of the phones that are paired.
    public var deviceList: [String] { devices.values.filter { !$0.isRevoked }.map(\.name) }

    public func revokeAll() {
        for device in devices.keys { revoke(device) }
        hangUp()
    }

    /// A phone with a token is told nothing but that it is not known.
    private func revoke(_ device: String) {
        mixed?.revoke(device)
        if devices[device]?.token == nil { devices[device]?.isRevoked = true } else { devices[device] = nil }
    }

    /// A session with a past.
    @discardableResult
    public func tell(
        _ title: String?, project: String? = nil, model: String = "opus", mode: SessionSummary.Mode = .interactive, context: Double? = nil,
        pinned: Bool = false, lastLine: String? = nil, at time: String? = nil, turns: [(String, [Step])] = []
    ) async -> String {
        let id = make(title: title, project: project, backend: model == "qwen" ? "native:qwen" : "claude-acp", model: model, effort: nil, mode: mode)
        for (prompt, steps) in turns {
            append(.prompt, ["prompt": [["type": "text", "text": .string(prompt)]]], to: id)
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
        talks[session]?.summary.mode = mode
        announce(session)
    }

    /// Nil as from a computer where every session asks.
    public func set(permissions: SessionSummary.Permissions?, of session: String) {
        talks[session]?.summary.permissions = permissions
        announce(session)
    }

    /// An older computer offers fewer: "prompt-v1" alone, or none of them.
    public func set(queueCapabilities: [String]) { self.queueCapabilities = queueCapabilities }

    /// Puts these messages into the queue, instead of what waits there. Without `signatures` it is an older computer.
    public func setQueueSample(in session: String, signatures: Bool, held: Bool, rows: [(id: String, text: String, recorded: Bool)]) {
        queueCapabilities = signatures ? ["prompt-v1", "queue-signatures-v1"] : ["prompt-v1"]
        queued[session] = rows.map { Waiting(prompt: NewPrompt(id: $0.id, text: $0.text), isSigned: $0.recorded, queuedAt: tick()) }
        for row in rows { promptReceipts[session, default: [:]][row.id] = (row.text, .queued) }
        if held { heldQueues.insert(session) } else { heldQueues.remove(session) }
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

    /// Has the agent work on a message now, as if it came from the computer.
    public func work(on text: String, in session: String) { start(NewPrompt(text: text), in: session) }

    /// Another thing that a new session can run on.
    public func add(backend: JSONValue) { backends.append(backend) }

    private var backends: [JSONValue] = [
        ["id": "claude-acp", "name": "Claude", "state": "ready", "models": [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]], ["id": "sonnet", "name": "Sonnet 5.5", "efforts": ["medium", "high"]]]],
        ["id": "native:qwen", "name": "On this computer", "state": "ready", "models": [["id": "qwen", "name": "Qwen3.8 27B"]]],
    ]

    // MARK: Transport

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if !isReachable { throw URLError(.cannotConnectToHost) }
        let name = note(request)
        let answer = Self.hasProof(request) ? come(request, name) : withToken(request)
        if let held, request.url?.path().hasSuffix(held.path) == true { await withCheckedContinuation { self.held?.go.append($0) } }
        return answer
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        if !isReachable { throw URLError(.cannotConnectToHost) }
        let name = note(request)
        var opened: AsyncThrowingStream<Data, any Error>?
        let (data, head) = Self.hasProof(request) ? come(request, name, &opened) : withToken(request, &opened)
        return (head, opened ?? AsyncThrowingStream { $0.yield(data); $0.finish() })
    }

    private func come(_ request: URLRequest, _ name: String) -> (Data, HTTPURLResponse) {
        var none: AsyncThrowingStream<Data, any Error>?
        return come(request, name, &none)
    }

    /// The whole answer to a request with a proof, or the headers of the stream that it asks for.
    private func come(_ request: URLRequest, _ name: String, _ stream: inout AsyncThrowingStream<Data, any Error>?) -> (Data, HTTPURLResponse) {
        let index = plans.firstIndex { Self.isOne(name, of: $0.route) }
        if let index, plans[index].refusal == nil {
            plans.remove(at: index)
            _ = admit(request, &stream)
            stream = nil
            return admit(request, &stream)
        }
        return admit(request, plan: index, &stream)
    }

    private func admit(_ request: URLRequest, plan: Int? = nil, _ stream: inout AsyncThrowingStream<Data, any Error>?) -> (Data, HTTPURLResponse) {
        switch door.admit(request, now: now, sender) {
        case .refused(let data, let head): return (data, head)
        case .admitted(let asked, let body):
            let asking = asking(asked, body)
            bodies.append((requests.last ?? "", body))
            if let refusal = plan.flatMap({ plans.remove(at: $0).refusal }) {
                if refusal.ran { _ = answer(asking) }
                return door.refuse(asked, refusal.status, refusal.code)
            }
            if isStream(asking) {
                let (head, first, sealer) = door.stream(asked)
                stream = listen(asking, first: first, sealer: sealer)
                return (Data(), head)
            }
            let (status, said) = answer(asking)
            return door.answer(asked, status: status, body: said)
        }
    }

    /// By its name in `requests`.
    private func note(_ request: URLRequest) -> String {
        requests.append("\(request.httpMethod ?? "GET") /\(Self.path(request.url?.path(percentEncoded: true) ?? "").joined(separator: "/"))")
        return requests.last ?? ""
    }

    private static func path(_ path: String) -> [String] {
        path.dropFirst("/app/v1/".count).split(separator: "/").map { $0.removingPercentEncoding ?? "" }
    }

    private func head(_ request: URLRequest, _ status: Int, _ type: String = "application/json") -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": type])!
    }

    // MARK: Streams

    private func isStream(_ asking: Asking) -> Bool {
        guard asking.method == "GET", devices[asking.sender] != nil else { return false }
        return asking.path == ["stream"] || asking.path.last == "events" && asking.query["after"] != nil && talks[asking.path.dropFirst().first ?? ""] != nil
    }

    private func listen(_ asking: Asking, first: Data?, sealer: StreamSealer?) -> AsyncThrowingStream<Data, any Error> {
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
        if let first { out.yield(first) }
        let session = asking.path == ["stream"] ? nil : asking.path[1]
        if session == nil, !listeners.values.contains(where: { $0.session == nil }) { gone = [] }
        listeners[key] = Listener(device: asking.sender, session: session, out: out, sealer: sealer)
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
        guard frame.name != withheld, let bytes = bytes(frame, for: key) else { return }
        listeners[key]?.out.yield(bytes)
    }

    private func bytes(_ frame: Frame, for key: UUID) -> Data? {
        let text = Data(frame.text.utf8)
        return listeners[key]?.sealer == nil ? text : listeners[key]?.sealer?.seal(text)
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

    private static let unknown = (401, refusal("unauthorized", "This device is not paired with this computer."))
    private static let nothing = (404, refusal("not_found", "There is nothing here."))
    private static let reused = (409, refusal("prompt_id_reused", "This message id was already used for another text."))
    private static let gone = (410, refusal("question_gone", "This question does not wait for an answer any more."))
    private static let invalid = (400, refusal("invalid_request", "The request is not valid."))

    private static func hasProof(_ request: URLRequest) -> Bool { request.value(forHTTPHeaderField: ProofHeader.proof.rawValue) != nil }

    /// The computer's clock.
    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) + clockOffset }

    /// The device that this pairing made, while it is paired.
    private func device(madeBy pairing: String) -> Device? { devices.values.first { $0.pairingId == pairing && !$0.isRevoked } }

    /// Who has this id, or nobody. A pairing without a device is known for one more minute than it is good, and one with a device until it
    /// is over. The device answers for it as long as it is paired.
    private func sender(_ id: String) -> FakeDoor.Sender? {
        func sender(_ device: Device) -> FakeDoor.Sender {
            FakeDoor.Sender(requestKey: device.requestKey, refusal: device.isRevoked ? "device_revoked" : nil, hasOtherLogin: device.login != login)
        }
        if let device = devices[id] { return device.requestKey == nil ? nil : sender(device) }
        let made = device(madeBy: id).map(sender)
        guard let open = pairing, open.id == id, open.phone?.isPaired == true ? made != nil && now < open.end : now < open.end + 60_000 else { return made }
        var known = made ?? FakeDoor.Sender(
            requestKey: open.phone?.requestKey, refusal: open.refusal(at: now), hasOtherLogin: open.phone != nil && open.login != login)
        (known.secret, known.taken) = (open.secret, open.phone)
        return known
    }

    private func withToken(_ request: URLRequest) -> (Data, HTTPURLResponse) {
        var none: AsyncThrowingStream<Data, any Error>?
        return withToken(request, &none)
    }

    private func withToken(_ request: URLRequest, _ stream: inout AsyncThrowingStream<Data, any Error>?) -> (Data, HTTPURLResponse) {
        func whole(_ answer: (Int, Data)) -> (Data, HTTPURLResponse) { (answer.1, head(request, answer.0)) }
        if Self.path(request.url?.path(percentEncoded: true) ?? "").first == "pair" {
            return whole(encoded(pairWithToken(asking(request, by: tokenPairing?.id ?? ""))))
        }
        let asking = asking(request, by: device(of: request) ?? "")
        guard !asking.sender.isEmpty else { return whole(encoded(Self.unknown)) }
        guard isStream(asking) else { return whole(answer(asking)) }
        stream = listen(asking, first: nil, sealer: nil)
        return (Data(), head(request, 200, "text/event-stream"))
    }

    private func device(of request: URLRequest) -> String? {
        guard let token = request.value(forHTTPHeaderField: "Authorization")?.dropFirst("Bearer ".count) else { return nil }
        return devices.first { $0.value.token == String(token) }?.key
    }

    private func asking(_ request: URLRequest, by sender: String) -> Asking {
        let parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)
        let target = (parts?.percentEncodedPath ?? "") + (parts?.percentEncodedQuery.map { "?\($0)" } ?? "")
        let items = (parts?.queryItems ?? []).map { ($0.name, $0.value ?? "") }
        let approval = request.value(forHTTPHeaderField: "Monad-Nonce").flatMap { nonce in
            request.value(forHTTPHeaderField: "Monad-Signature").map { Approval(nonce: nonce, signature: $0) }
        }
        return Asking(
            method: request.httpMethod ?? "GET", target: target, path: Self.path(parts?.percentEncodedPath ?? ""), query: Dictionary(items) { $1 },
            data: request.httpBody ?? Data(), sender: sender, approval: approval)
    }

    private func asking(_ asked: FakeDoor.Asked, _ body: Data) -> Asking {
        let request = asked.fields.request
        let parts = request.target.split(separator: "?", maxSplits: 1)
        let pairs = (parts.count == 2 ? parts[1] : "").split(separator: "&").map { pair in
            let sides = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map { $0.removingPercentEncoding ?? "" }
            return (sides[0], sides.count == 2 ? sides[1] : "")
        }
        return Asking(
            method: request.method, target: request.target, path: Self.path(String(parts[0])), query: Dictionary(pairs) { $1 }, data: body, sender: asked.id,
            approval: asked.approval, isProven: true)
    }

    /// As monadd does it: the number first, which is used up by looking, and then the signature over what arrived. Nil when both
    /// are good. An answer takes a number that came with its question, and no other. That one signs nothing else.
    private func refusal(of asking: Asking, with key: String, for purpose: String = "") -> (Int, JSONValue)? {
        let isFresh = nonces.removeValue(forKey: asking.approval?.nonce ?? "") == purpose
        if isSigned(asking, with: key) {
            if isFresh { return nil }
            // Before the proof only the answer to a question was told that.
            if asking.isProven || !purpose.isEmpty {
                return (401, Self.refusal("nonce_refused", "That took too long, or was sent before. Look at the question again and answer once more."))
            }
        }
        return (401, Self.refusal("signature_invalid", "The request's signature is not valid."))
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
        let answer = encoded(said)
        if answer.0 == 200, asking.method == "POST", asking.path.count == 3, asking.path[0] == "mixed", asking.path[2] == "preview",
            let confirmation = said.1["confirmation"]?.string
        {
            mixed?.seal(confirmation, in: asking.path[1], response: answer.1)
        }
        return answer
    }

    /// All that there are for a phone with a proof, each with the names that its query may have.
    private static let routes: [String: Set<String>] = [
        "POST /challenge": [], "GET /machine": [], "GET /stream": [], "GET /projects": [], "GET /permissions": [], "GET /limits": [], "POST /search": [],
        "DELETE /device": [], "GET /usage": ["from", "to"], "GET /sessions": ["cursor", "limit", "archived"], "POST /sessions": [], "GET /sessions/*": [],
        "PATCH /sessions/*": [], "GET /sessions/*/events": ["before", "after", "limit"], "GET /sessions/*/queue": ["signatures"],
        "DELETE /sessions/*/queue/*": [], "POST /sessions/*/prompt": [], "POST /sessions/*/cancel": [], "POST /sessions/*/close": [],
        "GET /sessions/*/options": [], "PUT /sessions/*/options": [], "POST /sessions/*/permissions/*": [], "GET /sessions/*/changes": [],
        "GET /sessions/*/changes/*": ["version"], "GET /mixed": ["before"], "GET /mixed/destinations": [], "POST /mixed": [],
        "GET /mixed/*": ["before", "after"], "POST /mixed/*/preview": [], "POST /mixed/*/confirm": [], "POST /mixed/*/cancel": [],
    ]

    private func route(_ asking: Asking) -> (Int, JSONValue) {
        let (method, path, query, body, nothing) = (asking.method, asking.path, asking.query, asking.body, Self.nothing)
        if asking.isProven, method == "POST", path == ["pair"] { return pair(body) }
        // The id of a pairing may ask for its device and for nothing else, and that of a device for everything but that.
        guard let key = devices[asking.sender].map({ Base64URL.encode($0.key) }) else {
            return method == "POST" && path == ["pair", "token"] ? token(asking) : nothing
        }
        if path.first == "mixed", mixed == nil { return nothing }
        if asking.isProven {
            let name = "\(method) /\(path.joined(separator: "/"))"
            guard let names = Self.routes.first(where: { Self.isOne(name, of: $0.key) })?.value else { return nothing }
            guard names.isSuperset(of: query.keys) else { return Self.invalid }
        }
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
            let capabilities = ["sessions", "usage", "changes"] + (mixed == nil ? [] : ["mixed-v1"]) + queueCapabilities
            return (
                200,
                [
                    "id": .string(id), "name": .string(name), "platform": "darwin", "version": "0.1.0", "capabilities": value(capabilities),
                    "backends": .array(backends),
                ]
            )
        case ("GET", "projects", 1): return (200, ["projects": value(projects)])
        case ("GET", "permissions", 1):
            // Each list has new numbers. The older ones are still good.
            for index in questions.indices { questions[index].nonce = nonce(for: questions[index].key) }
            return (200, ["questions": value(questions)])
        case ("GET", "usage", 1): return (200, usage)
        case ("GET", "limits", 1): return (200, limits)
        case ("GET", "search", 1): return (200, ["hits": .array(search(query["q"] ?? ""))])
        case ("POST", "search", 1) where asking.isProven:
            // The words are not in the target, which is not sealed.
            guard let fields = body.object, let words = fields["q"]?.string, Set(fields.keys).isSubset(of: ["q", "limit"]) else { return Self.invalid }
            return (200, ["hits": .array(search(words))])
        case ("DELETE", "device", 1):
            revoke(device)
            hangUp { $0.device == device && $0.sealer != nil }
            return (200, [:])
        case ("GET", "sessions", 1):
            let sorted = order.compactMap { talks[$0]?.summary }.filter { !$0.archived }.sorted { ($0.lastActiveAt, $0.id) > ($1.lastActiveAt, $1.id) }
            let from = Int(query["cursor"] ?? "") ?? 0
            let limit = Int(query["limit"] ?? "") ?? 50
            let next: JSONValue = from + limit < sorted.count ? .string(String(from + limit)) : .null
            return (200, ["sessions": value(Array(sorted.dropFirst(from).prefix(limit))), "next": next])
        case ("POST", "sessions", 1):
            return signed {
                // A start that comes again gives the session that the first one made.
                let first = body["prompt"]?["id"]?.string ?? ""
                if let start = starts[first] {
                    guard start.body == asking.data else { return Self.reused }
                    return (200, value(talks[start.session]!.summary))
                }
                let project = projects.first { $0.id == body["projectId"]?.string }
                let model = body["model"]?.string
                let id = make(
                    title: nil, project: project?.name, backend: body["backend"]?.string ?? "", model: model, effort: body["effort"]?.string,
                    mode: .init(rawValue: body["mode"]?.string ?? "interactive"))
                if !first.isEmpty { starts[first] = (asking.data, id) }
                start(NewPrompt(id: first, text: body["prompt"]?["text"]?.string ?? ""), in: id)
                return (200, value(talks[id]!.summary))
            }
        case (_, "sessions", 2...):
            guard var talk = talks[path[1]] else { return nothing }
            let id = path[1]
            switch (method, path.dropFirst(2).first ?? "", path.count) {
            case ("GET", "", 2): return (200, value(talk.summary))
            case ("PATCH", "", 2):
                if let title = body["title"] { talk.summary.title = title.string }
                if case .bool(let pinned)? = body["pinned"] { talk.summary.pinned = pinned }
                if case .bool(let archived)? = body["archived"] { talk.summary.archived = archived }
                talks[id] = talk
                announce(id)
                return (200, value(talk.summary))
            case ("GET", "events", 3):
                let before = Int64(query["before"] ?? "") ?? .max
                let limit = Int(query["limit"] ?? "") ?? 300
                let known = talk.log.filter { $0.seq < before }
                var from = max(0, known.count - limit)
                while from > 0, known[from].kind != .prompt { from -= 1 }
                return (200, ["events": value(Array(known[from...])), "isFirst": .bool(from == 0), "startsInTurn": false])
            case ("GET", "queue", 3):
                guard queueCapabilities.contains("prompt-v1") else { return nothing }
                let includeSignatures = queueCapabilities.contains("queue-signatures-v1") && query == ["signatures": "true"]
                guard query.isEmpty || includeSignatures else { return (400, Self.refusal("invalid_request", "Unsupported queue query.")) }
                let prompts = (queued[id] ?? []).map { waiting -> JSONValue in
                    var fields: [String: JSONValue] = [
                        "id": .string(waiting.prompt.id), "text": .string(waiting.prompt.text), "queuedAt": .string(waiting.queuedAt), "deviceId": .null,
                    ]
                    if includeSignatures { fields["signatureRecorded"] = .bool(waiting.isSigned) }
                    return .object(fields)
                }
                return (200, ["sessionId": .string(id), "held": .bool(heldQueues.contains(id)), "prompts": .array(prompts)])
            case ("POST", "prompt", 3):
                let prompt = NewPrompt(id: body["id"]?.string ?? "", text: body["text"]?.string ?? "")
                if talk.summary.mode == .fix {
                    if asking.isProven, asking.approval == nil {
                        return (401, Self.refusal("signature_required", "This request must be signed: the session changes files by itself."))
                    }
                    return signed { submit(prompt, in: id, isSigned: true) }
                }
                return submit(prompt, in: id, isSigned: false)
            case ("DELETE", "queue", 4):
                guard talk.summary.writable else { return (403, Self.refusal("not_writable", "A phone can read this session but not write to it.")) }
                return withdraw(path[3], from: id, releasesHold: talk.summary.mode != .fix)
            case ("POST", "cancel", 3):
                // In a closed one a turn can still run.
                guard talk.summary.writable || talk.summary.state == .closed else {
                    return (403, Self.refusal("not_writable", "A phone can read this session but not write to it."))
                }
                guard let fields = body.object else { return Self.invalid }
                if let turn = fields["promptSeq"] {
                    guard fields.count == 1, let turn = turn.integer, turn > 0 else { return Self.invalid }
                    // Another turn than the one that runs, or none at all: nothing is stopped, and that is no error.
                    if turns[id] != nil, turn == talk.log.last(where: { $0.kind == .prompt })?.seq { cancel(id) }
                } else {
                    guard fields.isEmpty else { return Self.invalid }
                    cancel(id)
                }
                return (200, value(talks[id]!.summary))
            case ("POST", "close", 3):
                // What waits never runs then.
                for waiting in queued[id] ?? [] { promptReceipts[id]?[waiting.prompt.id]?.state = .withdrawn }
                if queued.removeValue(forKey: id)?.isEmpty == false {
                    heldQueues.remove(id)
                    queueChanged(id)
                }
                cancel(id)
                append(.closed, .null, to: id)
                talks[id]?.summary.state = .closed
                talks[id]?.summary.writable = false
                announce(id)
                return (200, [:])
            case ("GET", "options", 3), ("PUT", "options", 3):
                if method == "PUT" {
                    if let model = body["model"]?.string { talks[id]?.summary.model = model }
                    if let effort = body["effort"]?.string { talks[id]?.summary.effort = effort }
                    announce(id)
                }
                let now = talks[id]!.summary
                let models = backends.first { $0["id"]?.string == now.backend }?["models"]?.array ?? []
                let model = models.first { $0["id"]?.string == now.model } ?? models.first
                let effort = model?["efforts"] == nil ? JSONValue.null : .string(now.effort ?? "high")
                return (200, ["models": .array(models), "model": model?["id"] ?? .null, "effort": effort])
            case ("POST", "permissions", 4):
                if asking.isProven {
                    guard settled[path[3]] != nil || questions.contains(where: { $0.key == path[3] && $0.sessionId == id }) else { return Self.gone }
                    if let last = replies[asking.approval?.nonce ?? ""], last.asking.target == asking.target, last.asking.data == asking.data,
                        isSigned(asking, with: key)
                    { return last.said }
                }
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
                    settle(question.key, yes: choice.kind == .allowOnce, by: devices[device]?.name ?? "", device: device)
                    return (200, ["accepted": true, "by": "this"])
                }
                // A number that was refused is used up too, and has no answer of its own.
                if asking.isProven, let nonce = asking.approval?.nonce, said.0 != 401 { replies[nonce] = (asking, said) }
                return said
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

    /// The phone takes the code, or asks once more. Whoever comes with anything else was refused by the door.
    private func pair(_ body: JSONValue) -> (Int, JSONValue) {
        guard var open = pairing else { return Self.invalid }
        if open.phone == nil {
            func text(_ name: String) -> String { body[name]?.string ?? "" }
            open.phone = FakeDoor.Taken(approvalKey: text("approvalKey"), requestKey: text("requestKey"), commit: text("commit"))
            (open.name, open.login) = (DeviceName.clean(text("name")), login)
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
            name: open.name, key: Base64URL.decode(phone.approvalKey) ?? Data(), requestKey: phone.requestKey, pairingId: open.id, login: open.login)
        pairing?.phone?.isPaired = true
        return paired(device)
    }

    private func pairWithToken(_ asking: Asking) -> (Int, JSONValue) {
        let body = asking.body
        guard let now = tokenPairing, body["pairingId"]?.string == now.id else { return (403, Self.refusal("pairing_invalid", "This pairing code is not valid. Make a new one on the computer.")) }
        if asking.path.count == 1 {
            guard body["secret"]?.string == Base64URL.encode(now.secret), let key = body["publicKey"]?.string.flatMap(Base64URL.decode) else {
                return (403, Self.refusal("pairing_invalid", "This pairing code is not valid. Make a new one on the computer."))
            }
            if let taken = now.key, taken != key { return (409, Self.refusal("pairing_used", "This pairing code was already used by another device.")) }
            tokenPairing?.key = key
            return (200, ["status": "requested", "nonce": .string(nonce())])
        }
        guard let key = now.key else { return (401, Self.refusal("signature_invalid", "The request's signature is not valid.")) }
        if let refusal = refusal(of: asking, with: Base64URL.encode(key)) { return refusal }
        guard now.isConfirmed else { return (200, ["status": "waiting", "nonce": .string(nonce())]) }
        let device = UUID().uuidString.lowercased()
        let token = "mnd_\(device)_" + ProofForm.random(32)
        devices[device] = Device(name: "phone", key: key, token: token)
        tokenPairing = nil
        return (200, ["status": "paired", "deviceId": .string(device), "token": .string(token)])
    }

    private func search(_ words: String) -> [JSONValue] {
        order.reversed().compactMap { id in
            guard let talk = talks[id] else { return nil }
            for event in talk.log {
                let text = event.kind == .prompt ? event.payload["prompt"]?.array?.first?["text"]?.string : event.payload["update"]?["content"]?["text"]?.string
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

    // MARK: Sessions

    private func make(title: String?, project: String?, backend: String, model: String?, effort: String?, mode: SessionSummary.Mode) -> String {
        let id = UUID().uuidString.lowercased()
        let time = tick()
        talks[id] = Talk(
            summary: SessionSummary(
                id: id, title: title, project: project.map { .init(id: $0, name: $0) }, backend: backend, model: model, effort: effort, mode: mode, state: .idle,
                openQuestions: 0, createdAt: time, lastActiveAt: time, pinned: false, archived: false, writable: true, lastSeq: 0))
        order.append(id)
        append(.sessionCreated, .null, to: id)
        return id
    }

    private func tick() -> String {
        clock += 1
        return Date(timeIntervalSince1970: 1_797_500_000 + Double(clock)).formatted(.iso8601)
    }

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
            tell(frame("session", value(summary)))
        }
    }

    /// What the stream of the machine says of a queue. The texts are only in the queue itself.
    private func queueNews(_ session: String) -> Frame {
        frame("queue", [
            "sessionId": .string(session), "held": .bool(heldQueues.contains(session)),
            "prompts": .array((queued[session] ?? []).map { ["id": .string($0.prompt.id), "queuedAt": .string($0.queuedAt)] }),
        ])
    }

    private func queueChanged(_ session: String) { tell(queueNews(session)) }

    private func submit(_ prompt: NewPrompt, in session: String, isSigned: Bool) -> (Int, JSONValue) {
        if let receipt = promptReceipts[session]?[prompt.id] {
            guard receipt.text.utf8.elementsEqual(prompt.text.utf8) else {
                return Self.reused
            }
            return (200, value(PromptReceipt(id: prompt.id, state: receipt.state)))
        }
        if turns[session] != nil || queued[session]?.isEmpty == false {
            guard (queued[session]?.count ?? 0) < 20 else {
                return (409, Self.refusal("queue_full", "Too many messages wait for this session already."))
            }
            queued[session, default: []].append(Waiting(prompt: prompt, isSigned: isSigned, queuedAt: tick()))
            promptReceipts[session, default: [:]][prompt.id] = (prompt.text, .queued)
            heldQueues.remove(session)
            queueChanged(session)
            startNext(in: session)
            return (200, value(PromptReceipt(id: prompt.id, state: .queued)))
        }
        start(prompt, in: session)
        return (200, value(PromptReceipt(id: prompt.id, state: .started)))
    }

    private func withdraw(_ id: String, from session: String, releasesHold: Bool) -> (Int, JSONValue) {
        guard let index = queued[session]?.firstIndex(where: { $0.prompt.id == id }),
            let waiting = queued[session]?.remove(at: index)
        else { return (409, Self.refusal("not_queued", "This message does not wait any more.")) }
        promptReceipts[session, default: [:]][id] = (waiting.prompt.text, .withdrawn)
        if releasesHold || queued[session]?.isEmpty == true { heldQueues.remove(session) }
        queueChanged(session)
        if releasesHold { startNext(in: session) }
        return (200, [:])
    }

    private func startNext(in session: String) {
        guard turns[session] == nil, !heldQueues.contains(session), let next = queued[session]?.first else { return }
        // It may have waited since the session asked for each step.
        if talks[session]?.summary.mode == .fix, !next.isSigned {
            heldQueues.insert(session)
            queueChanged(session)
            return
        }
        _ = queued[session]?.removeFirst()
        queueChanged(session)
        start(next.prompt, in: session)
    }

    private func start(_ prompt: NewPrompt, in session: String) {
        promptReceipts[session, default: [:]][prompt.id] = (prompt.text, .started)
        if talks[session]?.summary.title == nil { talks[session]?.summary.title = String(prompt.text.prefix(60)) }
        append(.prompt, ["prompt": [["type": "text", "text": .string(prompt.text)]], "_meta": ["monad.sh/promptId": .string(prompt.id)]], to: session)
        talks[session]?.summary.state = .running
        announce(session)
        turns[session] = Task {
            for step in script(prompt.text) {
                if Task.isCancelled { break }
                await play(step, in: session, isPast: false)
            }
            end(session, wasCancelled: Task.isCancelled)
        }
    }

    private func end(_ session: String, wasCancelled: Bool) {
        turns[session] = nil
        append(.turnEnded, ["stopReason": wasCancelled ? "cancelled" : "end_turn"], to: session)
        // The end of its last turn does not open a closed session again.
        if talks[session]?.summary.state != .closed { talks[session]?.summary.state = .idle }
        startNext(in: session)
        if turns[session] == nil { announce(session) }
    }

    private func cancel(_ session: String) {
        if queued[session]?.isEmpty == false, heldQueues.insert(session).inserted { queueChanged(session) }
        turns[session]?.cancel()
        for question in questions where question.sessionId == session { settle(question.key, yes: nil, by: "computer") }
    }

    private func update(_ update: [String: JSONValue], _ session: String) { append(.update, ["update": .object(update)], to: session) }

    private func play(_ step: Step, in session: String, isPast: Bool) async {
        let call = "call-\(seq)"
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
        func finish(_ status: String, _ output: String?) {
            var fields: [String: JSONValue] = ["sessionUpdate": "tool_call_update", "toolCallId": .string(call), "status": .string(status)]
            if let output { fields["content"] = [["type": "content", "content": ["type": "text", "text": .string("```console\n\(output)\n```")]]] }
            update(fields, session)
        }
        switch step {
        case .think(let text):
            update(["sessionUpdate": "agent_thought_chunk", "messageId": .string(call), "content": ["type": "text", "text": .string(text)]], session)
            await pause(4)
        case .say(let text):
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
            append(.permissionRequested, ["toolCall": .object(fields), "options": [["optionId": "y", "name": "Yes", "kind": "allow_once"], ["optionId": "n", "name": "No", "kind": "reject_once"]]], to: session)
            var card: [String: JSONValue] = ["title": .string(title), "kind": .string(kind), "folder": .string("~/code/\(talks[session]?.summary.project?.name ?? "chat")"), "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]]
            card["command"] = command.map(JSONValue.string)
            card["reason"] = purpose.map(JSONValue.string)
            if let change { card["changes"] = [["path": .string(change.path), "old": change.old.map(JSONValue.string) ?? .null, "new": .string(change.new)]] }
            let question = Question(
                key: call, sessionId: session, sessionTitle: talks[session]?.summary.title, seq: seq, askedAt: tick(),
                card: String(decoding: (try? JSONEncoder().encode(JSONValue.object(card))) ?? Data(), as: UTF8.self), nonce: nonce(for: call))
            questions.append(question)
            talks[session]?.summary.state = .waiting
            talks[session]?.summary.openQuestions = 1
            announce(session)
            tell(frame("question", value(question)))
            if isPast { return }
            let isAllowed = await withCheckedContinuation { answers[call] = $0 }
            if isAllowed { await pause(6) }
            finish(isAllowed ? "completed" : "failed", isAllowed ? output : nil)
        case .plan(let entries):
            update(["sessionUpdate": "plan", "entries": .array(entries.map { ["content": .string($0.0), "status": .string($0.1)] })], session)
        }
    }

    private func settle(_ key: String, yes: Bool?, by: String?, device: String? = nil) {
        guard let index = questions.firstIndex(where: { $0.key == key }) else { return }
        let question = questions.remove(at: index)
        settled[key] = (by, device)
        let outcome: JSONValue = yes.map { ["outcome": "selected", "optionId": $0 ? "y" : "n"] } ?? ["outcome": "cancelled"]
        // The log has other words for it than the news.
        let name = by.map { $0 == "computer" ? "human" : $0 } ?? "agent"
        var answer: [String: JSONValue] = ["outcome": outcome, "toolCallId": .string(key), "by": .string(name), "requestSeq": .integer(question.seq)]
        if namesDevices, let device { answer["deviceId"] = .string(device) }
        append(.permissionResolved, .object(answer), to: question.sessionId)
        talks[question.sessionId]?.summary.state = .running
        talks[question.sessionId]?.summary.openQuestions = 0
        tell(frame("question-settled", ["key": .string(key), "by": by.map(JSONValue.string) ?? .null]))
        announce(question.sessionId)
        answers.removeValue(forKey: key)?.resume(returning: yes == true)
    }
}
#endif
