import CryptoKit
import Foundation
import Synchronization

/// Why something did not work, in terms the screens can act on.
public enum MachineFailure: Error, Hashable, Sendable {
    /// No connection: Tailscale is off, the computer is off, or monadd is not running (`noMonadd`).
    case unreachable(String)
    /// The computer refused this pairing. A different Tailscale login can also cause this.
    case unpaired
    /// monadd said no, with its code and its words.
    case refused(status: Int, code: String, message: String)
    /// An answer that this version cannot read.
    case unreadable(String)
    /// The person did not confirm, or the key is gone because the enrolled fingerprints changed.
    case unsigned(String)

    /// Tailscale answers on the computer, and nothing behind it does: monadd is not running, or does not listen now. It can
    /// be there again at any moment, as with a computer that is off, but the person has something else to look at.
    public static let noMonadd = MachineFailure.unreachable("monadd does not answer behind Tailscale.")

    /// monadd's word for a signature that does not hold. Nearly always its number was used, or is older than a minute.
    static let signatureInvalid = "signature_invalid"

    /// Trying again gives the same answer.
    public var isFinal: Bool {
        switch self {
        case .unpaired: true
        case .refused(_, Self.signatureInvalid, _): false
        case .refused(let status, _, _): (400..<500).contains(status) && status != 408 && status != 429
        case .unreachable, .unreadable, .unsigned: false
        }
    }

    /// From an answer that is no success.
    static func refusal(_ status: Int, _ body: Data) -> MachineFailure {
        struct Refusal: Decodable {
            struct Details: Decodable { var code: String; var message: String }
            var error: Details
        }
        let details = (try? JSONDecoder().decode(Refusal.self, from: body))?.error
        // Only monadd can say that this phone is not paired, and only with this word.
        if status == 401, details?.code == "unauthorized" { return .unpaired }
        // And it says why with every status. Without that, these are of Tailscale, which found nobody to ask.
        if details == nil, (502...504).contains(status) { return .noMonadd }
        return .refused(
            status: status, code: details?.code ?? "http_\(status)",
            message: details?.message ?? HTTPURLResponse.localizedString(forStatusCode: status))
    }
}

/// What a phone is to one machine after pairing.
public struct Credentials: Codable, Hashable, Sendable {
    public var machineId: String
    public var address: String
    public var deviceId: String
    public var token: String

    public init(machineId: String, address: String, deviceId: String, token: String) {
        self.machineId = machineId
        self.address = address
        self.deviceId = deviceId
        self.token = token
    }
}

extension Credentials: CustomStringConvertible, CustomReflectable {
    /// Without the token, so that no message and no log has it by accident.
    public var description: String { "Credentials(machine \(machineId), device \(deviceId))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": machineId, "address": address, "deviceId": deviceId]) }
}

/// Numbers that a signature was made for. monadd takes each once.
private final class UsedNonces: Sendable {
    private let all = Mutex<Set<String>>([])

    /// False when it was used before.
    func use(_ nonce: String) -> Bool { all.withLock { $0.insert(nonce).inserted } }
}

/// A prepared mixed turn. Present its destination and outgoing message before asking the person to send it.
public struct MixedPreview: Sendable, CustomStringConvertible, CustomReflectable {
    public struct Outgoing: Codable, Sendable {
        public let role: String
        public let instruction: String
        public let selectedContext: String?

        public var shownRole: String { Exact.shown(role) }
        public var shownInstruction: String { Exact.shown(instruction) }
        public var shownContext: String? { selectedContext.map(Exact.shown) }
    }

    public let destination: MixedDestination
    public let outgoing: Outgoing
    public let shareTurn: Int64?
    public let expiresInMs: Int
    public let sessionId: String
    fileprivate let machineId: String
    fileprivate let deviceId: String
    fileprivate let previewSha256: String
    fileprivate final class Capability: Sendable {
        let value: Mutex<String?>
        init(_ value: String) { self.value = Mutex(value) }
    }

    fileprivate let confirmation: Capability

