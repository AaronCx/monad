import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

private typealias Turns = Studio.Turns

@Suite struct CourierTests {
    private static let prompt = "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/prompt"
    private static let notSure = MachineFailure.refused(
        status: 409, code: "request_repeated", message: "It is not certain that this arrived. Look at the session before you do it again.")
    private static func refused(_ status: Int, _ code: String) -> MachineFailure { .refused(status: status, code: code, message: "About \(code).") }

    private func courier(_ studio: Studio, _ door: Door? = nil) -> Courier { Courier(line: studio.line, door: door ?? Door(studio.door.id)) }

    private func send(
        _ courier: Courier, _ method: String = "POST", _ target: String = prompt, body: Data? = Data("{}".utf8), approval: Approval? = nil,
        ifItRan: Courier.IfItRan? = nil
    ) async -> Result<Data, MachineFailure> {
        let ifItRan = ifItRan ?? (method == "GET" ? .nothing : .again)
        do { return .success(try await courier.send(method, target, body: body, approval: approval, ifItRan: ifItRan)) } catch { return .failure(error) }
    }

    // MARK: What each kind of answer becomes

    private struct Row: Sendable, CustomTestStringConvertible {
        var what: String
        var turns: [Studio.Turn]
        var failure: MachineFailure?
        /// How often it goes out when it may run twice, and when it may not.
        var again: Int
        var never: Int
        var mayHaveRun = false
        /// What comes when it may run twice, where that is something else.
        var otherwise: MachineFailure??
        /// It does although its route says that it may not.
        var runsTwice = false
        var testDescription: String { what }
    }

    private static let held = Turns.after(seconds: 31, Turns.after(seconds: 60))
    /// Somebody passes it on twice, and monadd starts again between the two.
    private static let passedOnBehindANewDoor: Studio.Turn = { studio, request in
        _ = studio.answer(request)
        studio.door.openAnew()
        return studio.answer(request)
    }
    private static let rows: [Row] = [
        Row(what: "a good answer", turns: [Turns.answers], failure: nil, again: 1, never: 1),
        Row(what: "no answer", turns: [Turns.fails(.timedOut, arrives: true)], failure: .timedOut, again: 1, never: 1, mayHaveRun: true),
        Row(what: "an unsigned 503", turns: [Turns.stranger(503)], failure: .noMonadd, again: 1, never: 1, mayHaveRun: true),
        Row(what: "an unsigned 413", turns: [Turns.stranger(413)], failure: .notThrough, again: 1, never: 1, mayHaveRun: true),
        Row(what: "a stranger", turns: [Turns.stranger(409, Studio.refusal("door_changed"))], failure: .stranger(status: 409), again: 1, never: 1, mayHaveRun: true),
        Row(what: "a signed answer without a code", turns: [Turns.says(500, Data("{}".utf8))], failure: .unreadable("a refusal without a code"), again: 1, never: 1, mayHaveRun: true),
        Row(what: "removed", turns: [Turns.says(401, Studio.refusal("device_revoked"))], failure: .removed, again: 1, never: 1, mayHaveRun: true),
        Row(what: "a new door", turns: [Turns.opensAnew], failure: nil, again: 2, never: 2),
        Row(what: "a new door twice", turns: [Turns.opensAnew, Turns.opensAnew], failure: .noMonadd, again: 2, never: 2, mayHaveRun: true),
        Row(what: "passed on twice", turns: [Turns.passedOnTwice], failure: notSure, again: 2, never: 1, mayHaveRun: true, otherwise: .some(nil)),
        Row(what: "passed on twice, twice", turns: [Turns.passedOnTwice, Turns.passedOnTwice], failure: notSure, again: 2, never: 1, mayHaveRun: true),
        Row(what: "held up", turns: [held], failure: notSure, again: 2, never: 1, mayHaveRun: true, otherwise: .some(nil)),
        Row(what: "held up twice", turns: [held, held], failure: notSure, again: 2, never: 1, mayHaveRun: true),
        Row(what: "held up, then passed on twice", turns: [held, Turns.passedOnTwice], failure: notSure, again: 2, never: 1, mayHaveRun: true),
        Row(what: "a new door, then passed on twice", turns: [Turns.opensAnew, Turns.passedOnTwice], failure: notSure, again: 3, never: 2, mayHaveRun: true, otherwise: .some(nil)),
        Row(what: "passed on twice, then a new door", turns: [Turns.passedOnTwice, Turns.opensAnew], failure: notSure, again: 3, never: 1, mayHaveRun: true, otherwise: .some(nil)),
        // The answer is the one that comes after every start of monadd, so nobody can tell.
        Row(what: "passed on twice, the second time behind a new door", turns: [passedOnBehindANewDoor], failure: nil, again: 2, never: 2, runsTwice: true),
        Row(what: "too many", turns: [Turns.refuses(429, "too_many_requests")], failure: refused(429, "too_many_requests"), again: 1, never: 1),
        Row(what: "another login", turns: [Turns.refuses(403, "login_refused")], failure: refused(403, "login_refused"), again: 1, never: 1),
        Row(what: "a refusal", turns: [Turns.refuses(404, "not_found")], failure: refused(404, "not_found"), again: 1, never: 1),
        Row(what: "a fault there", turns: [Turns.refuses(500, "internal")], failure: refused(500, "internal"), again: 1, never: 1, mayHaveRun: true),
    ]

