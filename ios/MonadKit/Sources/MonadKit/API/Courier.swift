import Foundation

/// Brings one request to the computer, and sends it again where the computer says that this is safe (decision record 0014, "The refusals
/// of the proof"). What an answer means is up to `MachineClient`.
struct Courier: Sendable, KeptFromLogs {
    /// What may happen when the request already ran and nobody heard of it. Each route says so. There is no answer that fits all of
    /// them, so nothing stands here when a route does not.
    enum IfItRan: Sendable {
        /// Running twice is the same as running once: it changes nothing, or it has an id that the computer knows again.
        case again
        /// The person looks first. Only a door that was opened again is no reason to ask the person.
        case never
    }

    let line: ProvenLine
    /// Shared with everybody who asks the same computer.
    let door: Door
    /// Throws when nothing may go out any more, because the pairing ended or the question was answered. Asked before every attempt. Its
    /// reason is given back only while nothing can have run.
    var check: @Sendable () async throws(MachineFailure) -> Void = {}

    /// Gives the opened body of a good answer, empty where it has none. Body and approval are the same in every attempt, to the byte, and
    /// everything else is new.
    func send(_ method: String, _ target: String, body: Data?, approval: Approval?, ifItRan: IfItRan) async throws(MachineFailure) -> Data {
        guard body?.count ?? 0 <= Self.largestBody(method, target) else { throw Self.tooLarge }
        let isNewPairing = method == "POST" && target == "/app/v1/pair"
        let asksForDoor = method == "GET" && target == "/app/v1/machine"
        // A pairing has its door from its first answer, and may ask nothing else.
        if door.known == nil, !asksForDoor, case .device = line.identity.subject {
            _ = try await send("GET", "/app/v1/machine", body: nil, approval: nil, ifItRan: .again)
        }
        // The door that `door_changed` named to this call, and the one that another call had heard of by then.
        var (told, other): (String?, String?) = (nil, nil)
        // One repeat, one new door, and that other one: four attempts at most.
        var isRepeated = false
        while true {
            let known: String?
            let proven: ProvenLine.Proven
            do {
                try await check()
                known = door.known
                proven = try await line.attempt(
                    method, target, body: body, approval: approval, door: isNewPairing ? ProofForm.noDoor : told ?? known ?? ProofForm.noDoor)
            } catch {
                // Whatever kept this attempt here says nothing of the one before it, which may have run. A caller that ended the pairing
                // or the question knows that by itself.
                throw isRepeated && method != "GET" && !error.mayHaveRun ? Self.notSure : error
            }
            // It is another one after `door_changed`, and after a request that named none.
            if proven.door != known { door.learn(proven.door, insteadOf: known) }
            guard let refusal = proven.refusal else { return proven.body }
            switch refusal.code {
            case "door_changed":
                // This attempt did not run, so it is repeated whatever it does, at the door that the answer names. When that one is closed
                // too, monadd starts again and again. Unless another call had heard of the one that is open now: then the answer before
                // this one was only late.
                // The same bytes can have run at the door before all the same, when somebody passed them on twice and monadd started again
                // in between. The contract accepts that for every route, or the person would be asked after each start of monadd. It does
                // little: a message has its id, an approval is good once, and a cancel finds no turn from before that start.
                if told == nil {
                    other = door.known
                } else if proven.door == other {
                    other = nil
                } else {
                    throw .noMonadd
                }
                told = proven.door
            case "request_repeated",
                "clock_differs" where proven.age > Self.heldUp:
                if isRepeated || ifItRan == .never { throw method == "GET" ? Self.unanswered : Self.notSure }
                isRepeated = true
            default:
                if isRepeated, method != "GET", Self.isAboutTheTry.contains(refusal.code) { throw Self.notSure }
                throw refusal.message.map { .refused(status: proven.status, code: refusal.code, message: $0) }
                    ?? .wordless(proven.status, code: refusal.code)
            }
        }
    }

    /// After this long it is not the clock of the phone that is wrong: the request was under way, and somebody can have kept it.
    private static let heldUp = Duration.seconds(30)

    /// These say why a second try did not run. The first one may have. `nonce_refused` even says that it did: the computer takes an
    /// approval once.
    private static let isAboutTheTry: Set<String> = ["clock_differs", "too_many_requests", "login_refused", "seal_refused", "nonce_refused"]

    /// The words are not the computer's, who only knows that it had this number before.
    private static let notSure = MachineFailure.refused(
        status: 409, code: "request_repeated", message: "It is not certain that this arrived. Look at the session before you do it again.")

    /// For a GET, which changes nothing that somebody would have to look at. The computer is there, but its answers get lost on the way.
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

    /// monadd counts as JavaScript does.
    static func check(query: String) throws(MachineFailure) {
        if query.utf16.count > 4096 { throw tooLarge }
    }

    private static let tooLarge = MachineFailure.refused(status: 0, code: "body_too_large", message: "This is too long to send.")
}
