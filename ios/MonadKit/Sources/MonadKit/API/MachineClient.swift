import CryptoKit
import Foundation
import Synchronization

/// What a phone and one machine are to each other after pairing.
public struct Credentials: Codable, Hashable, Sendable {
    public var machineId: String
    public var address: String
    public var deviceId: String
    public private(set) var proof: Proof

    /// With this each side shows who it is (decision record 0014, "Proof on both sides"). None of it goes over the wire.
    public struct Proof: Codable, Hashable, Sendable {
        /// The computer's two keys, from the code.
        public let signKey: String
        public let agreeKey: String
        /// The opening of its door that this phone heard of last.
        public let door: String
        /// The handle of the key that signs this phone's requests.
        public let requestKey: Data
    }

    public init(machineId: String, address: String, deviceId: String, proof: Proof) {
        (self.machineId, self.address, self.deviceId, self.proof) = (machineId, address, deviceId, proof)
    }

    public init(_ record: PairingRecord) {
        self.init(
            machineId: record.machineId, address: record.address, deviceId: record.deviceId,
            proof: Proof(signKey: record.signKey, agreeKey: record.agreeKey, door: record.door, requestKey: record.requestKey))
    }

    /// The same phone at the same computer, whose door was opened anew.
    public func with(door: String) -> Self {
        Self(
            machineId: machineId, address: address, deviceId: deviceId,
            proof: Proof(signKey: proof.signKey, agreeKey: proof.agreeKey, door: door, requestKey: proof.requestKey))
    }

    /// Which computer this is. Its id does not say it: that is in every link, and whoever changes one can put keys of his own beside it
    /// (decision record 0014, "Proof on both sides").
    public var computerKeys: String { "\(proof.signKey) \(proof.agreeKey)" }
    /// Its host in Tailscale when this phone was paired. Nil for a computer that had none then.
    public var tailnetHost: String? { ProofForm.host(of: address).flatMap { $0 == ProofForm.nowhereHost ? nil : $0 } }
    public func hasOtherKeys(than link: ProofLink) -> Bool { proof.signKey != link.signKey || proof.agreeKey != link.agreeKey }
}

extension Credentials: CustomStringConvertible, CustomReflectable {
    /// Without the keys and the handle, so that no message and no log has them by accident.
    public var description: String { "Credentials(machine \(machineId), device \(deviceId))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": machineId, "address": address, "deviceId": deviceId]) }
}