    private static let unanswered = MachineFailure.lineBroke

    @Test(arguments: rows, [Courier.IfItRan.nothing, .again, .never])
    private func everyKindOfAnswer(_ row: Row, _ ifItRan: Courier.IfItRan) async {
        let studio = Studio()
        studio.queue(row.turns)
        let came = await send(courier(studio), ifItRan: ifItRan)
        var failure = if ifItRan != .never, let otherwise = row.otherwise { otherwise } else { row.failure }
        // Nothing is left behind that somebody would have to look at.
        if ifItRan == .nothing, failure == Self.notSure { failure = Self.unanswered }
        #expect(came == failure.map { .failure($0) } ?? .success(Data("{}".utf8)))
        #expect(studio.requests.count == (ifItRan == .never ? row.never : row.again))
        if let failure { #expect(failure.mayHaveRun == row.mayHaveRun) }
        if ifItRan == .never { #expect(row.runsTwice ? studio.opened.count == 2 : studio.opened.count < 2) }
    }

    /// Only the clock that nobody sets decides whose fault it is.
    @Test(arguments: [0, 30, 31]) func aRequestThatWasHeldUpIsNotTheClocksFault(_ seconds: Int64) async {
        let studio = Studio { studio, request in
            studio.time.advance(seconds: seconds)
            studio.time.setWall(studio.time.wall + 3_600_000)
            let answer = studio.answer(request)
            studio.time.setWall(studio.time.wall - 3_600_000)
            return answer
        }
        let came = await send(courier(studio))
        guard seconds <= 30 else { #expect(came == .success(Data("{}".utf8)) && studio.requests.count == 2); return }
        guard case .failure(.refused(401, "clock_differs", _)) = came else { Issue.record("\(came)"); return }
        #expect(studio.requests.count == 1)
    }

    // MARK: Again

    /// The computer refuses a number that it knows, and two seals under one pair would give both bodies away. What the person confirmed
    /// is the same.
    @Test func everyAttemptIsNew() async throws {
        let approval = Approval(nonce: ProofForm.random(32), signature: ProofForm.random(64))
        let body = Data(#"{"text":"Gr\u{FC}\u{DF}e"}"#.utf8)
        for turn in [Turns.opensAnew, Turns.passedOnTwice, Self.held] {
            let studio = Studio(Turns.after(seconds: 1, turn))
            _ = await send(courier(studio), body: body, approval: approval)
            let (one, two) = try (#require(studio.requests.first), #require(studio.requests.last))
            #expect(studio.requests.count == 2)
            for header in [ProofHeader.time, .number, .oneOffKey, .bodySha256, .proof] {
                let values = [one, two].map { $0.value(forHTTPHeaderField: header.rawValue) }
                #expect(values[0] != values[1] && !values.contains(nil), "\(header)")
            }
            #expect(one.httpBody != two.httpBody && one.url == two.url)
            for header in [ProofHeader.approvalNonce, .approvalSignature] {
                #expect(one.value(forHTTPHeaderField: header.rawValue) == two.value(forHTTPHeaderField: header.rawValue))
            }
            // To the byte, as the computer opened it. The one that came too late was never opened.
            let computer = studio.door.computer
            for request in studio.requests {
                let asked = try #require(studio.door.read(request))
                #expect(computer.exchange(asked.fields.oneOffKey)?.open(asked.sentBody, of: asked.fields.request) == body && asked.approval == approval)
            }
        }
    }

    /// The first one may have run, so what is said of the second one alone is not the whole truth.
    @Test func aRefusedRepeatDoesNotSayThatNothingRan() async {
        let codes = [
            "nonce_refused": 401, "too_many_requests": 429, "login_refused": 403, "clock_differs": 401, "seal_refused": 400, "too_many_cancels": 429,
            "too_many_changes": 429,
        ]
        for (code, status) in codes {
            #expect(await send(courier(Studio(Turns.passedOnTwice, Turns.refuses(status, code)))) == .failure(Self.notSure), "\(code)")
            #expect(await send(courier(Studio(Self.held, Turns.refuses(status, code)))) == .failure(Self.notSure), "\(code)")
            // Nothing ran for a door that was closed, and whoever only reads leaves nothing behind.
            #expect(await send(courier(Studio(Turns.opensAnew, Turns.refuses(status, code)))) == .failure(Self.refused(status, code)), "\(code)")
            for (method, target) in [("GET", "/app/v1/projects"), ("POST", "/app/v1/search")] {
                let read = courier(Studio(Turns.passedOnTwice, Turns.refuses(status, code)))
                let came = await send(read, method, target, body: method == "GET" ? nil : Data("{}".utf8), ifItRan: .nothing)
                // This one says that the approval was used, and only the first one had it. So the answer to that one is what is missing.
                #expect(came == .failure(code == "nonce_refused" ? Self.unanswered : Self.refused(status, code)), "\(code)")
            }
        }
        // What the routes say is about the thing itself, so it holds for both.
        #expect(await send(courier(Studio(Turns.passedOnTwice, Turns.refuses(404, "not_found")))) == .failure(Self.refused(404, "not_found")))
        #expect(await send(courier(Studio(Turns.passedOnTwice, Turns.fails()))) == .failure(.timedOut))
    }

    /// Reading leaves nothing behind to be looked at. What is missing is the answer, as on any bad line.
    @Test func aReadThatIsRefusedTwiceIsNoDoubt() async {
        for turns in [[Turns.passedOnTwice, Turns.passedOnTwice], [Self.held, Self.held], [Self.held, Turns.passedOnTwice]] {
            let studio = Studio()
            studio.queue(turns)
            #expect(await send(courier(studio), "GET", "/app/v1/projects", body: nil) == .failure(Self.unanswered))
            #expect(studio.requests.count == 2)
        }
    }

    /// The phone is locked between the two.
    @Test func aRepeatWithoutItsKeyDoesNotSayThatNothingRan() async {
        final class Closing: RequestKey, @unchecked Sendable {
            let key: SoftwareRequestKey
            let miss: KeyMiss
            var uses = 0
            init(_ key: SoftwareRequestKey, _ miss: KeyMiss) { (self.key, self.miss) = (key, miss) }
            var handle: Data { key.handle }
            var publicKey: Data { key.publicKey }
            func signature(for data: Data) throws(KeyMiss) -> Data {
                uses += 1
                if uses > 1 { throw miss }
                return try key.signature(for: data)
            }
        }
        for (miss, failure) in [(KeyMiss.locked, MachineFailure.locked), (.gone, .keyGone)] {
            for (turn, expected) in [(Turns.passedOnTwice, Self.notSure), (Turns.opensAnew, failure)] {
                let studio = Studio(turn)
                let identity = ProofIdentity(studio.known, .device(Studio.device), requestKey: Closing(studio.key, miss))
                let courier = Courier(line: ProvenLine(identity: identity, transport: studio, clock: studio.time.phone), door: Door(studio.door.id))
                #expect(await send(courier) == .failure(expected))
                #expect(studio.requests.count == 1)
            }
        }
    }

    /// Between the two the pairing ends here, the question goes, or the phone gets a clock that no proof can write. That is true of the
    /// second one, for which nothing went out.
    @Test func aRepeatThatMayNotGoOutDoesNotSayThatNothingRan() async {
        let late = MachineFailure.refused(status: 0, code: "clock_differs", message: "The clocks of this device and this computer differ too much.")
        let ends: [MachineFailure] = [
            .unpaired, .refused(status: 0, code: "card_changed", message: "This question changed."), .notConfirmed("Review it again."), late,
        ]
        for end in ends {
            func outcome(_ turn: @escaping Studio.Turn, _ method: String = "POST") async -> (came: Result<Data, MachineFailure>, sent: Int) {
                let studio = Studio { studio, request in
                    let answer = try await turn(studio, request)
                    if end == late { studio.time.setWall(0) }
                    return answer
                }
                var courier = courier(studio)
                courier.check = { _ async throws(MachineFailure) in if end != late, !studio.requests.isEmpty { throw end } }
                let came = await send(courier, method, method == "GET" ? "/app/v1/projects" : Self.prompt, body: method == "GET" ? nil : Data("{}".utf8))
                return (came, studio.requests.count)
            }
            for turn in [Turns.passedOnTwice, Self.held] {
                #expect(await outcome(turn) == (.failure(Self.notSure), 1), "\(end)")
                // It changes nothing, so there is no doubt.
                #expect(await outcome(turn, "GET") == (.failure(end), 1), "\(end)")
            }
            // Nothing ran for a door that was closed.
            #expect(await outcome(Turns.opensAnew) == (.failure(end), 1), "\(end)")
        }
    }

    @Test func aCancelledCallIsNeverRepeated() async {
        for turn in [Turns.opensAnew, Turns.passedOnTwice, Self.held] {
            let studio = Studio { studio, request in
                withUnsafeCurrentTask { $0?.cancel() }
                return try await turn(studio, request)
            }
            let courier = courier(studio)
            let came = await Task { await send(courier) }.value
            guard case .failure(.unreachable) = came else { Issue.record("\(came)"); continue }
            #expect(studio.requests.count == 1)
        }
    }

    /// The pairing can end while the phone waits, or the question be answered. Whoever ended it knows that, and hears of the second one that
    /// it ran.
    @Test func everyAttemptIsAskedForFirst() async {
        for (after, count, failure) in [(0, 0, MachineFailure.unpaired), (1, 1, .unpaired), (2, 2, Self.notSure)] {
            let studio = Studio(Turns.opensAnew, Turns.passedOnTwice)
            let asked = Mutex<[Bool]>([])
            var courier = courier(studio)
            courier.check = { isRepeat async throws(MachineFailure) in
                let isOver = asked.withLock { asked in
                    asked.append(isRepeat)
                    return asked.count > after
                }
                if isOver { throw .unpaired }
            }
            #expect(await send(courier) == .failure(failure))
            // Only after the third one can something have run.
            #expect(studio.requests.count == count && asked.withLock { $0 } == Array([false, false, true].prefix(after + 1)))
        }
    }

    /// Whoever has to know whether something may have run hears it from here, and not from the failure alone: with a door that nobody
    /// knows, or that is a new one each time, nothing did.
    @Test func whetherItMayHaveRunIsSaid() async {
        let sequences: [(turns: [Studio.Turn], isDoorKnown: Bool, said: [Bool], failure: MachineFailure?)] = [
            ([], true, [true], nil),
            ([Turns.fails(.timedOut)], true, [true], .timedOut),
            ([Turns.fails(.timedOut)], false, [], .timedOut),
            ([Turns.stranger(503)], false, [], .noMonadd),
            ([], false, [true], nil),
            ([Turns.opensAnew], true, [true, false, true], nil),
            ([Turns.opensAnew, Turns.opensAnew], true, [true, false, true, false], .noMonadd),
            ([Turns.opensAnew, Turns.fails(.timedOut)], true, [true, false, true], .timedOut),
            // A door that closed later says nothing of what ran before.
            ([Turns.passedOnTwice, Turns.opensAnew], true, [true, true, true], nil),
            ([Turns.passedOnTwice, Turns.opensAnew, Turns.opensAnew], true, [true, true, true], .noMonadd),
        ]
        for (index, one) in sequences.enumerated() {
            let studio = Studio()
            studio.queue(one.turns)
            let said = Mutex<[Bool]>([])
            var courier = courier(studio, Door(one.isDoorKnown ? studio.door.id : nil))
            courier.onSending = { isOut in said.withLock { $0.append(isOut) } }
            #expect(await send(courier) == one.failure.map { .failure($0) } ?? .success(Data("{}".utf8)), "\(index)")
            #expect(said.withLock { $0 } == one.said, "\(index)")
        }
    }

    // MARK: The door

    @Test func theDoorIsAskedForOnce() async throws {
        let studio = Studio()
        let door = Door(nil)
        for _ in 0..<2 { #expect(await send(courier(studio, door)) == .success(Data("{}".utf8))) }
        let asked = studio.opened.map(\.asked.fields.request)
        #expect(asked.map(\.target) == ["/app/v1/machine", Self.prompt, Self.prompt] && asked.map(\.method) == ["GET", "POST", "POST"])
        #expect(asked.map(\.door) == ["-", studio.door.id, studio.door.id] && door.known == studio.door.id)
        #expect(studio.opened.map(\.body) == [Data(), Data("{}".utf8), Data("{}".utf8)])
        // That question itself needs none before it.
        let other = Studio()
        #expect(await send(courier(other, Door(nil)), "GET", "/app/v1/machine", body: nil) == .success(Data("{}".utf8)))
        #expect(other.requests.count == 1)
        // Whoever knows the door names it there too.
        #expect(await send(courier(other), "GET", "/app/v1/machine", body: nil) == .success(Data("{}".utf8)))
        #expect(other.opened.last?.asked.fields.request.door == other.door.id)
    }

    /// The question for the door has an answer of its own, and a refusal names a door as well.
    @Test func withoutADoorNothingElseIsAsked() async {
        let studio = Studio(Turns.stranger(503), Turns.refuses(429, "too_many_requests"))
        let door = Door(nil)
        #expect(await send(courier(studio, door)) == .failure(.noMonadd))
        #expect(door.known == nil)
        #expect(await send(courier(studio, door)) == .failure(Self.refused(429, "too_many_requests")))
        #expect(studio.requests.count == 2 && studio.requests.allSatisfy { $0.url?.path() == "/app/v1/machine" } && door.known == studio.door.id)
    }

    @Test func aNewDoorIsForAllWhoShareIt() async {
        let heard = Mutex<[String?]>([])
        let studio = Studio(Turns.opensAnew)
        let door = Door(studio.door.id) { door in heard.withLock { $0.append(door.known) } }
        let couriers = [courier(studio, door), courier(studio, door)]
        #expect(await send(couriers[0]) == .success(Data("{}".utf8)))
        #expect(await send(couriers[1]) == .success(Data("{}".utf8)))
        #expect(studio.requests.count == 3 && door.known == studio.door.id && heard.withLock { $0 } == [studio.door.id])
    }

    /// Two calls go out for one door. One hears of the next, and then the computer opens its door once more and tells the other one.
    @Test func aCallGoesToTheDoorThatItWasTold() async {
        let studio = Studio()
        let first = studio.door.id
        let second = Mutex<String?>(nil)
        let door = Door(first)
        let courier = courier(studio, door)
        studio.queue([
            { studio, request in
                studio.queue([Turns.opensAnew])
                _ = try await courier.send("GET", "/app/v1/projects", body: nil, approval: nil, ifItRan: .nothing)
                second.withLock { $0 = studio.door.id }
                #expect(door.known == studio.door.id)
                studio.door.openAnew()
                return studio.answer(request)
            }
        ])
        #expect(await send(courier) == .success(Data("{}".utf8)))
        #expect(studio.requests.map { $0.value(forHTTPHeaderField: "Monad-Door") } == [first, first, second.withLock { $0 }, studio.door.id])
        // What answered last is what is open, so the next call begins with it.
        #expect(door.known == studio.door.id)
    }

    /// Nobody can say which of two doors is the newer one, so both are asked, and that is the end of it.
    @Test(arguments: [false, true]) func aThirdNewDoorIsTheLast(_ isLate: Bool) async {
        let studio = Studio()
        let door = Door(studio.door.id)
        let courier = courier(studio, door)
        studio.queue([
            { studio, request in
                if isLate { studio.door.openAnew() }
                let late = studio.answer(request)
                studio.queue([Turns.opensAnew])
                _ = try await courier.send("GET", "/app/v1/projects", body: nil, approval: nil, ifItRan: .nothing)
                if !isLate { studio.door.openAnew() }
                // The one that was late asks at the door of the other call too, before that is closed as well.
                studio.queue((isLate ? [Turns.answers] : []) + Array(repeating: Turns.opensAnew, count: 3))
                return isLate ? late : studio.answer(request)
            }
        ])
        #expect(await send(courier) == .failure(.noMonadd))
        #expect(studio.requests.count == (isLate ? 5 : 4) && door.known == studio.door.id)
    }

    /// Two calls go out for one door. While the answer to the first is under way the computer opens its door twice more, and the second
    /// call hears of the newest.
    @Test func aLateAnswerDoesNotBringTheOldDoorBack() async {
        let studio = Studio()
        let door = Door(studio.door.id)
        let newest = Mutex<String?>(nil)
        let courier = courier(studio, door)
        studio.queue([
            { studio, request in
                studio.door.openAnew()
                let late = studio.answer(request)
                studio.queue([Turns.opensAnew])
                _ = try await courier.send("GET", "/app/v1/projects", body: nil, approval: nil, ifItRan: .nothing)
                newest.withLock { $0 = studio.door.id }
                #expect(door.known == studio.door.id)
                return late
            }
        ])
        #expect(await send(courier) == .success(Data("{}".utf8)))
        // It asks first at the door that it was told, and then at the one that is known by now.
        #expect(door.known == newest.withLock { $0 } && studio.requests.count == 5)
        #expect(studio.opened.map(\.asked.fields.request.door) == [studio.door.id, studio.door.id])
    }

    // MARK: How much

    @Test func whatIsTooLargeStaysHere() async {
        let session = "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b"
        let limits: [(String, String, Int)] = [
            ("POST", "/app/v1/sessions", 2 << 20), ("POST", "\(session)/prompt", 2 << 20), ("POST", "\(session)/permissions/a%2Fb", 2 << 20),
            ("POST", "/app/v1/mixed/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/preview", 300_000), ("POST", "/app/v1/search", 64 << 10), ("POST", "/app/v1/mixed", 64 << 10),
            ("PATCH", session, 64 << 10), ("PUT", "\(session)/options", 64 << 10), ("POST", "\(session)/cancel", 64 << 10), ("POST", "/app/v1/pair", 64 << 10),
            ("POST", "/app/v1/mixed/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/confirm", 64 << 10), ("POST", "/app/v1/challenge", 64 << 10),
            // What stands behind the path has no say in it.
            ("POST", "/app/v1/sessions?permissions=auto", 2 << 20), ("POST", "\(session)/prompt?permissions=skip", 2 << 20),
            ("POST", "\(session)/asking?permissions=skip", 64 << 10), ("POST", "\(session)/cancel?permissions=skip", 64 << 10),
            // A photo goes there, and only its hash when it is asked for.
            ("POST", "/app/v1/attachments", 1_500_000), ("POST", "/app/v1/attachments/read", 64 << 10),
        ]
        for (method, target, limit) in limits {
            #expect(Courier.largestBody(method, target) == limit, "\(method) \(target)")
            guard target != "/app/v1/pair" else { continue }
            let studio = Studio()
            guard case .failure(.refused(0, "body_too_large", _)) = await send(courier(studio), method, target, body: Data(count: limit + 1)) else {
                Issue.record("\(method) \(target)")
                continue
            }
            #expect(studio.requests.isEmpty)
            #expect(await send(courier(studio), method, target, body: Data(count: limit)) == .success(Data("{}".utf8)))
            #expect(studio.opened.first?.body.count == limit)
        }
    }

    /// Counted as JavaScript does, where most emoji have two.
    @Test func aQueryHasALength() throws {
        try Courier.check(query: String(repeating: "\u{1F600}", count: 2048))
        try Courier.check(query: String(repeating: "\u{E9}", count: 4096))
        for text in [String(repeating: "\u{1F600}", count: 2048) + "a", String(repeating: "e\u{301}", count: 2049)] {
            #expect { try Courier.check(query: text) } throws: { if case .refused(0, "body_too_large", _) = $0 as? MachineFailure { true } else { false } }
        }
    }
}
