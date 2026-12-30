import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

private typealias Turns = Studio.Turns

@Suite struct DoorTests {
    @Test func aLateAnswerDoesNotBringTheOldDoorBack() {
        let ids = (0..<3).map { _ in ProofForm.random(16) }
        let heard = Mutex<[String?]>([])
        let door = Door(ids[0]) { door in heard.withLock { $0.append(door.known) } }
        // Two requests went out for the first door. One hears of the third, and then the other one of the second.
        door.learn(ids[2], insteadOf: ids[0])
        door.learn(ids[1], insteadOf: ids[0])
        door.learn(ids[1], insteadOf: nil)
        #expect(door.known == ids[2])
        door.learn(ids[2], insteadOf: ids[2])
        #expect(heard.withLock { $0 } == [ids[2]])

        let first = Door(nil)
        first.learn(ids[0], insteadOf: nil)
        #expect(first.known == ids[0])
    }

    /// Otherwise every request would name it, and none could be made.
    @Test func whatIsNoDoorIsNotKnown() {
        for text in ["", "-", "AAAA", ProofForm.random(32)] { #expect(Door(text).known == nil) }
    }

    /// The new one is kept by whoever listens, so the lock has to be free again.
    @Test func manyAtOnceEndWithOne() async {
        let ids = (0..<50).map { _ in ProofForm.random(16) }
        let heard = Mutex(0)
        let door = Door(nil) { door in heard.withLock { $0 += door.known == nil ? 0 : 1 } }
        await withTaskGroup { group in
            for id in ids { group.addTask { door.learn(id, insteadOf: nil) } }
        }
        #expect(ids.contains(door.known ?? "") && heard.withLock { $0 } == 1)
    }
}

@Suite struct ProvenLineTests {
    private let target = "/app/v1/search"
    private let body = Data(#"{"q":"Gr\u{FC}\u{DF}e"}"#.utf8)
    private let approval = Approval(nonce: ProofForm.random(32), signature: ProofForm.random(64))

    private func attempt(_ studio: Studio, door: String? = nil, approval: Approval? = nil) async throws(MachineFailure) -> ProvenLine.Proven {
        try await studio.line.attempt("POST", target, body: body, approval: approval, door: door ?? studio.door.id)
    }

    private func failure(_ studio: Studio, door: String? = nil, approval: Approval? = nil) async -> MachineFailure? {
        do {
            _ = try await attempt(studio, door: door, approval: approval)
            return nil
        } catch { return error }
    }

    // MARK: What goes out

    @Test func theComputerReadsWhatWasAsked() async throws {
        let studio = Studio()
        studio.routes = { _, body in (201, Data("[".utf8) + body + Data("]".utf8)) }
        let proven = try await attempt(studio, approval: approval)
        #expect(proven.status == 201 && proven.body == Data("[".utf8) + body + Data("]".utf8) && proven.door == studio.door.id && proven.refusal == nil)
        let (asked, opened) = try #require(studio.opened.first)
        #expect(opened == body && asked.approval == approval && asked.fields.request.deviceId == Studio.device)
        #expect(asked.fields.request.time == "1798000000000" && asked.fields.request.address == Studio.address)
    }

    /// Whatever else is in the head, nobody has signed.
    @Test func nothingElseIsInTheHead() async throws {
        let studio = Studio()
        _ = try await attempt(studio)
        _ = try await attempt(studio, approval: approval)
        _ = try await studio.line.attempt("GET", "/app/v1/machine", body: nil, approval: nil, door: "-")
        let seven = ["Monad-Device", "Monad-Door", "Monad-Time", "Monad-Number", "Monad-Key", "Monad-Body", "Monad-Proof"]
        let heads = studio.requests.map { Set(($0.allHTTPHeaderFields ?? [:]).keys) }
        #expect(heads == [Set(seven + ["Content-Type"]), Set(seven + ["Content-Type", "Monad-Nonce", "Monad-Signature"]), Set(seven)])
        #expect(studio.requests[0].value(forHTTPHeaderField: "Content-Type") == "application/octet-stream")
        #expect(studio.requests.map(\.httpMethod) == ["POST", "POST", "GET"] && studio.requests[2].httpBody == nil)
        #expect(studio.requests.map { $0.url?.absoluteString } == [target, target, "/app/v1/machine"].map { Studio.address + $0 })
        // Not a word of the body.
        #expect(studio.requests.allSatisfy { ($0.httpBody ?? Data()).range(of: Data("\"q\"".utf8)) == nil })
    }

    /// Text that has two spellings arrives in the one that was signed.
    @Test func theTargetArrivesAsItWasSigned() async throws {
        let studio = Studio()
        let target = try #require(ProofForm.target(["app", "v1", "a b/\u{E9}+%2F"], query: [("q", "+&=/?:\"[]")]))
        _ = try await studio.line.attempt("GET", target, body: nil, approval: nil, door: studio.door.id)
        #expect(studio.opened.map(\.asked.fields.request.target) == [target])
    }

    /// What was signed goes behind the address as it is, so a URL that writes it in another way is none.
    @Test func aURLIsTheTextThatWasSigned() throws {
        for target in ["/a b", "/\u{E9}", "/[", "/%zz", "/a?b=\u{FC}", "/a?b=[", "/a|b", "/%"] {
            let address = Studio.address + target
            // It would go out, and be another target there.
            #expect(URL(string: address).map { $0.absoluteString != address } == true, "\(target)")
            #expect(ProvenLine.url(address) == nil, "\(target)")
        }
        // No target is among those, whatever byte is in its path, in a name or in a value. Each byte has one spelling there.
        var count = 0
        for byte in UInt8.min...UInt8.max {
            for text in [String(UnicodeScalar(byte)), String(format: "%%%02X", byte)] {
                let target = "/app/\(text)a/a\(text)?\(text)a=a\(text)"
                guard ProofForm.isTarget(target) else { continue }
                count += 1
                #expect(ProvenLine.url(Studio.address + target) != nil, "\(target)")
            }
        }
        #expect(count == 256)
    }

    @Test func nothingIsSentThatCannotBeSigned() async throws {
        let studio = Studio()
        let none = MachineFailure.refused(status: 0, code: "invalid_request", message: "This app made a request that cannot be sent.")
        for (method, target, door) in [("GET", "app", nil), ("get", "/app", nil), ("GET", "/app/../b", nil), ("GET", "/app/v1/stream", "-"), ("GET", "/\u{E9}", nil)] {
            let error = await #expect(throws: MachineFailure.self) {
                try await studio.line.attempt(method, target, body: nil, approval: nil, door: door ?? studio.door.id)
            }
            #expect(error == none, "\(method) \(target)")
        }
        #expect(await failure(studio, approval: Approval(nonce: "AAAA", signature: ProofForm.random(64))) == none)
        #expect(!none.mayHaveRun && none.isFinal)
        // A clock that shows a year which no proof can write.
        for time in [0, 999_999_999_999, 10_000_000_000_000] as [Int64] {
            studio.time.setWall(time)
            guard case .refused(0, "clock_differs", _) = await failure(studio) else { Issue.record("sent at \(time)"); continue }
        }
        #expect(studio.requests.isEmpty)
    }

