#if DEBUG
import CryptoKit
import Foundation

/// A computer that is not there: it answers the routes of the app API as monadd does, with made-up sessions, and checks
/// tokens, numbers and signatures like it. For tests, for pictures, and for looking at the app without a computer.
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
    private var seq: Int64 = 0
    private var clock: Int64 = 0
    private var mixed: FakeMixed?

    private var devices: [String: (token: String, key: Data, name: String)] = [:]
    /// Numbers that nobody used yet, and the question that one came with, or "".
    private var nonces: [String: String] = [:]
    private var pairing: (id: String, secret: Data, key: Data?, isConfirmed: Bool)?

    private var watchers: [UUID: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
    private var readers: [UUID: (session: String, out: AsyncThrowingStream<Data, any Error>.Continuation)] = [:]
    /// The streams were told that these are archived. What one of them does later is not told there.
    private var gone: Set<String> = []

    /// How long it takes for a word. Tests have no time.
    public var pace: Duration
    private let keepalive: Duration
    public var script: @Sendable (String) -> [Step]
    public private(set) var isReachable = true
    /// Method and path of everything that was asked.
    public private(set) var requests: [String] = []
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
    }

    // MARK: What a test or a picture does with it

    public func set(isReachable: Bool) {
        self.isReachable = isReachable
        if !isReachable { hangUp() }
    }

    /// Ends every stream, as when the network goes away for a moment.
    public func hangUp() {
        for out in watchers.values { out.finish(throwing: URLError(.networkConnectionLost)) }
        for reader in readers.values { reader.out.finish(throwing: URLError(.networkConnectionLost)) }
        (watchers, readers) = ([:], [:])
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
    public func say(_ name: String, _ fields: JSONValue) {
        for out in watchers.values { out.yield(frame(name, fields)) }
    }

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
        for out in watchers.values { out.yield(frame("question", value(questions[index]))) }
    }

    /// `monad device pair`.
    public func openPairing() -> String {
        let secret = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        let id = UUID().uuidString.lowercased()
        pairing = (id, secret, nil, false)
        let place = address.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(["-", ".", "_"])) ?? ""
        return "monad-pair://v1?u=\(place)&p=\(id)&s=\(Base64URL.encode(secret))&m=\(self.id)"
    }

    /// What the person types on the computer. False when they are not the digits of the phone that asked.
    public func type(digits: String) -> Bool {
        guard let now = pairing, let key = now.key, digits == PairingLink.digits(secret: now.secret, publicKey: key) else { return false }
        pairing?.isConfirmed = true
        return true
    }

    /// A phone that is paired already.
    public func device(named name: String, key: any DeviceKey) -> Credentials {
        let device = UUID().uuidString.lowercased()
        let token = "mnd_\(device)_" + Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        devices[device] = (token, key.publicKey, name)
        return Credentials(machineId: id, address: address, deviceId: device, token: token)
    }

    public func revokeAll() {
        for device in devices.keys { mixed?.revoke(device) }
        devices = [:]
        hangUp()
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
        for out in watchers.values { out.yield(frame("question", value(question))) }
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

    private static let backends: [JSONValue] = [
        ["id": "claude-acp", "name": "Claude", "state": "ready", "models": [["id": "opus", "name": "Opus 5.5", "efforts": ["medium", "high"]], ["id": "sonnet", "name": "Sonnet 5.5", "efforts": ["medium", "high"]]]],
        ["id": "native:qwen", "name": "On this computer", "state": "ready", "models": [["id": "qwen", "name": "Qwen3.8 27B"]]],
    ]

    // MARK: Transport

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if !isReachable { throw URLError(.cannotConnectToHost) }
        let path = request.url!.path(percentEncoded: true).dropFirst("/app/v1/".count).split(separator: "/").map { $0.removingPercentEncoding ?? "" }
        let (status, body) = answer(request, at: path)
        let data = try JSONEncoder().encode(body)
        if status == 200, request.httpMethod == "POST", path.count == 3, path[0] == "mixed", path[2] == "preview",
            let confirmation = body["confirmation"]?.string
        {
            mixed?.seal(confirmation, in: path[1], response: data)
        }
        if let held, request.url?.path().hasSuffix(held.path) == true { await withCheckedContinuation { self.held?.go.append($0) } }
        return (data, head(request, status, "application/json"))
    }

    public func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        if !isReachable { throw URLError(.cannotConnectToHost) }
        let path = request.url!.path().dropFirst("/app/v1/".count).split(separator: "/").map(String.init)
        requests.append("\(request.httpMethod ?? "") /\(path.joined(separator: "/"))")
        guard device(of: request) != nil else {
            let body = try JSONEncoder().encode(Self.refusal("unauthorized", "This device is not paired with this computer."))
            return (head(request, 401, "application/json"), AsyncThrowingStream { $0.yield(body); $0.finish() })
        }
        if path.first == "mixed" {
            let body = try JSONEncoder().encode(Self.refusal("not_found", "There is nothing here."))
            return (head(request, 404, "application/json"), AsyncThrowingStream { $0.yield(body); $0.finish() })
        }
        let (stream, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        let key = UUID()
        // As monadd does. Without a sign of life the phone takes a quiet stream for a dead one after 45 seconds, and opens it anew.
        let alive = Task { [keepalive] in
            while (try? await Task.sleep(for: keepalive)) != nil { out.yield(Data(": keepalive\n\n".utf8)) }
        }
        out.onTermination = { _ in
            alive.cancel()
            Task { await self.left(key) }
        }
        if path == ["stream"] {
            if watchers.isEmpty { gone = [] }
            watchers[key] = out
            out.yield(frame("hello", ["machineId": .string(id)]))
            for session in order where queued[session]?.isEmpty == false { out.yield(queueNews(session)) }
        } else {
            let session = path.count > 1 ? path[1] : ""
            let after = Int64(query(request)["after"] ?? "") ?? 0
            readers[key] = (session, out)
            for event in talks[session]?.log ?? [] where event.seq > after { out.yield(frame(event)) }
        }
        return (head(request, 200, "text/event-stream"), stream)
    }

    private func left(_ key: UUID) { (watchers[key], readers[key]) = (nil, nil) }

    private func head(_ request: URLRequest, _ status: Int, _ type: String) -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": type])!
    }

    private func query(_ request: URLRequest) -> [String: String] {
        let items = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(items.map { ($0.name, $0.value ?? "") }) { $1 }
    }

    private func frame(_ name: String, _ data: JSONValue, id: Int64? = nil) -> Data {
        let text = String(decoding: (try? JSONEncoder().encode(data)) ?? Data(), as: UTF8.self)
        return Data("\(id.map { "id: \($0)\n" } ?? "")event: \(name)\ndata: \(text)\n\n".utf8)
    }

    private func frame(_ event: LogEvent) -> Data { frame("event", value(event), id: event.seq) }

    private func value(_ body: some Encodable) -> JSONValue {
        (try? JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(body))) ?? .null
    }

    // MARK: Who asks

    static func refusal(_ code: String, _ message: String) -> JSONValue { ["error": ["code": .string(code), "message": .string(message)]] }

    private func device(of request: URLRequest) -> String? {
        let token = request.value(forHTTPHeaderField: "Authorization")?.dropFirst("Bearer ".count)
        return devices.first { $0.value.token == token.map(String.init) }?.key
    }

    /// As monadd does it: the number first, which is used up by looking, and then the signature over what arrived. Nil when both
    /// are good. An answer takes a number that came with its question, and no other. That one signs nothing else.
    private func refusal(of request: URLRequest, by subject: String, with key: Data, answering question: String = "") -> (Int, JSONValue)? {
        let nonce = request.value(forHTTPHeaderField: "Monad-Nonce") ?? ""
        let isFresh = nonces.removeValue(forKey: nonce) == question
        if isSigned(request, by: subject, with: key, nonce) {
            if isFresh { return nil }
            if !question.isEmpty { return (401, Self.refusal("nonce_refused", "That took too long, or was sent before. Look at the question again and answer once more.")) }
        }
        return (401, Self.refusal("signature_invalid", "The request's signature is not valid."))
    }

    private func isSigned(_ request: URLRequest, by subject: String, with key: Data, _ nonce: String) -> Bool {
        guard let signature = request.value(forHTTPHeaderField: "Monad-Signature").flatMap(Base64URL.decode),
            let parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)
        else { return false }
        let target = parts.percentEncodedPath + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")
        let fields = SignedRequestFields(
            method: request.httpMethod ?? "", target: target, machineId: id, subjectId: subject, nonce: nonce, body: request.httpBody ?? Data())
        guard let text = fields.text, let known = try? P256.Signing.PublicKey(x963Representation: key),
            let proof = try? P256.Signing.ECDSASignature(rawRepresentation: signature)
        else { return false }
        return known.isValidSignature(proof, for: Data(text.utf8))
    }

    private func nonce(for question: String = "") -> String {
        let nonce = Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        nonces[nonce] = question
        return nonce
    }

    // MARK: Routes

    private func answer(_ request: URLRequest, at path: [String]) -> (Int, JSONValue) {
        let method = request.httpMethod ?? "GET"
        requests.append("\(method) /\(path.joined(separator: "/"))")
        let body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
        if path.first == "pair" { return pair(path, body, request) }
        guard let device = device(of: request), let key = devices[device]?.key else {
            return (401, Self.refusal("unauthorized", "This device is not paired with this computer."))
        }
        func signed(answering question: String = "", _ then: () -> (Int, JSONValue)) -> (Int, JSONValue) {
            refusal(of: request, by: device, with: key, answering: question) ?? then()
        }
        let nothing: (Int, JSONValue) = (404, Self.refusal("not_found", "There is nothing here."))
        if path.first == "mixed" {
            let route = Array(path.dropFirst())
            switch method {
            case "GET": return mixed?.read(route, query: query(request), device: device) ?? nothing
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
                    "backends": .array(Self.backends),
                ]
            )
        case ("GET", "projects", 1): return (200, ["projects": value(projects)])
        case ("GET", "permissions", 1):
            // Each list has new numbers. The older ones are still good.
            for index in questions.indices { questions[index].nonce = nonce(for: questions[index].key) }
            return (200, ["questions": value(questions)])
        case ("GET", "usage", 1): return (200, usage)
        case ("GET", "limits", 1): return (200, limits)
        case ("GET", "search", 1): return (200, ["hits": .array(search(query(request)["q"] ?? ""))])
        case ("DELETE", "device", 1):
            devices[device] = nil
            mixed?.revoke(device)
            return (200, [:])
        case ("GET", "sessions", 1):
            let sorted = order.compactMap { talks[$0]?.summary }.filter { !$0.archived }.sorted { ($0.lastActiveAt, $0.id) > ($1.lastActiveAt, $1.id) }
            let from = Int(query(request)["cursor"] ?? "") ?? 0
            let limit = Int(query(request)["limit"] ?? "") ?? 50
            let next: JSONValue = from + limit < sorted.count ? .string(String(from + limit)) : .null
            return (200, ["sessions": value(Array(sorted.dropFirst(from).prefix(limit))), "next": next])
        case ("POST", "sessions", 1):
            return signed {
                let project = projects.first { $0.id == body["projectId"]?.string }
                let model = body["model"]?.string
                let id = make(
                    title: nil, project: project?.name, backend: body["backend"]?.string ?? "", model: model, effort: body["effort"]?.string,
                    mode: .init(rawValue: body["mode"]?.string ?? "interactive"))
                start(NewPrompt(id: body["prompt"]?["id"]?.string ?? "", text: body["prompt"]?["text"]?.string ?? ""), in: id)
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
                let before = Int64(query(request)["before"] ?? "") ?? .max
                let limit = Int(query(request)["limit"] ?? "") ?? 300
                let known = talk.log.filter { $0.seq < before }
                var from = max(0, known.count - limit)
                while from > 0, known[from].kind != .prompt { from -= 1 }
                return (200, ["events": value(Array(known[from...])), "isFirst": .bool(from == 0), "startsInTurn": false])
            case ("GET", "queue", 3):
                guard queueCapabilities.contains("prompt-v1") else { return nothing }
                let fields = query(request)
                let includeSignatures = queueCapabilities.contains("queue-signatures-v1") && fields == ["signatures": "true"]
                guard fields.isEmpty || includeSignatures else { return (400, Self.refusal("invalid_request", "Unsupported queue query.")) }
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
                if talk.summary.mode == .fix { return signed { submit(prompt, in: id, isSigned: true) } }
                return submit(prompt, in: id, isSigned: false)
            case ("DELETE", "queue", 4):
                guard talk.summary.writable else { return (403, Self.refusal("not_writable", "A phone can read this session but not write to it.")) }
                return withdraw(path[3], from: id, releasesHold: talk.summary.mode != .fix)
            case ("POST", "cancel", 3):
                // In a closed one a turn can still run.
                guard talk.summary.writable || talk.summary.state == .closed else {
                    return (403, Self.refusal("not_writable", "A phone can read this session but not write to it."))
                }
                cancel(id)
                return (200, [:])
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
                let models = Self.backends.first { $0["id"]?.string == now.backend }?["models"]?.array ?? []
                let model = models.first { $0["id"]?.string == now.model } ?? models.first
                let effort = model?["efforts"] == nil ? JSONValue.null : .string(now.effort ?? "high")
                return (200, ["models": .array(models), "model": model?["id"] ?? .null, "effort": effort])
            case ("POST", "permissions", 4):
                return signed(answering: path[3]) {
                    guard let question = questions.first(where: { $0.key == path[3] && $0.sessionId == id }) else {
                        guard let last = settled[path[3]] else { return (410, Self.refusal("question_gone", "This question does not wait for an answer any more.")) }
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

    private func pair(_ path: [String], _ body: JSONValue, _ request: URLRequest) -> (Int, JSONValue) {
        guard let now = pairing, body["pairingId"]?.string == now.id else { return (403, Self.refusal("pairing_invalid", "This pairing code is not valid. Make a new one on the computer.")) }
        if path.count == 1 {
            guard body["secret"]?.string == Base64URL.encode(now.secret), let key = body["publicKey"]?.string.flatMap(Base64URL.decode) else {
                return (403, Self.refusal("pairing_invalid", "This pairing code is not valid. Make a new one on the computer."))
            }
            if let taken = now.key, taken != key { return (409, Self.refusal("pairing_used", "This pairing code was already used by another device.")) }
            pairing?.key = key
            return (200, ["status": "requested", "nonce": .string(nonce())])
        }
        guard let key = now.key else { return (401, Self.refusal("signature_invalid", "The request's signature is not valid.")) }
        if let refusal = refusal(of: request, by: now.id, with: key) { return refusal }
        guard now.isConfirmed else { return (200, ["status": "waiting", "nonce": .string(nonce())]) }
        let device = UUID().uuidString.lowercased()
        let token = "mnd_\(device)_" + Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        devices[device] = (token, key, "phone")
        pairing = nil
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
        for reader in readers.values where reader.session == session { reader.out.yield(frame(event)) }
    }

    private func announce(_ session: String) {
        guard let summary = talks[session]?.summary else { return }
        if summary.archived {
            guard gone.insert(session).inserted else { return }
            for out in watchers.values { out.yield(frame("session-gone", ["id": .string(session)])) }
        } else {
            gone.remove(session)
            for out in watchers.values { out.yield(frame("session", value(summary))) }
        }
    }

    /// What the stream of the machine says of a queue. The texts are only in the queue itself.
    private func queueNews(_ session: String) -> Data {
        frame("queue", [
            "sessionId": .string(session), "held": .bool(heldQueues.contains(session)),
            "prompts": .array((queued[session] ?? []).map { ["id": .string($0.prompt.id), "queuedAt": .string($0.queuedAt)] }),
        ])
    }

    private func queueChanged(_ session: String) {
        for out in watchers.values { out.yield(queueNews(session)) }
    }

    private func submit(_ prompt: NewPrompt, in session: String, isSigned: Bool) -> (Int, JSONValue) {
        if let receipt = promptReceipts[session]?[prompt.id] {
            guard receipt.text.utf8.elementsEqual(prompt.text.utf8) else {
                return (409, Self.refusal("prompt_id_reused", "This message id was already used for another text."))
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
            for out in watchers.values { out.yield(frame("question", value(question))) }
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
        for out in watchers.values { out.yield(frame("question-settled", ["key": .string(key), "by": by.map(JSONValue.string) ?? .null])) }
        announce(question.sessionId)
        answers.removeValue(forKey: key)?.resume(returning: yes == true)
    }
}
#endif