extension Credentials.Proof: CustomStringConvertible, CustomReflectable {
    public var description: String { "Proof" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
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

/// One machine's app API. Requests that start something or allow something are signed by the phone's key, after a finger.
public struct MachineClient: Sendable, CustomStringConvertible, CustomReflectable {
    public let machineId: String
    private let address: String
    /// What the computer calls this phone in its log. A name can belong to several.
    public let deviceId: String
    /// Both sides prove who they are, with every request and every answer.
    private let courier: Courier
    private let key: any DeviceKey
    private let used = UsedNonces()
    private var stillPaired: (@MainActor @Sendable () -> Bool)?
    /// Called with the failure that ends the pairing.
    private var onRefusal: (@MainActor @Sendable (MachineFailure) -> Void)?
    private var stillPending: (@MainActor @Sendable () -> Bool)?
    private var stillReviewed: (@MainActor @Sendable () -> Bool)?
    /// Whether the person has before them what the question of Face ID or Touch ID is about.
    private var mayAsk: (@MainActor @Sendable () -> Bool)?
    /// Set for a message, a start and a removal, which can go on without the phone. What the computer says of it counts also
    /// when the pairing was refused meanwhile, because it answers this very one.
    private var readsReceipt = false
    /// Called with true right before the request itself goes out, and with false when the computer said that it did not run and it goes out
    /// anew. The requests for a number and for a door start nothing, whatever becomes of them.
    private var onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)?

    public var description: String { "MachineClient(\(machineId))" }
    public var customMirror: Mirror { Mirror(self, children: ["machineId": machineId, "address": address]) }

    /// Nil when the address is not one that a request may go to. `requestKey` is the one that the credentials name. `onDoor` is that of
    /// `Door`: the credentials have the one that was known when they were saved.
    public init?(
        _ credentials: Credentials, key: any DeviceKey, requestKey: any RequestKey, transport: any Transport,
        onDoor: @escaping @Sendable (Door) -> Void = { _ in }
    ) {
        guard ProofForm.isAddress(credentials.address) else { return nil }
        machineId = credentials.machineId
        address = credentials.address
        deviceId = credentials.deviceId
        self.key = key
        let proof = credentials.proof
        let computer = KnownComputer(address: address, machineId: machineId, signKey: proof.signKey, agreeKey: proof.agreeKey)
        let identity = ProofIdentity(computer, .device(deviceId), requestKey: requestKey)
        courier = Courier(line: ProvenLine(identity: identity, transport: transport), door: Door(proof.door, onChange: onDoor))
    }

    /// A view can outlive the pairing that opened it, even during a biometric prompt.
    /// Narrow this copy only. A caller cannot remove a check already attached to the client.
    public func whilePaired(
        onRefusal: (@MainActor @Sendable (MachineFailure) -> Void)? = nil, _ current: @escaping @MainActor @Sendable () -> Bool
    ) -> Self {
        var copy = self
        let previous = stillPaired
        copy.stillPaired = { current() && (previous?() ?? true) }
        if let onRefusal {
            let previousRefusal = self.onRefusal
            // A narrower caller (such as a cancelled search) can discard data, but cannot
            // suppress an actual refusal of the underlying pairing.
            let installed = copy.stillPaired
            copy.onRefusal = { why in
                previousRefusal?(why)
                if installed?() == true { onRefusal(why) }
            }
        }
        return copy
    }

    private func checkPairing(sending: Bool = false) async throws(MachineFailure) {
        guard stillPaired != nil || stillPending != nil || stillReviewed != nil else { return }
        let failure = await MainActor.run { () -> MachineFailure? in
            if stillPaired?() == false { return .unpaired }
            // The answer itself may settle the question before its receipt arrives.
            if sending, stillPending?() == false {
                return Self.cardChanged
            }
            if sending, stillReviewed?() == false { return .notConfirmed("Review the outgoing message again.") }
            return nil
        }
        if let failure { throw failure }
    }

    // MARK: Reading

    public func machine() async throws(MachineFailure) -> MachineInfo {
        let info: MachineInfo = try await get(["machine"])
        // The proof of the answer says that it is this one.
        guard info.id == machineId else { throw .unreadable("another machine's id") }
        return info
    }

    public func projects() async throws(MachineFailure) -> [Project] {
        struct List: Decodable { var projects: [Project] }
        let list: List = try await get(["projects"])
        return list.projects
    }

    /// With where a phone may look, and where it was last.
    public func projectList() async throws(MachineFailure) -> ProjectList {
        try await get(["projects"])
    }

    /// The folders right in this one. `refused` with "project_unavailable" when a phone cannot use it, or something on the way to it, now.
    public func folders(in folder: FolderRef) async throws(MachineFailure) -> FolderLevel {
        // The names are in the body, because a target is not sealed.
        try await plain("POST", ["folders"], folder, ifItRan: .nothing)
    }

    public func sessions(after cursor: String? = nil, limit: Int = 50) async throws(MachineFailure) -> SessionPage {
        try await get(["sessions"], ["cursor": cursor, "limit": String(limit)])
    }

    /// One session, also one that is on no page that was loaded.
    public func session(_ id: String) async throws(MachineFailure) -> SessionSummary {
        try await get(["sessions", id])
    }

    /// The messages waiting to run in this session, in the machine's queue order.
    public func queue(in session: String, signatures: Bool) async throws(MachineFailure) -> WaitingQueue {
        try await readQueue(of: session, signatures: signatures).queue
    }

    /// One waiting message, whole, for whoever takes it back: a queue has only the beginning of each. Nil when it does not wait there. `files`: what the
    /// computer says of its text files. A message does not say which of its hashes are some.
    public func message(ofWaiting id: String, in session: String) async throws(MachineFailure) -> (prompt: NewPrompt, files: [String: KnownFile])? {
        let rows = try await readQueue(of: session, signatures: false).wire["prompts"]?.array
        guard let row = rows?.first(where: { $0["id"]?.string == id }), let text = row["text"]?.string else { return nil }
        // Without its photos and files it would be another message, so then it stays where it is, and so does one with a file of a kind that is not known here.
        let all = row["attachments"]?.array ?? []
        guard all.allSatisfy({ Picture.Kind($0["kind"]) != .other }) else { throw .unreadable("Invalid waiting queue response.") }
        let photos: [Attachment]? = try row["attachments"].map { list throws(MachineFailure) in try read(encode(list) ?? Data()) }
        let files = all.filter { Picture.Kind($0["kind"]) == .text }.compactMap { one in one["sha256"]?.string.map { ($0, KnownFile(size: one["size"]?.integer)) } }
        return (NewPrompt(id: id, text: text, attachments: photos ?? []), Dictionary(files) { first, _ in first })
    }

    private func readQueue(of session: String, signatures: Bool) async throws(MachineFailure) -> (queue: WaitingQueue, wire: JSONValue) {
        guard UUID(uuidString: session) != nil else { throw .unreadable("Invalid waiting queue session.") }
        do {
            let wire: JSONValue = try await get(["sessions", session, "queue"], ["signatures": signatures ? "true" : nil])
            return (try WaitingQueue.read(wire, session: session, signatures: signatures), wire)
        } catch .refused(let status, let code, _) {
            // The code says who answered and why. The words can have a message in them, and so can what has not the form of a code.
            let isCode = !code.isEmpty && code.utf8.allSatisfy { (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0) || $0 == UInt8(ascii: "_") }
            guard isCode else { throw .unreadable("Invalid waiting queue response.") }
            throw .wordless(status, code: code)
        } catch .unreachable {
            throw .unreachable("Could not load the waiting queue.")
        } catch .unreadable {
            throw .unreadable("Invalid waiting queue response.")
        }
    }

    /// The events before a number, or the newest ones without one. At least `limit` of them, if there are as many,
    /// because a page starts where a turn does.
    public func events(of session: String, before seq: Int64? = nil, limit: Int = 300) async throws(MachineFailure) -> EventPage {
        try await get(["sessions", session, "events"], ["before": seq.map { String($0) } ?? "end", "limit": String(limit)])
    }

    public func questions() async throws(MachineFailure) -> QuestionList {
        try await get(["permissions"])
    }

    /// The efforts of a model can come only after its first message there, so this is worth asking again when a turn is over.
    public func options(of session: String) async throws(MachineFailure) -> SessionOptions {
        try await get(["sessions", session, "options"])
    }

    public func search(_ query: String, limit: Int = 30) async throws(MachineFailure) -> [SearchHit] {
        struct List: Decodable { var hits: [SearchHit] }
        try Courier.check(query: query)
        // The words are in the body, because a target is not sealed.
        let words: JSONValue = ["q": .string(query), "limit": .integer(Int64(limit))]
        let list: List = try await plain("POST", ["search"], words, ifItRan: .nothing)
        return list.hits
    }

    /// Days as "2026-12-16", both included.
    public func usage(from: String, to: String) async throws(MachineFailure) -> Usage {
        try await get(["usage"], ["from": from, "to": to])
    }

    public func limits() async throws(MachineFailure) -> Limits {
        try await get(["limits"])
    }

    public func changes(of session: String) async throws(MachineFailure) -> ChangeList {
        try await get(["sessions", session, "changes"])
    }

    /// Both sides of one file. `refused` with "changes_moved" when the list has changed since: get it again.
    public func contents(of index: Int, in list: ChangeList, of session: String) async throws(MachineFailure) -> FileContents {
        try await get(["sessions", session, "changes", String(index)], ["version": list.version])
    }

    // MARK: Photos and text files

    /// Brings one to the computer. Nobody sees a change by it there, and the same bytes twice are one, so it may go out again.
    public func upload(_ one: any Attached) async throws(MachineFailure) {
        struct Kept: Decodable { var sha256: String }
        let kept: Kept = try read(try await ask("POST", target(["attachments"]), one.bytes, ifItRan: .nothing))
        guard kept.sha256 == one.sha256 else { throw .unreadable("the hash of another file") }
    }

    /// The bytes of a photo or a text file of a conversation, as they were sent. Whoever asks knows which of the two it is, and here it does not matter.
    /// `refused` with "not_found" when the computer does not have it any more.
    public func attachment(_ sha256: String) async throws(MachineFailure) -> Data {
        // The hash is in the body, because a target is not sealed.
        let bytes = try await ask("POST", target(["attachments", "read"]), encode(["sha256": sha256]), ifItRan: .nothing)
        guard SHA256.hex(bytes) == sha256 else { throw .unreadable("another file") }
        guard bytes.count <= Photo.most else { throw .unreadable("a file that is too large") }
        return bytes
    }

    // MARK: Writing

    /// `reason`: what the person confirms, with the folder and the computer. Unless the last call of `onSending` was with true, nothing can have
    /// started, whatever went wrong. `isOneTry`: the person is asked once. A number that is not good any more is then a refusal like any other,
    /// because what the person read counts for one signature. `mayAsk` as with a message. `word`: who is to say yes there. Any other than `ask` is in the
    /// address, so the signature counts for it alone, and there is one, as with a message.
    public func start(
        _ session: NewSession, word: SessionSummary.Permissions = .ask, reason: String = "Start a session", isOneTry: Bool = false, mayAsk: (@MainActor @Sendable () -> Bool)? = nil,
        onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)? = nil
    ) async throws(MachineFailure) -> SessionSummary {
        let isFree = try Self.isFree(word)
        var scoped = self
        scoped.readsReceipt = true
        scoped.mayAsk = mayAsk
        scoped.onSending = onSending
        return try await scoped.signed(
            "POST", ["sessions"], session, query: ["permissions": isFree ? word.rawValue : nil], nonce: isOneTry || isFree ? try await number() : nil, ifItRan: .again,
            reason: reason)
    }

