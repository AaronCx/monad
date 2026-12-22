import Foundation

/// Brings one request to the computer, and sends it again where the computer says that this is safe (decision record 0014, "The refusals
/// of the proof"). What an answer means is up to `MachineClient`.
struct Courier: Sendable, KeptFromLogs {
    /// What may happen when the request already ran and nobody heard of it. Each route says so. There is no answer that fits all of
    /// them, so nothing stands here when a route does not.
    enum IfItRan: Sendable {
        /// It changes nothing there, so it goes out again, and nobody has to look what became of it.
        case nothing
        /// Running twice is the same as running once: it ends in the same, or it has an id that the computer knows again.
        case again
        /// The person looks first. Only a door that was opened again is no reason to ask the person.
        case never
    }

    let line: ProvenLine
    /// Shared with everybody who asks the same computer.
    let door: Door
    /// Throws when nothing may go out any more, because the pairing ended or the question was answered. Asked before every attempt. Its
    /// reason is given back only while nothing can have run. With true when something can have: a question can be answered by that then.
    var check: @Sendable (_ isRepeat: Bool) async throws(MachineFailure) -> Void = { _ in }
    /// Called with true right before an attempt goes out, and with false when the computer said that nothing ran of all that went out so
    /// far. The question for the door is none of it.
    var onSending: @Sendable (_ isOut: Bool) async -> Void = { _ in }

    /// Gives the opened body of a good answer, empty where it has none. Body and approval are the same in every attempt, to the byte, and
    /// everything else is new.
    func send(_ method: String, _ target: String, body: Data?, approval: Approval?, ifItRan: IfItRan) async throws(MachineFailure) -> Data {
        if let body { try Self.check(body: body, method, target) }
        let isNewPairing = method == "POST" && target == "/app/v1/pair"
        if method != "GET" || target != Self.machine { try await askForDoor() }
        var tries = Tries(ifItRan)
        while true {
            let reply = try await tries.next(for: self) { door throws(MachineFailure) in
                .answer(try await line.attempt(method, target, body: body, approval: approval, door: isNewPairing ? ProofForm.noDoor : door))
            }
            if case .answer(let proven) = reply { return proven.body }
        }
    }

    /// One connection of a stream, for a `ReconnectingStream`. Asking for one changes nothing, so it goes out again wherever that is of use.
    /// Every attempt is made when somebody waits for what comes after its `.sent`. A refusal is thrown as a `MachineFailure`, and a line that
    /// broke as what the carrier says of it.
    func open(_ target: String) -> AsyncThrowingStream<StreamPart, any Error> {
        let opening = Opening(self, target)
        return AsyncThrowingStream { try await opening.next() }
    }

    private actor Opening {
        private let courier: Courier
        private let target: String
        private var tries = Tries(.nothing)
        private var isSent = false
        private var stream: ProvenStream?

        init(_ courier: Courier, _ target: String) { (self.courier, self.target) = (courier, target) }

        func next() async throws -> StreamPart? {
            if let stream { return try await stream.next() }
            guard isSent else {
                try await courier.askForDoor()
                isSent = true
                return .sent
            }
            var tries = tries
            let reply = try await tries.next(for: courier) { [courier, target] door throws(MachineFailure) in try await courier.line.open(target, door: door) }
            self.tries = tries
            guard case .stream(let opened) = reply else { return .sent }
            stream = opened
            return try await opened.next()
        }
    }

    private static let machine = "/app/v1/machine"

    /// A pairing has its door from its first answer, and may ask nothing else.
    private func askForDoor() async throws(MachineFailure) {
        guard door.known == nil, case .device = line.identity.subject else { return }
        var asking = self
        asking.onSending = { _ in }
        _ = try await asking.send("GET", Self.machine, body: nil, approval: nil, ifItRan: .nothing)
    }

    /// The attempts of one call, and what the computer said to them.
    private struct Tries {
        let ifItRan: IfItRan
        var isRead: Bool { ifItRan == .nothing }
        /// The door that `door_changed` named to this call, and the one that another call had heard of by then.
        private var (told, other): (String?, String?) = (nil, nil)
        /// One repeat, one new door, and that other one: four attempts at most.
        private var isRepeated = false

        init(_ ifItRan: IfItRan) { self.ifItRan = ifItRan }