    private struct Unusable: RequestKey {
        let miss: KeyMiss
        var handle: Data { Data() }
        var publicKey: Data { Data() }
        func signature(for _: Data) throws(KeyMiss) -> Data { throw miss }
    }

    @Test(arguments: [(KeyMiss.locked, MachineFailure.locked), (.gone, .keyGone)])
    func withoutItsKeyThePhoneSendsNothing(_ miss: KeyMiss, _ failure: MachineFailure) async {
        let studio = Studio()
        let identity = ProofIdentity(studio.known, .device(Studio.device), requestKey: Unusable(miss: miss))
        let line = ProvenLine(identity: identity, transport: studio, clock: studio.time.phone)
        await #expect(throws: failure) { try await line.attempt("GET", "/app/v1/machine", body: nil, approval: nil, door: "-") }
        #expect(studio.requests.isEmpty && !failure.mayHaveRun)
    }

    @Test func theSignatureOfTheRequestIsMadeAfterTheFinger() async throws {
        struct Slow: DeviceKey {
            let key = SoftwareKey()
            let time: TwoClocks
            var kind: String { key.kind }
            var publicKey: Data { key.publicKey }
            func signature(for data: Data, reason: String) async throws -> Data {
                time.advance(seconds: 70)
                return try await key.signature(for: data, reason: reason)
            }
        }
        let studio = Studio()
        let (key, nonce) = (Slow(time: studio.time), ProofForm.random(32))
        let fields = SignedRequestFields(
            method: "POST", target: target, machineId: studio.known.machineId, subjectId: Studio.device, nonce: nonce, body: body)
        let approval = try await Approval(nonce: nonce, signature: key.sign(fields, reason: "Send"))
        // monadd refuses what is more than a minute old.
        #expect(try await attempt(studio, approval: approval).status == 200)
        #expect(studio.opened.map(\.asked.fields.request.time) == ["1798000070000"])
    }