    fileprivate struct Wire: Codable {
        let destination: MixedDestination
        let outgoing: Outgoing
        let shareTurn: Int64?
        let expiresInMs: Int
        let confirmation: String

        /// A confirmation must never approve a field this version did not understand or show.
        static func read(_ data: Data, for turn: MixedTurn) throws(MachineFailure) -> Wire {
            let decoder = JSONDecoder()
            guard data.count <= 300_000,
                let wire = try? decoder.decode(Self.self, from: data),
                let received = try? decoder.decode(JSONValue.self, from: data),
                JSONText.keptAllFields(data, decoded: received),
                let known = try? decoder.decode(JSONValue.self, from: JSONEncoder().encode(wire)),
                received == known, UUID(uuidString: wire.confirmation) != nil,
                (1...300_000).contains(wire.expiresInMs),
                wire.destination.name.utf8.elementsEqual(turn.destination.utf8),
                wire.outgoing.role.utf8.elementsEqual(turn.role.utf8),
                wire.outgoing.instruction.utf8.elementsEqual(turn.text.utf8),
                wire.matches(turn.context)
            else { throw .unreadable("Invalid mixed turn preview.") }
            return wire
        }

        private func matches(_ context: MixedTurn.Context?) -> Bool {
            switch context {
            case nil: shareTurn == nil && outgoing.selectedContext == nil
            case .excerpt(let excerpt): shareTurn == nil && outgoing.selectedContext?.utf8.elementsEqual(excerpt.utf8) == true
            case .answer(let turn): shareTurn == turn && (1...24_000).contains(outgoing.selectedContext?.utf16.count ?? 0)
            }
        }
    }

    fileprivate init(_ wire: Wire, digest: String, sessionId: String, machineId: String, deviceId: String) {
        destination = wire.destination
        outgoing = wire.outgoing
        shareTurn = wire.shareTurn
        expiresInMs = wire.expiresInMs
        self.sessionId = sessionId
        self.machineId = machineId
        self.deviceId = deviceId
        previewSha256 = digest
        confirmation = Capability(wire.confirmation)
    }

    /// Checks the destination from the catalog and, when sharing a turn, the selected answer shown on the phone.
    public func matches(destination: MixedDestination, selectedAnswer: String?) -> Bool {
        guard self.destination.matches(destination) else { return false }
        guard shareTurn != nil else { return selectedAnswer == nil }
        guard let selectedAnswer, let selectedContext = outgoing.selectedContext else { return false }
        return selectedContext.utf8.elementsEqual(selectedAnswer.utf8)
    }

    public var description: String { "MixedPreview" }
    public var customMirror: Mirror { Mirror(self, children: ["sessionId": sessionId]) }
}

/// One machine's app API. Requests that start something or allow something are signed by the phone's key.
public struct MachineClient: Sendable, CustomStringConvertible, CustomReflectable {
    public let machineId: String
    private let base: URL
    /// What the computer calls this phone in its log. A name can belong to several.
    public let deviceId: String
    private let token: String
    private let key: any DeviceKey
    private let transport: any Transport
    private let used = UsedNonces()
    private var stillPaired: (@MainActor @Sendable () -> Bool)?
    private var onRefusal: (@MainActor @Sendable () -> Void)?
    private var stillPending: (@MainActor @Sendable () -> Bool)?
    private var stillReviewed: (@MainActor @Sendable () -> Bool)?
    /// Set for a message, a start and a removal, which can go on without the phone. What the computer says of it counts also
    /// when the pairing was refused meanwhile, because it answers this very one.
    private var readsReceipt = false
    /// Called right before a signed request itself goes out. The one for its number was sent before, and starts nothing.
    private var onSending: (@MainActor @Sendable () -> Void)?