    /// `reason`: what the phone asks to confirm where each message is signed. Nil: this one is not. `ifCurrent`: asked before the person confirms
    /// and before it goes out. With false it does not, and the failure is `notConfirmed`. `mayAsk`: asked right before each question, and not after
    /// it, because whoever confirmed can leave. With false nobody is asked, and the failure is `notAsked`. `onSending` as with a start.
    /// `word`: who said yes in the session when the person sent it. Any other than `ask` is in the address, so the signature counts for it alone, and
    /// there is one: a number that is not good any more can say that somebody had the session ask, and then the next one needs another tap.
    public func send(
        _ prompt: NewPrompt, to session: String, word: SessionSummary.Permissions = .ask, reason: String?, ifCurrent: (@MainActor @Sendable () -> Bool)? = nil,
        mayAsk: (@MainActor @Sendable () -> Bool)? = nil, onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)? = nil
    ) async throws(MachineFailure) -> PromptReceipt {
        let path = ["sessions", session, "prompt"]
        var scoped = self
        scoped.readsReceipt = true
        scoped.stillReviewed = ifCurrent
        scoped.mayAsk = mayAsk
        scoped.onSending = onSending
        let isFree = try Self.isFree(word)
        guard let reason else {
            if isFree { throw .refused(status: 0, code: "invalid_request", message: "This message has to be signed.") }
            return try await scoped.plain("POST", path, prompt, ifItRan: .again)
        }
        return try await scoped.signed(
            "POST", path, prompt, query: ["permissions": isFree ? word.rawValue : nil], nonce: isFree ? try await number() : nil, ifItRan: .again, reason: reason)
    }

    /// `turn`: the number that its message has in the log. Only that turn ends then, and a stop that comes again finds no other one.
    /// Gives the session as it is after it.
    @discardableResult
    public func cancel(_ session: String, turn: Int64? = nil) async throws(MachineFailure) -> SessionSummary {
        let path = ["sessions", session, "cancel"]
        guard let turn else { return try await plain("POST", path, Empty(), ifItRan: .never) }
        return try await plain("POST", path, ["promptSeq": turn], ifItRan: .again)
    }

    public func close(_ session: String) async throws(MachineFailure) {
        let _: Empty = try await plain("POST", ["sessions", session, "close"], Empty(), ifItRan: .again)
    }

    /// Has a session ask that does not. Any phone may, without a signature, and as often as it takes. `state` can still say that an answer runs which
    /// this stopped: only `permissions` says that it worked.
    public func askAgain(in session: String) async throws(MachineFailure) -> SessionSummary {
        try await plain("POST", ["sessions", session, "ask-again"], Empty(), ifItRan: .again)
    }

    /// Gives the queue as it is after it, when the others may have gone on already. Nil where the answer does not say it.
    @discardableResult
    public func withdraw(prompt id: String, from session: String) async throws(MachineFailure) -> WaitingQueue? {
        let answer = try await ask("DELETE", target(["sessions", session, "queue", id]), nil, ifItRan: .again)
        // The message is taken back, whatever can be read of it.
        guard let wire = try? JSONText.read(JSONValue.self, from: answer) else { return nil }
        return try? WaitingQueue.read(wire, session: session, signatures: false)
    }

    public func rename(_ session: String, to title: String?) async throws(MachineFailure) -> SessionSummary {
        try await plain("PATCH", ["sessions", session], ["title": title.map(JSONValue.string) ?? .null], ifItRan: .again)
    }

    public func mark(_ session: String, pinned: Bool? = nil, archived: Bool? = nil) async throws(MachineFailure) -> SessionSummary {
        var change: [String: JSONValue] = [:]
        change["pinned"] = pinned.map(JSONValue.bool)
        change["archived"] = archived.map(JSONValue.bool)
        return try await plain("PATCH", ["sessions", session], change, ifItRan: .again)
    }

    /// From the next message on. Show what the answer says and not what was asked for: an effort that the new model is not known to have is
    /// gone. Not signed, because it gives no new right.
    public func choose(model: String?, effort: String?, in session: String) async throws(MachineFailure) -> SessionOptions {
        // The same choice twice ends in the same, and the second one is no change there.
        try await plain("PUT", ["sessions", session, "options"], ChangeOptions(model: model, effort: effort), ifItRan: .again)
    }

    /// Who goes on with a chat where another AI has reached its limit, in this order. It is the one list of the computer, the same for every phone.
    public func nextAIs() async throws(MachineFailure) -> [NextAI] {
        let list: NextAIs = try await get(["next"])
        return list.entries
    }

    /// These stay, in this order, and every other one goes. With none the list is off. A phone puts nobody on it. `was`: the ids of the list that this was
    /// made from, in its order. Where the computer has another one by now nothing changes. Not signed, because it gives no new right.
    public func keep(nextAIs ids: [String], was: [String]) async throws(MachineFailure) -> [NextAI] {
        // A computer that has the wanted list already gives it, whatever `was` says: so a second try is no change there.
        let list: NextAIs = try await plain("PUT", ["next"], ["entries": ids, "was": was], ifItRan: .again)
        return list.entries
    }

    private struct NextAIs: Decodable { var entries: [NextAI] }

    /// The AI that the chat began with has it again from the next message on, whether its limit is over or not. Refused with "turn_running" while an
    /// answer runs. Where nobody stands in, it is no change.
    public func back(in session: String) async throws(MachineFailure) -> SessionSummary {
        try await plain("POST", ["sessions", session, "back"], Empty(), ifItRan: .again)
    }

    /// The same with a model of monad's own loop, by its whole id: of any provider that this chat is on or agreed to. For any other one, and where
    /// the name of one leads to the company itself by now, the failure `needsAgreement` and nothing is changed. The model that the chat has can be
    /// chosen too: that sends what waits for a choice.
    public func choose(backend: String, in session: String) async throws(MachineFailure) -> SessionOptions {
        try await plain("PUT", ["sessions", session, "options"], ChangeOptions.backend(backend), ifItRan: .again)
    }

    /// The chat goes on at this model, and its provider gets all of it. Only after a tap under `Provider.ask`, whole on screen, of this very entry.
    /// There is one signature: whatever comes back, the next one needs another tap. `machine` is the name of the computer, for the person who
    /// confirms. `mayAsk` as with a message, and `onSending` as with a start.
    public func agree(
        _ entry: MachineInfo.Backend, in session: String, machine: String, mayAsk: (@MainActor @Sendable () -> Bool)? = nil,
        onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)? = nil
    ) async throws(MachineFailure) -> SessionOptions {
        guard let provider = entry.provider, let agreement = Agreement(entry) else {
            throw .refused(status: 0, code: "agreement_needed", message: "The computer did not say who would get this chat.")
        }
        var scoped = self
        scoped.mayAsk = mayAsk
        scoped.onSending = onSending
        return try await scoped.signed(
            "POST", ["sessions", session, "provider"], agreement, nonce: try await number(), ifItRan: .again,
            reason: "Give this whole chat to \(Self.reasonLabel(provider.inWords(on: machine)))")
    }

    /// From here on not a person says yes in a session, but what `word` says: only between two answers, and only after a tap under the page that says
    /// what that means. There is one signature, for this word in this session. That a session is to ask again is `askAgain`, which needs none.
    public func choose(
        _ word: SessionSummary.Permissions, whoDecidesIn session: String, reason: String, mayAsk: (@MainActor @Sendable () -> Bool)? = nil,
        onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)? = nil
    ) async throws(MachineFailure) -> SessionSummary {
        guard try Self.isFree(word) else { throw Self.unknownWord }
        var scoped = self
        scoped.mayAsk = mayAsk
        scoped.onSending = onSending
        return try await scoped.signed(
            "POST", ["sessions", session, "asking"], Empty(), query: ["permissions": word.rawValue], nonce: try await number(), ifItRan: .again, reason: reason)
    }

    /// Whether something else than a person says yes. A word that this app does not know is never sent: nobody could have read what it means.
    private static func isFree(_ word: SessionSummary.Permissions) throws(MachineFailure) -> Bool {
        guard [.ask, .auto, .skip].contains(word) else { throw unknownWord }
        return word != .ask
    }
    private static let unknownWord = MachineFailure.refused(status: 0, code: "invalid_request", message: "This app does not know who would say yes then.")

    /// Answers a question with one of the choices of its card. "Always" is for the computer, so it is refused here already.
    /// `machine` is its name, for the person who confirms. `onSending` as with a start.
    public func answer(
        _ question: Question, with choice: QuestionCard.Choice, note: String? = nil, machine: String? = nil,
        ifPending: (@MainActor @Sendable () -> Bool)? = nil, onSending: (@MainActor @Sendable (_ isOut: Bool) -> Void)? = nil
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
        scoped.onSending = onSending
        return try await scoped.signed(
            "POST", ["sessions", question.sessionId, "permissions", question.key], answer, nonce: try await number(for: question),
            ifItRan: .again, reason: Self.reason(isYes, card, machine))
    }

    /// The one that came with the question, which is good once. Another one comes only with a new list of the questions, and only while the
    /// same card waits.
    private func number(for question: Question) async throws(MachineFailure) -> String? {
        if let nonce = question.nonce, used.use(nonce) { return nonce }
        let list = try await questions()
        let same = list.questions.first {
            $0.key == question.key && $0.sessionId == question.sessionId && $0.card.utf8.elementsEqual(question.card.utf8)
        }
        guard let nonce = same?.nonce, used.use(nonce) else {
            throw .refused(status: 0, code: "question_gone", message: "This question changed or does not wait any more.")
        }
        return nonce
    }

    private static let cardChanged = MachineFailure.refused(
        status: 0, code: "card_changed", message: "This question changed or does not wait any more.")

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
        return "\(isYes ? "Allow once" : "Deny")\(machine.map { " on \($0)" } ?? ""): \(Exact.quoted(Exact.cut(subject, to: Exact.roomInAQuestion)))\(more)"
    }

    /// Forgets this phone on the machine. Not signed: a phone whose key is void must still be able to leave.
    public func removeThisDevice() async throws(MachineFailure) {
        var scoped = self
        scoped.readsReceipt = true
        do {
            let _: Empty = try await scoped.plain("DELETE", ["device"], nil as Empty?, ifItRan: .again)
        } catch .removed {
            // An earlier try did it, or somebody at the computer.
        }
    }

    // MARK: Mixed sessions

    public func mixedDestinations() async throws(MachineFailure) -> [MixedDestination] {
        struct List: Decodable { let destinations: [MixedDestination] }
        let list: List = try await get(["mixed", "destinations"])
        return list.destinations
    }

    public func mixedSessionPage(before cursor: String? = nil) async throws(MachineFailure) -> MixedSessionPage {
        try await get(["mixed"], ["before": cursor])
    }

    public func mixedSessions() async throws(MachineFailure) -> [MixedSessionSummary] {
        try await mixedSessionPage().sessions
    }

    public func mixedEvents(in session: String, before seq: Int64? = nil) async throws(MachineFailure) -> MixedEventPage {
        try await get(["mixed", session], ["before": seq.map(String.init)])
    }

    public func mixedEvents(in session: String, after seq: Int64) async throws(MachineFailure) -> MixedEventPage {
        try await get(["mixed", session], ["after": String(seq)])
    }

    public func startMixedSession(projectId: String? = nil) async throws(MachineFailure) -> String {
        struct Start: Encodable { let projectId: String? }
        struct Created: Decodable {
            let id: String
            let projectId: String?
        }
        let reason = projectId.map { "Start a mixed session for project \(Self.reasonLabel($0))" } ?? "Start a mixed session"
        var scoped = self
        scoped.readsReceipt = true
        let created: Created = try await scoped.signed("POST", ["mixed"], Start(projectId: projectId), ifItRan: .again, reason: reason)
        guard created.projectId == projectId else {
            throw .unreadable("The computer did not confirm the mixed session's project.")
        }
        return created.id
    }

    public func previewMixedTurn(_ turn: MixedTurn, in session: String) async throws(MachineFailure) -> MixedPreview {
        let data = try await signedData(
            "POST", ["mixed", session, "preview"], turn, ifItRan: .nothing, reason: "Prepare a mixed turn preview")
        let wire = try MixedPreview.Wire.read(data, for: turn)
        return MixedPreview(wire, digest: SHA256.hex(data), sessionId: session, machineId: machineId, deviceId: deviceId)
    }

    /// Call only after presenting the preview and receiving an explicit send action. If delivery is uncertain,
    /// read the session with `mixedEvents(in:before:)` to catch up before taking any further action.
    public func confirmMixedTurn(
        _ preview: MixedPreview, ifCurrent: (@MainActor @Sendable () -> Bool)? = nil
    ) async throws(MachineFailure) -> MixedPromptReceipt {
        guard preview.machineId == machineId, preview.deviceId == deviceId else {
            throw .notConfirmed("The mixed preview belongs to another pairing.")
        }
        guard let confirmation = preview.confirmation.value.withLock({ value in
            let confirmation = value
            value = nil
            return confirmation
        }) else {
            throw .notConfirmed("This mixed preview has already been used.")
        }
        let route = preview.destination
        let name = Self.reasonLabel(route.name)
        let backend = Self.reasonLabel(route.backend)
        let model = Self.reasonLabel(route.model)
        let scope = route.configuredScope.map { ", configured \($0.kind.rawValue) \(Self.reasonLabel($0.label))" } ?? ""
        var scoped = self
        scoped.readsReceipt = true
        scoped.stillReviewed = ifCurrent
        return try await scoped.signed(
            "POST", ["mixed", preview.sessionId, "confirm"], ["confirmation": confirmation, "previewSha256": preview.previewSha256],
            ifItRan: .again, reason: "Send mixed turn to \(name) (\(route.transport.rawValue), \(backend) / \(model)\(scope))")
    }

    private static func reasonLabel(_ label: String) -> String {
        Exact.shown(label.replacingOccurrences(of: "\n", with: "\\u{A}").replacingOccurrences(of: "\t", with: "\\u{9}"))
    }

    public func cancelMixedTurn(promptSeq: Int64, in session: String) async throws(MachineFailure) {
        let _: Empty = try await signed(
            "POST", ["mixed", session, "cancel"], ["promptSeq": promptSeq], ifItRan: .again, reason: "Cancel a mixed turn")
    }

    // MARK: Streams

    /// Opens an event stream for a ReconnectingStream. `lastId` is where the last one got to.
    public func openEvents(of session: String, after seq: Int64) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
        try await open(["sessions", session, "events"], ["after": String(seq)])
    }

    public func openMachineStream() async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
        try await open(["stream"])
    }

    // MARK: How

    struct Empty: Codable {}

    private struct Challenge: Decodable { var nonce: String }

    /// Path and query as they are signed and sent.
    private func target(_ path: [String], _ query: KeyValuePairs<String, String?> = [:]) throws(MachineFailure) -> String {
        let pairs = query.compactMap { name, value in value.map { (name: name, value: $0) } }
        guard let target = ProofForm.target(["app", "v1"] + path, query: pairs) else {
            throw .refused(status: 0, code: "invalid_request", message: "This app made a request that cannot be sent.")
        }
        return target
    }

    private func get<T: Decodable>(_ path: [String], _ query: KeyValuePairs<String, String?> = [:]) async throws(MachineFailure) -> T {
        try read(try await ask("GET", target(path, query), nil, ifItRan: .nothing))
    }

    private func plain<T: Decodable>(
        _ method: String, _ path: [String], _ body: (some Encodable)?, ifItRan: Courier.IfItRan
    ) async throws(MachineFailure) -> T {
        try read(try await ask(method, target(path), encode(body), ifItRan: ifItRan))
    }

    private func signed<T: Decodable>(
        _ method: String, _ path: [String], _ body: some Encodable, query: KeyValuePairs<String, String?> = [:], nonce: String? = nil,
        ifItRan: Courier.IfItRan, reason: String
    ) async throws(MachineFailure) -> T {
        try read(try await signedData(method, path, body, query: query, nonce: nonce, ifItRan: ifItRan, reason: reason))
    }

    /// `known`: the number that came with a question, or of something that is signed once. All others are asked for here.
    private func signedData(
        _ method: String, _ path: [String], _ body: some Encodable, query: KeyValuePairs<String, String?> = [:], nonce known: String? = nil,
        ifItRan: Courier.IfItRan, reason: String
    ) async throws(MachineFailure) -> Data {
        let target = try target(path, query)
        let body = try encode(body) ?? Data()
        // Nobody should confirm what cannot go out.
        try Courier.check(body: body, method, target)
        func confirmed(_ nonce: String) async throws(MachineFailure) -> Data {
            let fields = SignedRequestFields(method: method, target: target, machineId: machineId, subjectId: deviceId, nonce: nonce, body: body)
            try await checkPairing(sending: true)
            if await mayAsk?() == false { throw .notAsked }
            let signature: String
            do { signature = try await key.sign(fields, reason: reason) } catch { throw .notConfirmed(error.localizedDescription) }
            return try await ask(method, target, body, approval: Approval(nonce: nonce, signature: signature), ifItRan: ifItRan)
        }
        // Whoever answers a question looks at it again when its number is not good any more.
        if let known { return try await confirmed(known) }
        do {
            return try await confirmed(number())
        } catch .refused(_, "nonce_refused", _) {
            // It took too long, or monadd was started again and forgot its numbers. The courier passes this on only when no earlier try can
            // have used the approval, so nothing ran, and the person can confirm the same once more.
            await onSending?(false)
            return try await confirmed(number())
        }
    }

    private func number() async throws(MachineFailure) -> String {
        var asking = self
        asking.onSending = nil
        let challenge: Challenge = try await asking.plain("POST", ["challenge"], nil as Empty?, ifItRan: .nothing)
        return challenge.nonce
    }

    private func open(_ path: [String], _ query: KeyValuePairs<String, String?> = [:]) async throws(MachineFailure) -> AsyncThrowingStream<StreamPart, any Error> {
        try await checkPairing()
        let parts = try checkedCourier.open(target(path, query))
        return AsyncThrowingStream { [self] in
            var reader = parts.makeAsyncIterator()
            do {
                let part = try await reader.next()
                if part == .proven { try await checkPairing() }
                return part
            } catch let failure as MachineFailure where failure.isRemoval {
                await onRefusal?(failure)
                throw failure
            }
        }
    }

    private var checkedCourier: Courier {
        var courier = courier
        // The first one may have settled the question itself, and then the second one hears what became of it.
        courier.check = { isRepeat async throws(MachineFailure) in try await checkPairing(sending: !isRepeat) }
        courier.onSending = { [onSending] isOut in await onSending?(isOut) }
        return courier
    }

    /// The body of a good answer.
    private func ask(
        _ method: String, _ target: String, _ body: Data?, approval: Approval? = nil, ifItRan: Courier.IfItRan
    ) async throws(MachineFailure) -> Data {
        let data: Data
        do {
            data = try await checkedCourier.send(method, target, body: body, approval: approval, ifItRan: ifItRan)
        } catch {
            // Whoever asked may be gone by now, and it is true all the same.
            if error.isRemoval { await onRefusal?(error) }
            if case .unreachable = error { throw error }
            if !readsReceipt { try await checkPairing() }
            throw error
        }
        if !readsReceipt { try await checkPairing() }
        return data
    }

    // MARK: Bodies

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