    // MARK: What comes back

    /// Nothing in it has any weight, so what it says is nowhere either.
    @Test func whatIsNotSignedHasOnlyAStatus() async throws {
        let words = Studio.refusal("device_revoked")
        let expected: [(MachineFailure, [Int])] = [
            (.noMonadd, [502, 503, 504]), (.notThrough, [408, 413]),
        ] + [200, 201, 204, 301, 304, 307, 400, 401, 403, 404, 409, 410, 421, 429, 500, 501, 505].map { (.stranger(status: $0), [$0]) }
        for (failure, statuses) in expected {
            for status in statuses {
                let studio = Studio(Turns.stranger(status, words, ["Content-Type": "application/json", "Retry-After": "3600"]), Turns.stranger(status))
                for _ in 0..<2 {
                    let came = await self.failure(studio)
                    #expect(came == failure, "\(status)")
                    #expect(!"\(String(describing: came))".contains("evoked") && came?.isRemoval == false && came?.isFinal == false && came?.mayHaveRun == true)
                }
            }
        }
    }

    /// One thing is wrong with an answer that says that the phone was removed.
    @Test func whatIsNotTheAnswerToThisRequestIsOfAStranger() async throws {
        func changed(_ headers: [String: String?] = [:], status: Int? = nil, body: (@Sendable (Data) -> Data)? = nil) -> Studio.Turn {
            { studio, request in
                studio.sender.refusal = "device_revoked"
                let (data, head) = studio.answer(request)
                var fields = head.allHeaderFields as? [String: String] ?? [:]
                for (name, value) in headers { fields[name] = value }
                if body != nil { fields["Content-Length"] = nil }
                return (body?(data) ?? data, HTTPURLResponse(url: request.url!, statusCode: status ?? head.statusCode, httpVersion: nil, headerFields: fields)!)
            }
        }
        #expect(await failure(Studio(changed())) == .removed)
        let wrong: [Studio.Turn] = [
            changed(["Monad-Door": nil]), changed(["Monad-Answer": nil]), changed(["Monad-Proof": nil]), changed(["Monad-Proof": ProofForm.random(64)]),
            changed(["Monad-Door": ProofForm.random(16)]), changed(["Monad-Answer": ProofForm.random(16)]), changed(["Content-Encoding": "gzip"]),
            changed(body: { $0.dropLast() }), changed(body: { _ in Data() }), changed(body: { $0 + [0] }),
        ]
        for turn in wrong { #expect(await failure(Studio(turn)) == .stranger(status: 401)) }
        #expect(await failure(Studio(changed(status: 200))) == .stranger(status: 200))
        // With another status it is as without a signature.
        #expect(await failure(Studio(changed(status: 503))) == .noMonadd)
        // The answer to another request, and one of another computer.
        let kept = Mutex<Studio.Answer?>(nil)
        let studio = Studio(
            { studio, request in
                studio.sender.refusal = "device_revoked"
                let answer = studio.answer(request)
                kept.withLock { $0 = answer }
                return answer
            }, { _, _ in kept.withLock { $0! } })
        #expect(await failure(studio) == .removed)
        #expect(await failure(studio) == .stranger(status: 401))
        let other = Studio { studio, request in
            let other = Studio()
            other.sender = studio.sender
            return other.answer(request)
        }
        #expect(await failure(other) == .stranger(status: 409))
    }

    /// `check` holds an answer against the door of its own request, whatever the phone learned meanwhile.
    @Test func anotherDoorIsBelievedOnlyWhenItSaysSo() async throws {
        let old = ProofForm.random(16)
        let proven = try await attempt(Studio(), door: old)
        #expect(proven.status == 409 && proven.refusal?.code == "door_changed" && proven.door != old)
        #expect(await failure(Studio { studio, request in
            let asked = try #require(studio.door.read(request))
            return studio.door.answer(asked, body: Data("{}".utf8))
        }, door: old) == .stranger(status: 200))
    }

    @Test func noAnswerIsNoConnection() async {
        for code in [URLError.Code.timedOut, .notConnectedToInternet, .networkConnectionLost, .cancelled, .badServerResponse] {
            guard case .unreachable(let words) = await failure(Studio(Turns.fails(code))) else { Issue.record("\(code)"); continue }
            #expect(!words.isEmpty)
        }
        // The carrier stopped reading. Whoever sends so much is not the computer.
        #expect(await failure(Studio(Turns.fails(.dataLengthExceedsMaximum))) == .stranger(status: 0))
    }

    /// An error that the system made has words in the language of the phone, and one that was made here has others. The code is the same.
    @Test func aLineThatBrokeIsKnownByItsCode() async {
        for words in ["The network connection was lost.", "La conexi\u{F3}n de red se perdi\u{F3}."] {
            let studio = Studio { _, _ in throw URLError(.networkConnectionLost, userInfo: [NSLocalizedDescriptionKey: words]) }
            let failure = await failure(studio)
            #expect(failure == .lineBroke && failure?.isBrokenLine == true && failure?.isOutOfReach == false)
        }
        // The phone itself ended this one. Nobody has to look whether the computer is awake.
        #expect(MachineFailure.moved.isBrokenLine && !MachineFailure.moved.isOutOfReach && !MachineFailure.moved.isFinal)
        let nobody = await failure(Studio(Turns.fails(.cannotConnectToHost)))
        #expect(nobody?.isBrokenLine == false && nobody?.isOutOfReach == true)
    }

    /// A computer that sleeps takes as long as one that is at work, so only what else is known of it tells the two apart.
    @Test func whatTakesTooLongIsKnownByItsCode() async {
        let late = await failure(Studio(Turns.fails(.timedOut)))
        #expect(late == .timedOut && late?.isOutOfReach == true && late?.whileItIsThere == .busy)
        #expect(!MachineFailure.busy.isOutOfReach && !MachineFailure.busy.isBrokenLine && MachineFailure.busy.mayHaveRun && !MachineFailure.busy.isFinal)
        #expect(MachineFailure.wentSilent.isOutOfReach && MachineFailure.wentSilent.whileItIsThere == .busy)
        // What the phone hears now is newer than that its stream is open.
        for other in [MachineFailure.unreachable("no route"), .noMonadd, .lineBroke, .removed] { #expect(other.whileItIsThere == other) }
        // The carrier saw the head of the answer, so whoever answers is there.
        #expect(await failure(Studio { _, _ in throw MachineFailure.lineTooSlow }) == .lineTooSlow)
    }

    @Test func aRefusalComesWithItsCodeAndWords() async throws {
        let studio = Studio(
            Turns.refuses(404, "not_found"), Turns.says(500, Data(#"{"error":{"code":"internal","message":7}}"#.utf8)), Turns.says(400, Data("[]".utf8)),
            Turns.says(404, Data()), Turns.says(200, Studio.refusal("not_found")), Turns.says(204, Data()))
        let first = try await attempt(studio)
        #expect(first.status == 404 && first.refusal?.code == "not_found" && first.refusal?.message == "About not_found.")
        let second = try await attempt(studio)
        #expect(second.refusal?.code == "internal" && second.refusal?.message == nil)
        // It is signed, and says nothing that this app knows.
        for _ in 0..<2 {
            guard case .unreadable = await failure(studio) else { Issue.record("read"); continue }
        }
        #expect(try await attempt(studio).refusal == nil, "a good answer has no refusal, whatever is in it")
        #expect(try await attempt(studio).body.isEmpty)
    }

    /// From the signature to the answer, by a clock that nobody can set.
    @Test func anAnswerHasTheAgeOfItsRequest() async throws {
        let studio = Studio(Turns.after(seconds: 12), { studio, request in
            studio.time.setWall(1_798_000_000_000)
            return studio.answer(request)
        })
        #expect(try await attempt(studio).age == .seconds(12))
        #expect(try await attempt(studio).age == .zero)
    }

    // MARK: A call that nobody waits for any more

    /// It gives nothing to anybody, but that the phone was removed counts.
    @Test func aCancelledCallStillTellsOfARemoval() async throws {
        for (refusal, expected) in [(nil, false), ("device_revoked", true)] {
            let studio = Studio { studio, request in
                withUnsafeCurrentTask { $0?.cancel() }
                return studio.answer(request)
            }
            studio.sender.refusal = refusal
            let came = await Task { await failure(studio) }.value
            #expect(came?.isRemoval == expected)
            if !expected { guard case .unreachable = came else { Issue.record("\(String(describing: came))"); continue } }
        }
    }

    /// Only the connection goes to this device. What is signed is the address of the link.
    @Test func theLinksAddressIsSigned() throws {
        let transport = NetworkTransport(loopbackPort: 4321)
        var request = URLRequest(url: URL(string: Studio.address + "/app/v1/search?q=%2B%C3%A9")!)
        request.setValue("x", forHTTPHeaderField: "Monad-Proof")
        let sent = transport.prepared(request, isStream: false)
        #expect(sent.url?.absoluteString == "http://127.0.0.1:4321/app/v1/search?q=%2B%C3%A9" && sent.allHTTPHeaderFields == request.allHTTPHeaderFields)
    }

    /// So a request that went out on one way is the same one for the computer when it comes on the other, and it takes no request twice.
    @Test func whatIsSignedIsTheSameOnBothWays() async throws {
        let studio = Studio()
        _ = try await attempt(studio, approval: approval)
        let request = try #require(studio.requests.first)
        let away = NetworkTransport().prepared(request, isStream: false)
        let home = NetworkTransport(home: HomeAddress(host: "192.168.50.20", port: 7333), signKey: Data()).prepared(request, isStream: false)
        #expect(away.url?.absoluteString == Studio.address + target && home.url?.absoluteString == "https://192.168.50.20:7333" + target)
        #expect(home.allHTTPHeaderFields == away.allHTTPHeaderFields && home.allHTTPHeaderFields?.count == 10)
        #expect(home.httpMethod == away.httpMethod && home.httpBody == away.httpBody && home.timeoutInterval == away.timeoutInterval)
        #expect(studio.opened.first?.asked.fields.request.address == Studio.address)
    }

    @Test func theClocksOfThePhoneGoOn() {
        let clock = PhoneClock.system
        let (wall, steady) = (clock.wall(), clock.steady())
        #expect(ProofForm.isTime(String(wall)) && abs(Date(timeIntervalSince1970: Double(wall) / 1000).timeIntervalSinceNow) < 60)
        for _ in 0..<1000 where clock.steady() == steady { usleep(100) }
        #expect(clock.steady() > steady)
    }

    @Test func whoThePhoneIsStaysOutOfLogs() {
        let studio = Studio()
        for text in [String(describing: studio.identity), String(reflecting: studio.identity), String(reflecting: studio.line)] {
            for secret in [studio.known.signKey, Base64URL.encode(studio.key.handle), studio.key.handle.description] { #expect(!text.contains(secret)) }
        }
    }
}
