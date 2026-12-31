import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// What stands between the phone and a computer. It writes down what goes out, and answers in the place of the computer or not.
private final class Between: Transport {
    typealias Reply = (Data, HTTPURLResponse)

    let machine: FakeMachine
    private let state = Mutex<(targets: [String], reply: @Sendable (FakeMachine, URLRequest) async throws -> Reply?)>(([], { _, _ in nil }))

    init(_ machine: FakeMachine) { self.machine = machine }

    /// "POST /app/v1/search", as it is in the address.
    var targets: [String] { state.withLock { $0.targets } }
    /// Nil is the computer's own answer.
    func set(_ reply: @escaping @Sendable (FakeMachine, URLRequest) async throws -> Reply?) { state.withLock { $0 = ([], reply) } }

    static func name(_ request: URLRequest) -> String {
        "\(request.httpMethod ?? "") \(request.url?.absoluteString.split(separator: "/", maxSplits: 3, omittingEmptySubsequences: false).last.map { "/\($0)" } ?? "")"
    }

    private func reply(_ request: URLRequest) async throws -> Reply? {
        let reply = state.withLock {
            $0.targets.append(Self.name(request))
            return $0.reply
        }
        return try await reply(machine, request)
    }

    func send(_ request: URLRequest) async throws -> Reply {
        if let reply = try await reply(request) { return reply }
        return try await machine.send(request)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        guard let (data, head) = try await reply(request) else { return try await machine.open(request) }
        return (head, AsyncThrowingStream { $0.yield(data); $0.finish() })
    }

    /// Of somebody who does not have the computer's key.
    static func stranger(_ request: URLRequest, _ status: Int, _ body: Data) -> Reply {
        (body, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!)
    }
}

/// Why a pairing ended, each time that it was said.
private final class Heard: Sendable {
    private let state = Mutex<[MachineFailure]>([])
    var all: [MachineFailure] { state.withLock { $0 } }
    func add(_ why: MachineFailure) { state.withLock { $0.append(why) } }
    func forget() { state.withLock { $0 = [] } }
}

/// Counts how often somebody is asked for a finger.
private final class CountedKey: DeviceKey {
    let key = SoftwareKey()
    private let count = Mutex(0)
    var asked: Int { count.withLock { $0 } }
    var kind: String { key.kind }
    var publicKey: Data { key.publicKey }

    func signature(for data: Data, reason: String) async throws -> Data {
        count.withLock { $0 += 1 }
        return try await key.signature(for: data, reason: reason)
    }
}