    /// Without the token.
    public var description: String { "MachineClient(\(machineId))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": machineId, "base": base]) }

    /// Nil when the address is not one that a token may go to.
    public init?(_ credentials: Credentials, key: any DeviceKey, transport: any Transport) {
        guard let address = MachineAddress(credentials.address) else { return nil }
        machineId = credentials.machineId
        base = address.url
        deviceId = credentials.deviceId
        token = credentials.token
        self.key = key
        self.transport = transport
    }

    /// A view can outlive the pairing that opened it, even during a biometric prompt.
    /// Narrow this copy only. A caller cannot remove a check already attached to the client.
    public func whilePaired(
        onRefusal: (@MainActor @Sendable () -> Void)? = nil, _ current: @escaping @MainActor @Sendable () -> Bool
    ) -> Self {
        var copy = self
        let previous = stillPaired
        copy.stillPaired = { current() && (previous?() ?? true) }
        if let onRefusal {
            let previousRefusal = self.onRefusal
            // A narrower caller (such as a cancelled search) can discard data, but cannot
            // suppress an actual refusal of the underlying pairing.
            let installed = copy.stillPaired
            copy.onRefusal = {
                previousRefusal?()
                if installed?() == true { onRefusal() }
            }
        }
        return copy
    }

    /// Only an actual refusal from this pairing can invalidate it. A stale view also throws
    /// "unpaired" locally, but must never invalidate a pairing the person has since restored.
    private func refuse(_ status: Int, _ body: Data) async throws(MachineFailure) -> Never {
        let failure = MachineFailure.refusal(status, body)
        if failure == .unpaired { await onRefusal?() }
        if !readsReceipt { try await checkPairing() }
        throw failure
    }

    private func checkPairing(sending: Bool = false) async throws(MachineFailure) {
        guard stillPaired != nil || stillPending != nil || stillReviewed != nil else { return }
        let failure = await MainActor.run { () -> MachineFailure? in
            if stillPaired?() == false { return .unpaired }
            // The answer itself may settle the question before its receipt arrives.
            if sending, stillPending?() == false {
                return .refused(status: 0, code: "card_changed", message: "This question changed or does not wait any more.")
            }
            if sending, stillReviewed?() == false { return .unsigned("Review the outgoing message again.") }
            return nil
        }
        if let failure { throw failure }
    }

    // MARK: Reading

    public func machine() async throws(MachineFailure) -> MachineInfo {
        let info: MachineInfo = try await get("machine")
        // A certificate says which name answered, and this which machine: an address can move to another one.
        guard info.id == machineId else { throw .unpaired }
        return info
    }

    public func projects() async throws(MachineFailure) -> [Project] {
        struct List: Decodable { var projects: [Project] }
        let list: List = try await get("projects")
        return list.projects
    }

    public func sessions(after cursor: String? = nil, limit: Int = 50) async throws(MachineFailure) -> SessionPage {
        try await get("sessions", ["cursor": cursor, "limit": String(limit)])
    }

    /// One session, also one that is on no page that was loaded.
    public func session(_ id: String) async throws(MachineFailure) -> SessionSummary {
        try await get("sessions/\(segment(id))")
    }

    /// The messages waiting to run in this session, in the machine's queue order.
    public func queue(in session: String, signatures: Bool) async throws(MachineFailure) -> WaitingQueue {
        guard UUID(uuidString: session) != nil else { throw .unreadable("Invalid waiting queue session.") }
        do {
            let wire: JSONValue = try await get("sessions/\(segment(session))/queue", ["signatures": signatures ? "true" : nil])
            return try WaitingQueue.read(wire, session: session, signatures: signatures)
        } catch .refused(let status, _, _) {
            throw .refused(status: status, code: "http_\(status)", message: HTTPURLResponse.localizedString(forStatusCode: status))
        } catch .unreachable {
            throw .unreachable("Could not load the waiting queue.")
        } catch .unreadable {
            throw .unreadable("Invalid waiting queue response.")
        }
    }

    /// The events before a number, or the newest ones without one. At least `limit` of them, if there are as many,
    /// because a page starts where a turn does.
    public func events(of session: String, before seq: Int64? = nil, limit: Int = 300) async throws(MachineFailure) -> EventPage {
        try await get("sessions/\(segment(session))/events", ["before": seq.map { String($0) } ?? "end", "limit": String(limit)])
    }

    public func questions() async throws(MachineFailure) -> QuestionList {
        try await get("permissions")
    }

    public func options(of session: String) async throws(MachineFailure) -> SessionOptions {
        try await get("sessions/\(segment(session))/options")
    }

    public func search(_ query: String, limit: Int = 30) async throws(MachineFailure) -> [SearchHit] {
        struct List: Decodable { var hits: [SearchHit] }
        let list: List = try await get("search", ["q": query, "limit": String(limit)])
        return list.hits
    }

    /// Days as "2026-12-16", both included.
    public func usage(from: String, to: String) async throws(MachineFailure) -> Usage {
        try await get("usage", ["from": from, "to": to])
    }

    public func limits() async throws(MachineFailure) -> Limits {
        try await get("limits")
    }

    public func changes(of session: String) async throws(MachineFailure) -> ChangeList {
        try await get("sessions/\(segment(session))/changes")
    }

    /// Both sides of one file. `refused` with "changes_moved" when the list has changed since: get it again.
    public func contents(of index: Int, in list: ChangeList, of session: String) async throws(MachineFailure) -> FileContents {
        try await get("sessions/\(segment(session))/changes/\(index)", ["version": list.version])
    }

    // MARK: Writing

    /// Without a call of `onSending` nothing can have started, whatever went wrong.
    public func start(
        _ session: NewSession, onSending: (@MainActor @Sendable () -> Void)? = nil
    ) async throws(MachineFailure) -> SessionSummary {
        var scoped = self
        scoped.readsReceipt = true
        scoped.onSending = onSending
        return try await scoped.signed("POST", "sessions", session, reason: "Start a session")
    }

    /// `isSigned` for a session in fix mode, where a message alone can change files.
    public func send(_ prompt: NewPrompt, to session: String, isSigned: Bool) async throws(MachineFailure) -> PromptReceipt {
        let path = "sessions/\(segment(session))/prompt"
        var scoped = self
        scoped.readsReceipt = true
        return isSigned
            ? try await scoped.signed("POST", path, prompt, reason: "Send to a session that changes files by itself")
            : try await scoped.plain("POST", path, prompt)
    }

    public func cancel(_ session: String) async throws(MachineFailure) {
        let _: Empty = try await plain("POST", "sessions/\(segment(session))/cancel", Empty())
    }

    public func close(_ session: String) async throws(MachineFailure) {
        let _: Empty = try await plain("POST", "sessions/\(segment(session))/close", Empty())
    }

    public func withdraw(prompt id: String, from session: String) async throws(MachineFailure) {
        let _: Empty = try await plain("DELETE", "sessions/\(segment(session))/queue/\(segment(id))", nil as Empty?)
    }

    public func rename(_ session: String, to title: String?) async throws(MachineFailure) -> SessionSummary {
        try await plain("PATCH", "sessions/\(segment(session))", ["title": title.map(JSONValue.string) ?? .null])
    }

    public func mark(_ session: String, pinned: Bool? = nil, archived: Bool? = nil) async throws(MachineFailure) -> SessionSummary {
        var change: [String: JSONValue] = [:]
        change["pinned"] = pinned.map(JSONValue.bool)
        change["archived"] = archived.map(JSONValue.bool)
        return try await plain("PATCH", "sessions/\(segment(session))", change)
    }

    public func choose(model: String?, effort: String?, in session: String) async throws(MachineFailure) -> SessionOptions {
        struct Choice: Encodable { var model: String?; var effort: String? }
        return try await plain("PUT", "sessions/\(segment(session))/options", Choice(model: model, effort: effort))
    }

    /// Answers a question with one of the choices of its card. "Always" is for the computer, so it is refused here already.
    /// `machine` is its name, for the person who confirms.
    public func answer(
        _ question: Question, with choice: QuestionCard.Choice, note: String? = nil, machine: String? = nil,
        ifPending: (@MainActor @Sendable () -> Bool)? = nil
    ) async throws(MachineFailure) -> AnswerReceipt {
        guard choice.kind == .allowOnce || choice.kind == .rejectOnce else {
            throw .refused(status: 0, code: "always_refused", message: "Only the computer can allow or deny something for good.")
        }
        // Read again from what is signed, so that no screen can offer more than the card does.
        guard let card = try? question.readCard(), choice == (choice.kind == .allowOnce ? card.allowOnce : card.reject) else {
            throw .refused(status: 0, code: "needs_computer", message: "This question needs the computer.")
        }
        let isYes = choice.kind == .allowOnce
        let answer = Answer(choiceId: choice.id, cardSha256: SHA256.hex(Data(question.card.utf8)), note: isYes ? nil : note)
        var scoped = self
        scoped.stillPending = ifPending
        return try await scoped.signed(
            "POST", "sessions/\(segment(question.sessionId))/permissions/\(segment(question.key))", answer, nonce: question.nonce,
            reason: Self.reason(isYes, card, machine))
    }

    /// What the phone asks to confirm says what it is about, in case the card is not the one that the person thinks.
    static func reason(_ isYes: Bool, _ card: QuestionCard, _ machine: String?) -> String {
        // It has one line. With a space for a line feed, a second command would be a part of the first, or of its comment. Here
        // a blank has no sign of its own, so at the end of a line, where nobody sees it, it is written out.
        let subject = Exact.lines(card.command ?? card.changes?.first?.path ?? card.title).map { line in
            let blanks = line.utf8.reversed().prefix { $0 == 0x20 }.count
            return Exact.item(String(line.unicodeScalars.dropLast(blanks))) + String(repeating: #"\u{20}"#, count: blanks)
        }.joined(separator: #"\u{A}"#)
        let others = card.changedFiles - (card.command == nil ? 1 : 0)
        let more = others > 0 ? " and \(others) \(card.command == nil ? "more" : "changed") \(others == 1 ? "file" : "files")" : ""
        return "\(isYes ? "Allow once" : "Deny")\(machine.map { " on \($0)" } ?? ""): \(Exact.quoted(cut(subject)))\(more)"
    }

    /// Not within a character that is written out: the half of one reads as other letters.
    private static func cut(_ subject: String) -> String {
        guard subject.count > 90 else { return subject }
        let end = subject.index(subject.startIndex, offsetBy: 90)
        // One can begin with the last two of them.
        if let open = subject.prefix(92).range(of: #"\u{"#, options: [.backwards, .literal])?.lowerBound,
            open < end, !subject.unicodeScalars[open..<end].contains("}") { return subject[..<open] + "..." }
        return subject[..<end] + "..."
    }

    /// Forgets this phone on the machine. Not signed: a phone whose key is void must still be able to leave.
    public func removeThisDevice() async throws(MachineFailure) {
        var scoped = self
        scoped.readsReceipt = true
        let _: Empty = try await scoped.plain("DELETE", "device", nil as Empty?)
    }

    // MARK: Mixed sessions

    public func mixedDestinations() async throws(MachineFailure) -> [MixedDestination] {
        struct List: Decodable { let destinations: [MixedDestination] }
        let list: List = try await get("mixed/destinations")
        return list.destinations
    }

    public func mixedSessionPage(before cursor: String? = nil) async throws(MachineFailure) -> MixedSessionPage {
        try await get("mixed", ["before": cursor])
    }

    public func mixedSessions() async throws(MachineFailure) -> [MixedSessionSummary] {
        try await mixedSessionPage().sessions
    }

    public func mixedEvents(in session: String, before seq: Int64? = nil) async throws(MachineFailure) -> MixedEventPage {
        try await get("mixed/\(segment(session))", ["before": seq.map(String.init)])
    }

    public func mixedEvents(in session: String, after seq: Int64) async throws(MachineFailure) -> MixedEventPage {
        try await get("mixed/\(segment(session))", ["after": String(seq)])
    }

    public func startMixedSession(projectId: String? = nil) async throws(MachineFailure) -> String {
        struct Start: Encodable { let projectId: String? }
        struct Created: Decodable {
            let id: String
            let projectId: String?
        }
        let reason = projectId.map { "Start a mixed session for project \(Self.mixedReasonLabel($0))" } ?? "Start a mixed session"
        var scoped = self
        scoped.readsReceipt = true
        let created: Created = try await scoped.signed("POST", "mixed", Start(projectId: projectId), reason: reason)
        guard created.projectId == projectId else {
            throw .unreadable("The computer did not confirm the mixed session's project.")
        }
        return created.id
    }

    public func previewMixedTurn(_ turn: MixedTurn, in session: String) async throws(MachineFailure) -> MixedPreview {
        let data = try await signedData(
            "POST", "mixed/\(segment(session))/preview", turn, reason: "Prepare a mixed turn preview")
        let wire = try MixedPreview.Wire.read(data, for: turn)
        return MixedPreview(wire, digest: SHA256.hex(data), sessionId: session, machineId: machineId, deviceId: deviceId)
    }

    /// Call only after presenting the preview and receiving an explicit send action. If delivery is uncertain,
    /// read the session with `mixedEvents(in:before:)` to catch up before taking any further action.
    public func confirmMixedTurn(
        _ preview: MixedPreview, ifCurrent: (@MainActor @Sendable () -> Bool)? = nil
    ) async throws(MachineFailure) -> MixedPromptReceipt {
        guard preview.machineId == machineId, preview.deviceId == deviceId else {
            throw .unsigned("The mixed preview belongs to another pairing.")
        }
        guard let confirmation = preview.confirmation.value.withLock({ value in
            let confirmation = value
            value = nil
            return confirmation
        }) else {
            throw .unsigned("This mixed preview has already been used.")
        }
        let route = preview.destination
        let name = Self.mixedReasonLabel(route.name)
        let backend = Self.mixedReasonLabel(route.backend)
        let model = Self.mixedReasonLabel(route.model)
        let scope = route.configuredScope.map { ", configured \($0.kind.rawValue) \(Self.mixedReasonLabel($0.label))" } ?? ""
        var scoped = self
        scoped.readsReceipt = true
        scoped.stillReviewed = ifCurrent
        return try await scoped.signed(
            "POST", "mixed/\(segment(preview.sessionId))/confirm", ["confirmation": confirmation, "previewSha256": preview.previewSha256],
            reason: "Send mixed turn to \(name) (\(route.transport.rawValue), \(backend) / \(model)\(scope))")
    }

    private static func mixedReasonLabel(_ label: String) -> String {
        Exact.shown(label.replacingOccurrences(of: "\n", with: "\\u{A}").replacingOccurrences(of: "\t", with: "\\u{9}"))
    }

    public func cancelMixedTurn(promptSeq: Int64, in session: String) async throws(MachineFailure) {
        let _: Empty = try await signed(
            "POST", "mixed/\(segment(session))/cancel", ["promptSeq": promptSeq], reason: "Cancel a mixed turn")
    }

    // MARK: Streams

    /// Opens an event stream for a ReconnectingStream. `lastId` is where the last one got to.
    public func openEvents(of session: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error> {
        try await open("sessions/\(segment(session))/events", ["after": String(seq)])
    }

    public func openMachineStream() async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error> {
        try await open("stream")
    }

    // MARK: How

    struct Empty: Codable {}

    private struct Challenge: Decodable { var nonce: String }

    private func segment(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.intersection(.init(charactersIn: "\0"..."\u{7F}")).union(["-", "_"])) ?? ""
    }

    func request(_ method: String, _ path: String, _ query: KeyValuePairs<String, String?> = [:], body: Data? = nil) -> URLRequest {
        var parts = URLComponents()
        parts.percentEncodedPath = "/app/v1/\(path)"
        let items = query.compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
        if !items.isEmpty {
            parts.queryItems = items
            // URLComponents leaves "+" alone in a query, and a server reads it as a space.
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacing("+", with: "%2B")
        }
        // Both parts are made of characters that a URL can hold.
        var request = URLRequest(url: parts.url(relativeTo: base)!.absoluteURL, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func get<T: Decodable>(_ path: String, _ query: KeyValuePairs<String, String?> = [:]) async throws(MachineFailure) -> T {
        try read(try await reply(to: request("GET", path, query)))
    }

    private func plain<T: Decodable>(_ method: String, _ path: String, _ body: (some Encodable)?) async throws(MachineFailure) -> T {
        try read(try await reply(to: request(method, path, body: try encode(body))))
    }

    private func signed<T: Decodable>(
        _ method: String, _ path: String, _ body: (some Encodable)?, nonce known: String? = nil, reason: String
    ) async throws(MachineFailure) -> T {
        try read(try await signedData(method, path, body, nonce: known, reason: reason))
    }

    private func signedData(
        _ method: String, _ path: String, _ body: (some Encodable)?, nonce known: String? = nil, reason: String
    ) async throws(MachineFailure) -> Data {
        // A number that came with a question can be used up or too old by now. Then the person is asked once more, over a
        // new one.
        if let known, used.use(known) {
            do {
                return try await signedData(method, path, body, with: known, reason: reason)
            } catch .refused(_, MachineFailure.signatureInvalid, _) {}
        }
        let challenge: Challenge = try await plain("POST", "challenge", nil as Empty?)
        return try await signedData(method, path, body, with: challenge.nonce, reason: reason)
    }

    private func signedData(
        _ method: String, _ path: String, _ body: (some Encodable)?, with nonce: String, reason: String
    ) async throws(MachineFailure) -> Data {
        var request = request(method, path, body: try encode(body))
        let url = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)
        let target = (url?.percentEncodedPath ?? "") + (url?.percentEncodedQuery.map { "?\($0)" } ?? "")
        let fields = SignedRequestFields(
            method: method, target: target, machineId: machineId, subjectId: deviceId, nonce: nonce, body: request.httpBody ?? Data())
        try await checkPairing(sending: true)
        do {
            request.setValue(try await key.sign(fields, reason: reason), forHTTPHeaderField: "Monad-Signature")
        } catch {
            throw .unsigned(error.localizedDescription)
        }
        request.setValue(nonce, forHTTPHeaderField: "Monad-Nonce")
        await onSending?()
        return try await reply(to: request)
    }

    private func open(_ path: String, _ query: KeyValuePairs<String, String?> = [:]) async throws(MachineFailure) -> AsyncThrowingStream<Data, any Error> {
        try await checkPairing()
        var request = request("GET", path, query)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        // monadd gives a sign of life every 15 seconds.
        request.timeoutInterval = 60
        let head: HTTPURLResponse
        let body: AsyncThrowingStream<Data, any Error>
        do {
            (head, body) = try await transport.open(request)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        guard head.statusCode == 200 else {
            var said = Data()
            do {
                for try await chunk in body {
                    said.append(chunk)
                    if said.count > 64 * 1024 { break }
                }
            } catch {}
            try await refuse(head.statusCode, said)
        }
        try await checkPairing()
        guard head.mimeType == "text/event-stream" else { throw .unreadable("not an event stream") }
        return body
    }

    private func reply(to request: URLRequest) async throws(MachineFailure) -> Data {
        try await checkPairing(sending: true)
        let data: Data
        let head: HTTPURLResponse
        do {
            (data, head) = try await transport.send(request)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        guard (200..<300).contains(head.statusCode) else { try await refuse(head.statusCode, data) }
        if !readsReceipt { try await checkPairing() }
        return data
    }

    private func encode(_ body: (some Encodable)?) throws(MachineFailure) -> Data? {
        guard let body else { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        do {
            return try encoder.encode(body)
        } catch {
            throw .unreadable(String(describing: error))
        }
    }

    private func read<T: Decodable>(_ data: Data) throws(MachineFailure) -> T {
        do {
            return try JSONText.read(T.self, from: T.self == Empty.self ? Data("{}".utf8) : data)
        } catch {
            throw .unreadable(String(describing: error))
        }
    }
}