        /// Makes one attempt. Gives what came of it, and nil when the computer said that another one has to follow.
        mutating func next(
            for courier: Courier, _ attempt: (_ door: String) async throws(MachineFailure) -> ProvenLine.Reply
        ) async throws(MachineFailure) -> ProvenLine.Reply? {
            let known: String?
            let reply: ProvenLine.Reply
            do {
                try await courier.check(isRepeated)
                await courier.onSending(true)
                known = courier.door.known
                reply = try await attempt(told ?? known ?? ProofForm.noDoor)
            } catch {
                // Whatever kept this attempt here says nothing of the one before it, which may have run. A caller that ended the pairing
                // or the question knows that by itself.
                throw isRepeated && !isRead && !error.mayHaveRun ? Courier.notSure : error
            }
            guard case .answer(let proven) = reply else { return reply }
            // It is another one after `door_changed`, and after a request that named none.
            if proven.door != known { courier.door.learn(proven.door, insteadOf: known) }
            guard let refusal = proven.refusal else { return reply }
            switch refusal.code {
            case "door_changed":
                // This attempt did not run, so it is repeated whatever it does, at the door that the answer names. When that one is closed
                // too, monadd starts again and again. Unless another call had heard of the one that is open now: then the answer before
                // this one was only late.
                // The same bytes can have run at the door before all the same, when somebody passed them on twice and monadd started again
                // in between. The contract accepts that for every route, or the person would be asked after each start of monadd. It does
                // little: a message has its id, an approval is good once, and a cancel finds no turn from before that start.
                if !isRepeated { await courier.onSending(false) }
                if told == nil {
                    other = courier.door.known
                } else if proven.door == other {
                    other = nil
                } else {
                    throw .noMonadd
                }
                told = proven.door
            case "request_repeated",
                "clock_differs" where proven.age > Courier.heldUp:
                if isRepeated || ifItRan == .never { throw isRead ? Courier.unanswered : Courier.notSure }
                isRepeated = true
            default:
                if isRepeated, !isRead, Courier.isAboutTheTry.contains(refusal.code) { throw Courier.notSure }
                // The first one ran with this approval, and its answer is lost. Whoever hears this code asks the person for another approval,
                // and nobody pressed anything again.
                if isRepeated, refusal.code == "nonce_refused" { throw Courier.unanswered }
                throw refusal.message.map { .refused(status: proven.status, code: refusal.code, message: $0) }
                    ?? .wordless(proven.status, code: refusal.code)
            }
            return nil
        }
    }

    /// After this long it is not the clock of the phone that is wrong: the request was under way, and somebody can have kept it.
    private static let heldUp = Duration.seconds(30)

    /// These say why a second try did not run. The first one may have. `nonce_refused` even says that it did: the computer takes an
    /// approval once.
    private static let isAboutTheTry: Set<String> = [
        "clock_differs", "too_many_requests", "login_refused", "seal_refused", "nonce_refused", "too_many_cancels",
    ]

    /// The words are not the computer's, who only knows that it had this number before.
    private static let notSure = MachineFailure.refused(
        status: 409, code: "request_repeated", message: "It is not certain that this arrived. Look at the session before you do it again.")

    /// For what changes nothing that somebody would have to look at. The computer is there, but its answers get lost on the way.
    private static let unanswered = MachineFailure.unreachable(URLError(.networkConnectionLost).localizedDescription)

    // MARK: How much

    /// In bytes, before the seal. The computer refuses more without a signature, so the phone would not know who said it.
    static func largestBody(_ method: String, _ target: String) -> Int {
        let path = target.split(separator: "/").dropFirst(2)
        guard method == "POST", let first = path.first else { return 64 << 10 }
        switch (first, path.count, path.dropFirst(2).first) {
        case ("sessions", 1, _), ("sessions", 3, "prompt"), ("sessions", 4, "permissions"): return 2 << 20
        case ("mixed", 3, "preview"): return 300_000
        default: return 64 << 10
        }
    }

    static func check(body: Data, _ method: String, _ target: String) throws(MachineFailure) {
        if body.count > largestBody(method, target) { throw tooLarge }
    }

    /// monadd counts as JavaScript does.
    static func check(query: String) throws(MachineFailure) {
        if query.utf16.count > 4096 { throw tooLarge }
    }

    private static let tooLarge = MachineFailure.refused(status: 0, code: "body_too_large", message: "This is too long to send.")
}