/// The client of a phone and a computer that prove to each other who they are, over the real bytes.
@Suite(.timeLimit(.minutes(1))) struct ProvenClientTests {
    private static let card: JSONValue = [
        "title": "x", "folder": "/w", "command": "ls", "kind": "execute",
        "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]],
    ]

    private struct Phone {
        let machine: FakeMachine
        let between: Between
        let key = CountedKey()
        let client: MachineClient
        let session: String

        init(mode: SessionSummary.Mode = .interactive, door: String? = nil) async throws {
            machine = FakeMachine(name: "Studio", mixedDemo: true)
            session = await machine.tell("a", mode: mode)
            between = Between(machine)
            var credentials = await machine.device(named: "Duo", key: key)
            if let door {
                let proof = credentials.proof
                credentials = Credentials(
                    machineId: credentials.machineId, address: credentials.address, deviceId: credentials.deviceId,
                    proof: .init(signKey: proof.signKey, agreeKey: proof.agreeKey, door: door, requestKey: proof.requestKey))
            }
            client = try #require(MachineClient(credentials, key: key, transport: between))
        }
    }

    private typealias Call = (name: String, make: (MachineClient) async throws -> Void)

    /// One call of each kind, with the names that they get in the address. `id` stands for a session, a message, a question and a cursor.
    private static func calls(_ id: String, _ question: Question, _ previews: [MixedPreview]) throws -> [Call] {
        let choice = try #require(question.readCard().reject)
        let turn = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft")
        let at = ProofForm.target([id]) ?? ""
        let name = at.dropFirst()
        let list = try JSONDecoder().decode(ChangeList.self, from: Data(#"{"version":"v 1","files":[]}"#.utf8))
        let previews = Mutex(previews)
        return [
            ("GET /machine", { _ = try await $0.machine() }),
            ("GET /projects", { _ = try await $0.projects() }),
            ("GET /sessions?cursor=\(name)&limit=50", { _ = try await $0.sessions(after: id) }),
            ("GET /sessions\(at)", { _ = try await $0.session(id) }),
            ("GET /sessions\(at)/events?before=end&limit=300", { _ = try await $0.events(of: id) }),
            ("GET /sessions\(at)/events?before=7&limit=20", { _ = try await $0.events(of: id, before: 7, limit: 20) }),
            ("GET /sessions/\(MachineClientTests.queueSession)/queue?signatures=true", {
                _ = try await $0.queue(in: MachineClientTests.queueSession, signatures: true)
            }),
            ("GET /permissions", { _ = try await $0.questions() }),
            ("GET /sessions\(at)/options", { _ = try await $0.options(of: id) }),
            ("POST /search", { _ = try await $0.search("words that nobody else reads") }),
            ("POST /attachments", { try await $0.upload(Photo(jpeg: Data("x".utf8))) }),
            ("POST /attachments/read", { _ = try await $0.attachment(id) }),
            ("GET /usage?from=2026-12-01&to=2026-12-02", { _ = try await $0.usage(from: "2026-12-01", to: "2026-12-02") }),
            ("GET /limits", { _ = try await $0.limits() }),
            ("GET /sessions\(at)/changes", { _ = try await $0.changes(of: id) }),
            ("GET /sessions\(at)/changes/3?version=v%201", { _ = try await $0.contents(of: 3, in: list, of: id) }),
            ("POST /sessions", { _ = try await $0.start(NewSession(projectId: nil, backend: "x", prompt: NewPrompt(text: "x"))) }),
            ("POST /sessions\(at)/prompt", { _ = try await $0.send(NewPrompt(text: "x"), to: id, reason: nil) }),
            ("POST /sessions\(at)/prompt", { _ = try await $0.send(NewPrompt(text: "x"), to: id, reason: "Send") }),
            ("POST /sessions\(at)/cancel", { try await $0.cancel(id) }),
            ("POST /sessions\(at)/cancel", { try await $0.cancel(id, turn: 7) }),
            ("POST /sessions\(at)/close", { try await $0.close(id) }),
            ("DELETE /sessions\(at)/queue\(at)", { try await $0.withdraw(prompt: id, from: id) }),
            ("PATCH /sessions\(at)", { _ = try await $0.rename(id, to: "b") }),
            ("PATCH /sessions\(at)", { _ = try await $0.mark(id, pinned: true) }),
            ("PUT /sessions\(at)/options", { _ = try await $0.choose(model: "opus", effort: nil, in: id) }),
            ("POST /sessions/s/permissions\(at)", { _ = try await $0.answer(question, with: choice) }),
            ("DELETE /device", { try await $0.removeThisDevice() }),
            ("GET /mixed/destinations", { _ = try await $0.mixedDestinations() }),
            ("GET /mixed?before=\(name)", { _ = try await $0.mixedSessionPage(before: id) }),
            ("GET /mixed\(at)?before=7", { _ = try await $0.mixedEvents(in: id, before: 7) }),
            ("GET /mixed\(at)?after=7", { _ = try await $0.mixedEvents(in: id, after: 7) }),
            ("POST /mixed", { _ = try await $0.startMixedSession() }),
            ("POST /mixed\(at)/preview", { _ = try await $0.previewMixedTurn(turn, in: id) }),
            ("POST /mixed/*/confirm", { _ = try await $0.confirmMixedTurn(try #require(previews.withLock { $0.popLast() })) }),
            ("POST /mixed\(at)/cancel", { try await $0.cancelMixedTurn(promptSeq: 7, in: id) }),
            ("GET /sessions\(at)/events?after=7", { for try await _ in try await $0.openEvents(of: id, after: 7) {} }),
            ("GET /stream", { for try await _ in try await $0.openMachineStream() {} }),
        ]
    }

    private static func question(_ key: String, _ nonce: String? = MachineClientTests.nonce) throws -> Question {
        Question(key: key, sessionId: "s", seq: 1, askedAt: "", card: String(decoding: try JSONEncoder().encode(card), as: UTF8.self), nonce: nonce)
    }

    private func previews(_ phone: Phone, _ count: Int) async throws -> [MixedPreview] {
        let mixed = try await phone.client.startMixedSession()
        var all: [MixedPreview] = []
        for _ in 0..<count {
            all.append(try await phone.client.previewMixedTurn(MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft"), in: mixed))
        }
        return all
    }

    // MARK: Who ends a pairing

    /// A removal takes the computer from this phone, so it has to come from the computer, and then it counts on whichever way it comes.
    /// monadd says 401 `unauthorized` without a signature to whoever has not shown who he is, and that says nothing of this phone.
    @Test(arguments: ["unauthorized", "device_revoked"], [false, true]) func nobodyButTheComputerCanRemoveThisPhone(
        word: String, hasNumbers: Bool
    ) async throws {
        let heard = Heard()
        let phone = try await Phone()
        let client = phone.client.whilePaired(onRefusal: { heard.add($0) }) { true }
        let words = Studio.refusal(word)
        // Each has a number of its own, so that no answer asks for a new list first.
        func calls(_ previews: [MixedPreview]) throws -> [Call] { try Self.calls("s", Self.question("q", ProofForm.random(32)), previews) }

        @Sendable func passes(_ request: URLRequest) -> Bool { hasNumbers && Between.name(request) == "POST /app/v1/challenge" }
        let some = try await previews(phone, 2)
        phone.between.set { passes($1) ? nil : Between.stranger($1, 401, words) }
        for call in try calls([some[0]]) {
            do {
                try await call.make(client)
                Issue.record("\(call.name) worked")
            } catch {
                #expect(error as? MachineFailure == .stranger(status: 401), "\(call.name)")
            }
            #expect(heard.all.isEmpty, "\(call.name)")
        }
        guard word == "device_revoked" else { return }
        phone.between.set { passes($1) ? nil : await $0.answer($1, 401, words) }
        for call in try calls([some[1]]) {
            do {
                try await call.make(client)
                // That is what it asked for.
                #expect(call.name == "DELETE /device")
            } catch {
                #expect(error as? MachineFailure == .removed, "\(call.name)")
            }
            #expect(heard.all == [.removed], "\(call.name)")
            heard.forget()
        }
    }

    /// Nobody waits for the hits any more, and that the phone was removed is true all the same.
    @Test func aCancelledSearchStillTellsThatThePhoneWasRemoved() async throws {
        let heard = Heard()
        let phone = try await Phone()
        let client = phone.client.whilePaired(onRefusal: { heard.add($0) }) { true }
        await phone.machine.refuse("POST /search", 401, "device_revoked")
        await phone.machine.hold("/search")
        // As the search does it whose field was cleared: what it was for is gone.
        let searching = Task { try await client.whilePaired { false }.search("words") }
        let other = Task { try await client.search("words") }
        try await eventually("one is under way") { await phone.machine.isHolding }
        searching.cancel()
        other.cancel()
        await phone.machine.letGo()
        await #expect(throws: MachineFailure.unpaired) { try await searching.value }
        _ = await other.result
        #expect(heard.all == [.removed])
    }

    /// Off the list is off the list, whoever took it off.
    @Test func aRemovalThatWasDoneBeforeIsDone() async throws {
        let phone = try await Phone()
        await phone.machine.sayTwice("DELETE /device")
        try await phone.client.removeThisDevice()
        #expect(phone.between.targets == ["DELETE /app/v1/device"])
        try await phone.client.removeThisDevice()
        await #expect(throws: MachineFailure.removed) { try await phone.client.projects() }
        let other = try await Phone()
        await other.machine.revokeAll()
        try await other.client.removeThisDevice()
    }

    // MARK: What goes out twice

    /// Somebody on the way passed the message on twice, and the phone hears only that its number was used. The first one can have run, so
    /// the phone asks once more with the same approval, and then says that it does not know. Another finger would be for another message.
    @Test func aFixMessageIsNotAskedForTwiceWhenTheFirstMayHaveRun() async throws {
        let phone = try await Phone(mode: .fix)
        await phone.machine.sayTwice("POST /sessions/*/prompt")
        let prompt = NewPrompt(id: "p", text: "change it")
        let sent = Mutex<[Bool]>([])
        do {
            _ = try await phone.client.send(prompt, to: phone.session, reason: "Send", onSending: { out in sent.withLock { $0.append(out) } })
            Issue.record("it went through")
        } catch {
            #expect(error.isDoubt && error.mayHaveRun)
        }
        let path = "POST /app/v1/sessions/\(phone.session)/prompt"
        #expect(phone.between.targets == ["POST /app/v1/challenge", path, path])
        #expect(phone.key.asked == 1)
        #expect(sent.withLock { $0 } == [true, true])
        #expect(await phone.machine.log(of: phone.session).count { $0.kind == .prompt } == 1)
        // The same message once more is known there, and does not run again.
        _ = try await phone.client.send(prompt, to: phone.session, reason: "Send")
        #expect(await phone.machine.log(of: phone.session).count { $0.kind == .prompt } == 1)
    }

    /// The number was too old before anything ran, so the person confirms the same once more, and not for ever.
    @Test func anOldNumberIsTakenAnewOnce() async throws {
        let phone = try await Phone(mode: .fix)
        await phone.machine.refuse("POST /sessions/*/prompt", 401, "nonce_refused")
        let sent = Mutex<[Bool]>([])
        _ = try await phone.client.send(NewPrompt(text: "x"), to: phone.session, reason: "Send", onSending: { out in sent.withLock { $0.append(out) } })
        #expect(phone.key.asked == 2 && sent.withLock { $0 } == [true, false, true])
        await phone.machine.refuse("POST /sessions/*/prompt", 401, "nonce_refused", times: 2)
        await #expect(throws: MachineFailure.refused(status: 401, code: "nonce_refused", message: "The computer says nonce_refused.")) {
            try await phone.client.send(NewPrompt(text: "y"), to: phone.session, reason: "Send")
        }
        #expect(phone.key.asked == 4)
    }

    /// Asked right before each question, and not after it: whoever confirmed can leave.
    @Test func nobodyIsAskedToConfirmWhatTheyDoNotSee() async throws {
        let phone = try await Phone(mode: .fix)
        let looks = Mutex([Bool]())
        @Sendable func see(_ next: [Bool]) { looks.withLock { $0 = next } }
        func send() async throws {
            _ = try await phone.client.send(
                NewPrompt(text: "x"), to: phone.session, reason: "Send", mayAsk: { looks.withLock { $0.isEmpty ? false : $0.removeFirst() } })
        }
        await #expect(throws: MachineFailure.notAsked) { try await send() }
        #expect(phone.key.asked == 0 && phone.between.targets == ["POST /app/v1/challenge"])
        see([true])
        try await send()
        #expect(phone.key.asked == 1)
        await phone.machine.refuse("POST /sessions/*/prompt", 401, "nonce_refused")
        see([true])
        await #expect(throws: MachineFailure.notAsked) { try await send() }
        #expect(phone.key.asked == 2)
        await phone.machine.refuse("POST /sessions/*/prompt", 401, "nonce_refused")
        see([true, true])
        try await send()
        #expect(phone.key.asked == 4)
        // The second one can have to wait for the end of the first one's turn.
        try await eventually("both ran") { await phone.machine.log(of: phone.session).count { $0.kind == .prompt } == 2 }
    }

    /// It ends whatever runs when it comes, and that can be another turn a moment later. With the number of its turn it can only end that.
    @Test func cancelIsNeverRepeated() async throws {
        let phone = try await Phone()
        let path = "POST /app/v1/sessions/\(phone.session)/cancel"
        await phone.machine.sayTwice("POST /sessions/*/cancel")
        do {
            try await phone.client.cancel(phone.session)
            Issue.record("it went through")
        } catch { #expect(error.isDoubt) }
        #expect(phone.between.targets == [path])
        await phone.machine.sayTwice("POST /sessions/*/cancel")
        #expect(try await phone.client.cancel(phone.session, turn: 7).id == phone.session)
        #expect(phone.between.targets == [path, path, path])
        // The computer counts them. That says nothing of the first one, when it was the second that was one too many.
        await phone.machine.sayTwice("POST /sessions/*/cancel")
        await phone.machine.refuse("POST /sessions/*/cancel", 429, "too_many_cancels", times: 2)
        do {
            try await phone.client.cancel(phone.session, turn: 7)
            Issue.record("it went through")
        } catch { #expect(error.isDoubt) }
        await #expect(throws: MachineFailure.refused(status: 429, code: "too_many_cancels", message: "The computer says too_many_cancels.")) {
            try await phone.client.cancel(phone.session, turn: 7)
        }
    }

    /// The same model twice is one change, so it goes out again when its answer was lost. A computer that has had enough changes is asked again
    /// by nobody but the person.
    @Test func aChangeOfTheModelGoesOutAgainButNotAgainstTheLimit() async throws {
        let phone = try await Phone()
        let (route, path) = ("PUT /sessions/*/options", "PUT /app/v1/sessions/\(phone.session)/options")
        await phone.machine.sayTwice(route)
        #expect(try await phone.client.choose(model: "sonnet", effort: nil, in: phone.session).model == "sonnet")
        #expect(phone.between.targets == [path, path])
        let limit = MachineFailure.refused(status: 429, code: "too_many_changes", message: "The computer says too_many_changes.")
        await phone.machine.refuse(route, 429, "too_many_changes")
        await #expect(throws: limit) { try await phone.client.choose(model: "opus", effort: nil, in: phone.session) }
        #expect(phone.between.targets == [path, path, path])
        #expect(try await phone.client.options(of: phone.session).model == "sonnet")
        // When the first one may have been made, the limit of the second one does not say that nothing was.
        await phone.machine.sayTwice(route)
        await phone.machine.refuse(route, 429, "too_many_changes")
        do {
            _ = try await phone.client.choose(model: "opus", effort: nil, in: phone.session)
            Issue.record("it went through")
        } catch { #expect(error.isDoubt) }
    }

    /// These change nothing there, so nobody has to look at a session because of them.
    @Test func whatOnlyReadsIsNeverInDoubt() async throws {
        let phone = try await Phone(), photo = Photo(jpeg: Data([0xFF, 0xD8, 0xFF, 0xFF, 0xD9]))
        await phone.machine.set(takesPhotos: true)
        let mixed = try await phone.client.startMixedSession()
        let turn = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft")
        let reads: [(String, (MachineClient) async throws -> Void)] = [
            ("POST /search", { _ = try await $0.search("a") }), ("POST /mixed/*/preview", { _ = try await $0.previewMixedTurn(turn, in: mixed) }),
            ("POST /challenge", { _ = try await $0.startMixedSession() }), ("GET /projects", { _ = try await $0.projects() }),
            ("POST /attachments", { try await $0.upload(photo) }), ("POST /attachments/read", { _ = try await $0.attachment(photo.sha256) }),
        ]
        for (route, read) in reads {
            for _ in 0..<2 { await phone.machine.sayTwice(route) }
            await getsNoAnswer(route) { try await read(phone.client) }
            // Once is not too often, unless the first one used an approval up.
            await phone.machine.sayTwice(route)
            if !route.hasSuffix("/preview") { try await read(phone.client) } else { await getsNoAnswer(route) { try await read(phone.client) } }
        }
    }

    private func getsNoAnswer(_ route: String, _ read: () async throws -> Void) async {
        do {
            try await read()
            Issue.record("\(route) worked")
        } catch {
            guard let error = error as? MachineFailure, case .unreachable(let words) = error else { Issue.record("\(route): \(error)"); return }
            #expect(!error.isDoubt && !words.contains("session"), "\(route)")
        }
    }

    /// The first one ran and used the approval up, so only its answer is missing. One press is one finger: whoever wants the preview all the
    /// same presses again.
    @Test func aPreviewAsksForOneFinger() async throws {
        let phone = try await Phone()
        let mixed = try await phone.client.startMixedSession()
        let turn = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft")
        let (fingers, before) = (phone.key.asked, phone.between.targets.count)
        await phone.machine.sayTwice("POST /mixed/*/preview")
        await getsNoAnswer("preview") { _ = try await phone.client.previewMixedTurn(turn, in: mixed) }
        let path = "POST /app/v1/mixed/\(mixed)/preview"
        #expect(Array(phone.between.targets.dropFirst(before)) == ["POST /app/v1/challenge", path, path])
        #expect(phone.key.asked == fingers + 1)
        _ = try await phone.client.previewMixedTurn(turn, in: mixed)
        #expect(phone.key.asked == fingers + 2)
        // A number that was too old before anything ran is another matter.
        await phone.machine.refuse("POST /mixed/*/preview", 401, "nonce_refused")
        _ = try await phone.client.previewMixedTurn(turn, in: mixed)
        #expect(phone.key.asked == fingers + 4)
    }

    /// Their approval is good once, so the same one can go out again. When the first request ran, nobody knows more than before. When it was
    /// refused, for its login for instance, the second one runs, and nobody has to look or to confirm anew.
    @Test(arguments: [false, true]) func aMixedStartAndItsTurnGoOutAgainWithOneFinger(isRefusedFirst: Bool) async throws {
        let phone = try await Phone()
        let mixed = try await phone.client.startMixedSession()
        let turn = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft")
        let preview = try await phone.client.previewMixedTurn(turn, in: mixed)
        let calls: [(name: String, make: (MachineClient) async throws -> Void)] = [
            ("POST /app/v1/mixed", { _ = try await $0.startMixedSession() }),
            ("POST /app/v1/mixed/\(mixed)/confirm", { _ = try await $0.confirmMixedTurn(preview) { true } }),
        ]
        for (name, make) in calls {
            let fingers = phone.key.asked
            let isFirst = Mutex(true)
            phone.between.set { machine, request in
                guard Between.name(request) == name, isFirst.withLock({ $0 }) else { return nil }
                isFirst.withLock { $0 = false }
                // Somebody passes it on twice, and the phone gets the second answer.
                if isRefusedFirst { await machine.set(login: "other@example.com") }
                let first = try await machine.send(request)
                await machine.set(login: FakeMachine.login)
                #expect((first.1.statusCode == 403) == isRefusedFirst, "\(name)")
                return try await machine.send(request)
            }
            do {
                try await make(phone.client)
                #expect(isRefusedFirst, "\(name) went through")
            } catch {
                let error = try #require(error as? MachineFailure)
                #expect(!isRefusedFirst && error.isDoubt && error.mayHaveRun, "\(name): \(error)")
            }
            #expect(phone.between.targets == ["POST /app/v1/challenge", name, name])
            #expect(phone.key.asked == fingers + 1, "\(name)")
        }
        // Each ran once.
        phone.between.set { _, _ in nil }
        #expect(try await phone.client.mixedSessions().count == 2)
        #expect(try await phone.client.mixedEvents(in: mixed).events.count { $0.kind == .prompt } == 1)
    }

    /// Both read as if something may have run, and nothing did: whoever writes the message again must not be told to look first.
    @Test func whatNeverWentOutIsNotSaidToHaveGone() async throws {
        // Nobody knows a door yet, and the question for it gets no answer.
        let first = try await Phone(door: ProofForm.noDoor)
        first.between.set { _, _ in throw URLError(.timedOut) }
        // monadd starts again each time before the message comes.
        let second = try await Phone()
        second.between.set { machine, request in
            if Between.name(request).hasSuffix("/prompt") { await machine.openDoor() }
            return nil
        }
        for (phone, calls) in [(first, []), (second, [true, false, true, false])] {
            let sent = Mutex<[Bool]>([])
            let log = await phone.machine.log(of: phone.session)
            do {
                _ = try await phone.client.send(NewPrompt(text: "x"), to: phone.session, reason: nil, onSending: { out in sent.withLock { $0.append(out) } })
                Issue.record("it went through")
            } catch { #expect(error.mayHaveRun) }
            #expect(sent.withLock { $0 } == calls)
            #expect(await phone.machine.log(of: phone.session) == log)
        }
        #expect(first.between.targets == ["GET /app/v1/machine"])
    }

    // MARK: How it is written

    /// The phone signs the address as it goes out, and the computer checks it as it came. So there is one way to write each.
    @Test func everyRouteHasOneSpelling() async throws {
        let phone = try await Phone()
        let id = "a b/c?d#e%2F\u{FC}~.-_:+&=\u{1F4AC}"
        let spelled = "a%20b%2Fc%3Fd%23e%252F%C3%BC~.-_%3A%2B%26%3D%F0%9F%92%AC"
        #expect(ProofForm.target([id]) == "/" + spelled)
        let some = try await previews(phone, 1)
        phone.between.set { Between.name($1) == "POST /app/v1/challenge" ? nil : Between.stranger($1, 418, Data()) }
        var names: Set<String> = []
        let calls = try Self.calls(id, Self.question(id), some)
        for call in calls {
            let before = phone.between.targets.count
            _ = try? await call.make(phone.client)
            // One that is signed asks for a number first.
            let asked = Array(phone.between.targets.dropFirst(before)).filter { $0 != "POST /app/v1/challenge" }
            let expected = call.name.replacing(" /", with: " /app/v1/", maxReplacements: 1)
            #expect(asked.map { $0.replacing(some[0].sessionId, with: "*") } == [expected], "\(call.name)")
            names.formUnion(asked)
        }
        // Three routes have two calls each.
        #expect(names.count == calls.count - 3)
        #expect(names.count { $0.contains(spelled) } >= 20)
    }

    /// Neither the words nor the page of somebody else are in what is thrown.
    @Test(arguments: [200, 302, 400, 401, 403, 404, 409, 410, 418, 421, 429, 500]) func aStrangersWordsAreNowhere(status: Int) async throws {
        let phone = try await Phone(mode: .fix)
        let some = try await previews(phone, 1)
        for body in [#"{"error":{"code":"login_refused","message":"Call 555"}}"#, "<html>Call 555</html>", #"{"projects":[],"questions":[],"sessions":[]}"#] {
            phone.between.set { Between.stranger($1, status, Data(body.utf8)) }
            for call in try Self.calls("s", Self.question("q", ProofForm.random(32)), some) {
                do {
                    try await call.make(phone.client)
                    Issue.record("\(call.name) worked")
                } catch {
                    // One preview is for one try.
                    if call.name.hasSuffix("/confirm"), case .notConfirmed? = error as? MachineFailure { continue }
                    #expect(error as? MachineFailure == .stranger(status: status), "\(call.name)")
                }
            }
        }
    }

    // MARK: Photos and text files

    /// The hash is all that says which one it is, so an answer with another one is of another. An upload that took too long is refused before anybody
    /// could sign that.
    @Test func aPhotoIsTheOneThatItsHashNames() async throws {
        let phone = try await Phone(), (photo, other) = (Photo(jpeg: Data("one".utf8)), Photo(jpeg: Data("two".utf8)))
        #expect(photo.sha256 == "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed")
        let kept = Data(#"{"sha256":"\#(photo.sha256)","kind":"image/jpeg","size":3}"#.utf8)
        phone.between.set { await $0.answer($1, 200, kept) }
        try await phone.client.upload(photo)
        #expect(phone.between.targets == ["POST /app/v1/attachments"] && phone.key.asked == 0)
        #expect(await phone.machine.bodies.last?.body == photo.jpeg)
        await #expect(throws: MachineFailure.unreadable("the hash of another file")) { try await phone.client.upload(other) }
        phone.between.set { await $0.answer($1, 200, photo.jpeg) }
        #expect(try await phone.client.attachment(photo.sha256) == photo.jpeg)
        #expect(await phone.machine.bodies.last?.body == Data(#"{"sha256":"\#(photo.sha256)"}"#.utf8))
        await #expect(throws: MachineFailure.unreadable("another file")) { try await phone.client.attachment(other.sha256) }
        // monadd takes none that is larger, and nobody keeps it in memory here.
        for size in [Photo.most, Photo.most + 1] {
            let large = Photo(jpeg: Data(count: size))
            phone.between.set { await $0.answer($1, 200, large.jpeg) }
            if size == Photo.most {
                #expect(try await phone.client.attachment(large.sha256) == large.jpeg)
            } else {
                await #expect(throws: MachineFailure.unreadable("a file that is too large")) { try await phone.client.attachment(large.sha256) }
            }
        }
        phone.between.set { Between.stranger($1, 408, Data(#"{"error":{"code":"timed_out","message":"Too slow."}}"#.utf8)) }
        await #expect(throws: MachineFailure.notThrough) { try await phone.client.upload(photo) }
        #expect(phone.between.targets.count == 1)
    }

    // MARK: Its door and its key

    @Test func aStreamGoesOnThroughANewDoor() async throws {
        let phone = try await Phone()
        let clock = ManualClock()
        let stream = ReconnectingStream(after: "0", clock: clock) { [client = phone.client, session = phone.session] lastId in
            try await client.openEvents(of: session, after: Int64(lastId ?? "") ?? 0)
        }
        let seen = Collector(stream.items)
        await stream.start()
        func texts() async -> [String] {
            await seen.items.compactMap { item in
                guard case .event(let event) = item, let read = LogEvent(event), read.kind == .prompt else { return nil }
                return read.payload["prompt"]?.array?.first?["text"]?.string
            }
        }
        await phone.machine.work(on: "one", in: phone.session)
        try await eventually("the first turn") { await texts() == ["one"] }
        for text in ["two", "three"] {
            await phone.machine.openDoor()
            await phone.machine.work(on: text, in: phone.session)
            for _ in 0..<500 where await texts().last != text {
                clock.advance(by: .seconds(1))
                try await Task.sleep(for: .milliseconds(2))
            }
        }
        // Nothing is missing, and nothing comes twice.
        #expect(await texts() == ["one", "two", "three"])
        #expect(await seen.items.filter { $0 == .opened }.count == 3)
        await stream.stop()
        // The others who ask the same computer know the new door too.
        let before = phone.between.targets.count
        _ = try await phone.client.projects()
        #expect(phone.between.targets.count == before + 1)
    }

    /// The pairing ends while the stream is on its way. Then it does not open for whoever asked, though the computer shows that it is there.
    @Test func aStreamDoesNotOpenForAPairingThatIsOver() async throws {
        let phone = try await Phone()
        let isPaired = Mutex(true)
        let client = phone.client.whilePaired { isPaired.withLock { $0 } }
        phone.between.set { _, _ in
            isPaired.withLock { $0 = false }
            return nil
        }
        var parts: [StreamPart] = []
        await #expect(throws: MachineFailure.unpaired) {
            for try await part in try await client.openMachineStream() {
                parts.append(part)
                // It says more only by and by, and a wrong one is seen by now.
                if part == .proven { break }
            }
        }
        #expect(!parts.contains(.proven))
        #expect(phone.between.targets == ["GET /app/v1/stream"])
    }

    /// Neither one says anything of the computer, and nothing goes out.
    @Test(arguments: [(KeyMiss.locked, MachineFailure.locked), (.gone, .keyGone)]) func withoutItsKeyThePhoneAsksNothing(
        miss: KeyMiss, failure: MachineFailure
    ) async throws {
        let phone = try await Phone()
        let credentials = await phone.machine.device(named: "Duo", key: phone.key)
        let key = KeptRequestKey(handle: Data()) { _ throws(KeyMiss) in throw miss }
        let client = try #require(MachineClient(credentials, key: phone.key, requestKey: key, transport: phone.between))
        await #expect(throws: failure) { try await client.projects() }
        await #expect(throws: failure) { try await client.search("x") }
        await #expect(throws: failure) { for try await _ in try await client.openMachineStream() {} }
        #expect(phone.between.targets.isEmpty)
    }
}
