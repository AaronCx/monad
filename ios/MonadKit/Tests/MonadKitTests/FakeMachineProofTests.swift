#if DEBUG
import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import MonadKit

/// The computer by one of its ways, without a phone that chooses.
private struct By: Transport {
    let machine: FakeMachine
    let way: FakeMachine.Way
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { try await machine.send(request, by: way) }
    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await machine.open(request, by: way) }
}

/// A phone that reads a code of this computer, and asks it with the real bytes.
private final class Phone: Sendable {
    let machine: FakeMachine
    let approvalKey = SoftwareKey()
    let requestKey = SoftwareRequestKey()
    let code: ProofLink
    private let state: Mutex<(item: PairingItem, record: PairingRecord?)>
    /// So much later than now, in milliseconds.
    private let later = Mutex<Int64>(0)
    private let way = Mutex(FakeMachine.Way.tailnet)

    init(_ machine: FakeMachine, code: String? = nil) async throws {
        self.machine = machine
        let text = if let code { code } else { await machine.openPairing() }
        self.code = try #require(ProofLink(text))
        let keys = PairingKeys(
            approval: PairingKey(handle: approvalKey.rawRepresentation, publicKey: approvalKey.publicKey),
            request: PairingKey(handle: requestKey.handle, publicKey: requestKey.publicKey))
        state = Mutex((try #require(PairingItem(text, readAt: PhoneClock.system.wall(), keys: keys)), nil))
    }

    var item: PairingItem { state.withLock { $0.item } }
    var clock: PhoneClock { PhoneClock(wall: { PhoneClock.system.wall() + self.later.withLock { $0 } }, steady: PhoneClock.system.steady) }
    var transport: By { By(machine: machine, way: way.withLock { $0 }) }
    func go(by way: FakeMachine.Way) { self.way.withLock { $0 = way } }
    var pairing: PairingLine { PairingLine(item, requestKey: requestKey, transport: transport, clock: clock) }

    /// Time goes by for both of them.
    func wait(_ time: Duration) async {
        later.withLock { $0 += time.components.seconds * 1000 }
        await machine.set(clockOffset: .milliseconds(later.withLock { $0 }))
    }

    /// Takes the code, and keeps what the computer adds to it.
    @discardableResult func ask() async throws -> PairingAnswer {
        let (answer, door) = await pairing.pair(name: "Duo", keyKind: "software")
        if case .requested(let random) = answer, let door { state.withLock { $0.item = $0.item.with(random: random, door: door) ?? $0.item } }
        return answer
    }
    func token() async -> PairingAnswer { await pairing.token(nil).answer }
    func approve(_ nonce: String) async throws -> PairingAnswer {
        let line = pairing
        let approval = try await Approval(nonce: nonce, signature: line.signature(for: nonce, by: approvalKey, reason: "Pair"))
        let answer = await line.token(approval).answer
        if case .paired(let device) = answer { state.withLock { $0.record = PairingRecord($0.item, deviceId: device) } }
        return answer
    }

    /// The whole way.
    func paired() async throws -> Phone {
        try await ask()
        #expect(await token() == .waiting)
        #expect(await machine.type(digits: try #require(item.digits)) == .done(try #require(item.doneDigits)))
        guard case .confirmed(let nonce) = await token(), case .paired = try await approve(nonce) else { throw URLError(.userAuthenticationRequired) }
        return self
    }

    var record: PairingRecord? { state.withLock { $0.record } }
    var id: String { record?.deviceId ?? "" }
    func line() throws -> ProvenLine {
        let record = try #require(state.withLock { $0.record })
        return ProvenLine(identity: ProofIdentity(code.computer, .device(record.deviceId), requestKey: requestKey), transport: transport, clock: clock)
    }
    func courier() async throws -> Courier { Courier(line: try line(), door: Door(await machine.door.id)) }

    /// What one attempt gets: its status and code, or whose answer it was not.
    func says(_ method: String, _ target: String, _ body: String? = nil, _ approval: Approval? = nil, door: String? = nil) async throws -> String {
        let open = await machine.door.id
        do {
            let proven = try await line().attempt(method, "/app/v1/\(target)", body: body.map { Data($0.utf8) }, approval: approval, door: door ?? open)
            return proven.refusal.map { "\(proven.status) \($0.code)" } ?? "\(proven.status)"
        } catch let error as MachineFailure {
            return "\(error)"
        }
    }
    func body(_ method: String, _ target: String, _ body: String? = nil) async throws -> JSONValue {
        let data = try await line().attempt(method, "/app/v1/\(target)", body: body.map { Data($0.utf8) }, approval: nil, door: machine.door.id).body
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }
    func approval(_ method: String, _ target: String, _ body: String, nonce: String) async throws -> Approval {
        let fields = SignedRequestFields(
            method: method, target: "/app/v1/\(target)", machineId: machine.id, subjectId: id, nonce: nonce, body: Data(body.utf8))
        return Approval(nonce: nonce, signature: try await approvalKey.sign(fields, reason: "Test"))
    }
    func nonce() async throws -> String { try #require(await body("POST", "challenge")["nonce"]?.string) }
}

/// The computer that is not there, asked by a phone that proves who it is.
@Suite(.timeLimit(.minutes(1))) struct FakeMachineProofTests {
    private static let notFound = "404 not_found"

    // MARK: The order

    /// All is wrong with it at first. One thing after the other is put right, and the next one is what is refused.
    @Test func theStandInRefusesInTheOrderOfTheContract() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Fix", mode: .fix)
        let gone = try await Phone(machine).paired()
        let old = await machine.door.id
        await machine.revokeAll()
        await machine.openDoor()
        let phone = try await Phone(machine).paired()
        await machine.set(login: "somebody@example.com")
        let now = PhoneClock.system.wall()
        let text = #"{"id":"m1","text":"Go"}"#
        let right = "sessions/\(session)/prompt"

        /// Who answers with which status and code.
        func answer(_ made: Made) async throws -> String {
            let (request, sealed) = try made.sealed(to: phone.code.computer)
            let (data, head) = try await machine.send(request)
            guard case .answer(let door, let number, let proof) = AnswerHead(head, toStream: false) else { return "unsigned \(head.statusCode)" }
            guard case .body(let body, _) = sealed.check(status: head.statusCode, door: door, answerNumber: number, proof: proof, sentBody: data) else {
                return "not proven \(head.statusCode)"
            }
            return "\(head.statusCode) \(Refusal(in: body)?.code ?? "")"
        }
        // Good for the message, and used up by the first request that gets as far as that.
        let approval = try await phone.approvalForNothing(right, text)
        var made = Made(
            target: "/app/v1/sessions/\(session)/nothing", body: text, sender: "0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b", door: old, now: now - 61_000, approval: approval,
            isSealed: false, hasItsBody: false, key: SoftwareRequestKey())
        #expect(try await answer(made) == "unsigned 401", "nobody")
        made.sender = gone.id
        #expect(try await answer(made) == "unsigned 401", "another key")
        made.key = gone.requestKey
        #expect(try await answer(made) == "409 door_changed")
        made.door = await machine.door.id
        #expect(try await answer(made) == "401 device_revoked")
        (made.sender, made.key) = (phone.id, phone.requestKey)
        #expect(try await answer(made) == "401 clock_differs")
        made.now = now
        #expect(try await answer(made) == "403 login_refused")
        // That one counted.
        #expect(try await answer(made) == "409 request_repeated")
        await machine.set(login: FakeMachine.login)
        made.number = ProofForm.random(16)
        #expect(try await answer(made) == "unsigned 401", "another body")
        (made.hasItsBody, made.number) = (true, ProofForm.random(16))
        #expect(try await answer(made) == "400 seal_refused")
        (made.isSealed, made.number) = (true, ProofForm.random(16))
        #expect(try await answer(made) == Self.notFound)
        (made.target, made.number) = ("/app/v1/\(right)?more=1", ProofForm.random(16))
        #expect(try await answer(made) == "400 invalid_request")
        (made.target, made.number) = ("/app/v1/\(right)", ProofForm.random(16))
        #expect(try await answer(made) == "401 nonce_refused")
        #expect(await machine.log(of: session).allSatisfy { $0.kind != .prompt }, "nothing ran until here")
        made.approval = try await phone.approval("POST", right, text, nonce: phone.nonce())
        made.number = ProofForm.random(16)
        #expect(try await answer(made) == "200 ")
        #expect(await machine.log(of: session).count { $0.kind == .prompt } == 1)
    }

    /// Whoever is known hears that there is no such route, and everybody else nothing.
    @Test func whatIsNotThereIsSaidSigned() async throws {
        let machine = FakeMachine(name: "Studio")
        let pairing = try await Phone(machine)
        try await pairing.ask()
        let waiting = ProvenLine(
            identity: ProofIdentity(pairing.code.computer, .pairing(pairing.code.pairingId), requestKey: pairing.requestKey), transport: machine)
        // The phone is known before anybody typed its digits, and may ask for the device and for nothing else.
        for (method, target) in [("GET", "machine"), ("POST", "challenge"), ("GET", "stream"), ("DELETE", "device")] {
            let said = try await waiting.attempt(method, "/app/v1/\(target)", body: nil, approval: nil, door: machine.door.id)
            #expect(said.status == 404 && said.refusal?.code == "not_found", "\(target)")
        }
        let phone = try await pairing.paired()
        for (method, target, body) in [
            ("GET", "nothing", nil), ("GET", "search?q=a", nil), ("GET", "sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b", nil), ("PUT", "device", "{}"),
            ("POST", "pair/token", #"{"pairingId":"x","reveal":"y"}"#), ("GET", "mixed", nil),
        ] { #expect(try await phone.says(method, target, body) == Self.notFound, "\(method) \(target)") }
        // The id of a device takes no code.
        #expect(try await phone.says("POST", "pair", "{}", door: ProofForm.noDoor) == "\(MachineFailure.stranger(status: 403))")
        // The words that are looked for are in the seal.
        await machine.tell("Tiles", turns: [("Why is the map slow?", [])])
        #expect(try await phone.body("POST", "search", #"{"q":"map","limit":5}"#)["hits"]?.array?.count == 1)
        for body in [#"{"limit":5}"#, #"{"q":"map","more":1}"#, "[]"] { #expect(try await phone.says("POST", "search", body) == "400 invalid_request") }
    }

    /// The two kinds of a refused approval are told apart on every route.
    @Test func aNumberIsRefusedOnlyBehindASignatureThatHolds() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Fix", mode: .fix)
        let phone = try await Phone(machine).paired()
        let (target, body) = ("sessions/\(session)/prompt", #"{"id":"m1","text":"Go"}"#)
        #expect(try await phone.says("POST", target, body) == "401 signature_required")
        let good = try await phone.approval("POST", target, body, nonce: phone.nonce())
        #expect(try await phone.says("POST", target, #"{"id":"m1","text":"Go on"}"#, good) == "401 signature_invalid")
        // Looking at it used it up.
        #expect(try await phone.says("POST", target, body, good) == "401 nonce_refused")
        let next = try await phone.approval("POST", target, body, nonce: phone.nonce())
        // The numbers go with the door.
        await machine.openDoor()
        #expect(try await phone.says("POST", target, body, next) == "401 nonce_refused")
        #expect(try await phone.says("POST", target, body, phone.approval("POST", target, body, nonce: phone.nonce())) == "200")
    }

    /// The number of a question answers that one and signs nothing else, and the same answer again gets what it got.
    @Test func anAnswerThatComesAgainGetsWhatItGot() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Ask")
        await machine.ask(
            ["title": "Run", "kind": "execute", "command": "ls", "folder": "~/code",
             "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]], in: session)
        let phone = try await Phone(machine).paired()
        let question = try #require(await phone.body("GET", "permissions")["questions"]?.array?.first)
        let (key, nonce, card) = try (#require(question["key"]?.string), #require(question["nonce"]?.string), #require(question["card"]?.string))
        let target = "sessions/\(session)/permissions/\(key)"
        let body = #"{"cardSha256":"\#(SHA256.hex(Data(card.utf8)))","choiceId":"n"}"#
        #expect(try await phone.says("POST", target, body, phone.approval("POST", target, body, nonce: phone.nonce())) == "401 nonce_refused")
        #expect(await machine.open().count == 1)
        let approval = try await phone.approval("POST", target, body, nonce: nonce)
        #expect(try await phone.says("POST", target, body, approval) == "200")
        #expect(await machine.open().isEmpty)
        #expect(try await phone.says("POST", target, body, approval) == "200")
        // Another body is another request.
        let other = #"{"cardSha256":"\#(SHA256.hex(Data(card.utf8)))","choiceId":"y"}"#
        #expect(try await phone.says("POST", target, other, phone.approval("POST", target, other, nonce: nonce)) == "401 nonce_refused")
        #expect(await machine.log(of: session).count { $0.kind == .permissionResolved } == 1)
    }

    /// An older number stops nothing, so with it a stop may come twice.
    @Test func aStopEndsTheTurnThatItNames() async throws {
        let machine = FakeMachine(name: "Studio") { _ in [.ask(title: "Wait", kind: "other")] }
        let session = await machine.tell("Long")
        let phone = try await Phone(machine).paired()
        await machine.work(on: "first", in: session)
        try await eventually("asks") { await machine.open().count == 1 }
        let first = try #require(await machine.log(of: session).last { $0.kind == .prompt }?.seq)
        let target = "sessions/\(session)/cancel"
        #expect(try await phone.body("POST", target, #"{"promptSeq":\#(first - 1)}"#)["id"]?.string == session)
        #expect(await machine.open().count == 1)
        for body in [#"{"promptSeq":0}"#, #"{"promptSeq":"1"}"#, #"{"seq":1}"#] { #expect(try await phone.says("POST", target, body) == "400 invalid_request") }
        #expect(try await phone.says("POST", target, #"{"promptSeq":\#(first)}"#) == "200")
        try await eventually("stopped") { await machine.summary(of: session)?.state == .idle }
        await machine.work(on: "second", in: session)
        try await eventually("asks again") { await machine.open().count == 1 }
        #expect(try await phone.says("POST", target, #"{"promptSeq":\#(first)}"#) == "200")
        #expect(await machine.open().count == 1)
        #expect(try await phone.says("POST", target, "{}") == "200")
        #expect(await machine.open().isEmpty)
    }

    /// Its row stays, so it hears why.
    @Test func aRemovedPhoneIsToldSo() async throws {
        let machine = FakeMachine(name: "Studio")
        let (first, second) = (try await Phone(machine).paired(), try await Phone(machine).paired())
        #expect(try await first.says("DELETE", "device") == "200")
        let removed = "\(MachineFailure.removed)"
        #expect(try await first.says("DELETE", "device") == removed)
        #expect(try await first.says("GET", "nothing") == removed)
        #expect(try await second.says("GET", "projects") == "200")
        // The id of its pairing is nobody's now.
        #expect(await first.token() == .stranger(status: 401))
        #expect(try await first.ask() == .stranger(status: 403))
        await machine.revokeAll()
        #expect(try await second.says("GET", "projects") == removed)
    }

    // MARK: Streams

    /// Reads a stream until it has seen `last`, and gives the names of what came.
    private func names(_ stream: ProvenStream, until last: String) async throws -> [String] {
        var names: [String] = []
        for _ in 0..<20_000 {
            guard let part = try await stream.next() else { break }
            guard case .event(let text) = part else { continue }
            names.append(String(decoding: text, as: UTF8.self).split(separator: "\n").first.map(String.init) ?? "")
            if names.last == "event: \(last)" { return names }
        }
        Issue.record("it ended after \(names.count) events without \(last)")
        return names
    }
    /// Reads on until it breaks.
    private func readOn(_ stream: ProvenStream) async throws {
        for _ in 0..<1000 { if try await stream.next() == nil { return } }
    }
    private func stream(_ phone: Phone, _ target: String = "stream") async throws -> ProvenStream {
        guard case .stream(let stream) = try await phone.line().open("/app/v1/\(target)", door: phone.machine.door.id) else { throw URLError(.badServerResponse) }
        return stream
    }

    /// The seal counts, so whatever goes into a stream has to go in one after the other.
    @Test func aThousandEventsWithSignsOfLifeBetweenAllOpen() async throws {
        let machine = FakeMachine(name: "Studio", keepalive: .microseconds(200))
        let phone = try await Phone(machine).paired()
        let stream = try await stream(phone)
        async let came = names(stream, until: "last")
        await withTaskGroup(of: Void.self) { all in
            for worker in 0..<4 {
                all.addTask {
                    for number in 0..<250 {
                        await machine.say("news-\(worker)", ["number": .integer(Int64(number))])
                        if number.isMultiple(of: 25) { try? await Task.sleep(for: .milliseconds(1)) }
                    }
                }
            }
        }
        await machine.say("last", [:])
        let names = try await came
        #expect(names.first == "event: hello" && names.count { $0.hasPrefix("event: news-") } == 1000)
        #expect(names.count { $0 == ": keepalive" } > 5)
    }

    @Test func aStreamBeginsWithItsProofAndEndsWithItsPhone() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Log", turns: [("Hello", [.say("Hi")])])
        let phone = try await Phone(machine).paired()
        let log = try await stream(phone, "sessions/\(session)/events?after=2")
        #expect(try await log.next() == .proven)
        for event in await machine.log(of: session).filter({ $0.seq > 2 }) {
            guard case .event(let text)? = try await log.next() else { Issue.record("no event"); return }
            #expect(String(decoding: text, as: UTF8.self).hasPrefix("id: \(event.seq)\nevent: event\n"))
        }
        // No other one is there.
        guard case .answer(let answer) = try await phone.line().open("/app/v1/sessions/\(UUID().uuidString.lowercased())/events?after=0", door: machine.door.id) else {
            Issue.record("a stream of nothing"); return
        }
        #expect(answer.refusal?.code == "not_found")
        // A removal ends what is open, also by the phone itself.
        #expect(try await phone.says("DELETE", "device") == "200")
        await #expect(throws: URLError.self) { try await readOn(log) }
    }

    // MARK: Pairing

    @Test func aPhoneIsPairedByTheTwoCodes() async throws {
        let machine = FakeMachine(name: "Studio")
        #expect(await machine.type(digits: "000000") == .refused("unknown_pairing"))
        let phone = try await Phone(machine)
        #expect(phone.code.address == machine.address && phone.code.machineId == machine.id)
        #expect(await machine.type(digits: "000000") == .refused("no_phone_yet"))
        #expect(try await phone.ask() == .requested(random: #require(phone.item.random)))
        // Without `reveal` nobody can say whether they fit, so that is no try.
        for _ in 0..<4 { #expect(await machine.type(digits: try #require(phone.item.digits)) == .refused("phone_not_ready")) }
        #expect(await phone.token() == .waiting)
        #expect(await machine.type(digits: "12345") == .refused("wrong_digits"))
        #expect(await machine.type(digits: try #require(phone.item.digits)) == .done(try #require(phone.item.doneDigits)))
        #expect(await machine.type(digits: try #require(phone.item.digits)) == .refused("not_waiting"))
        guard case .confirmed(let first) = await phone.token(), case .confirmed(let second) = await phone.token() else { Issue.record("not confirmed"); return }
        #expect(first != second)
        #expect(try await phone.approve(ProofForm.random(32)) == .refused(code: "nonce_refused"))
        guard case .paired(let device) = try await phone.approve(second) else { Issue.record("not paired"); return }
        #expect(phone.id == device)
        #expect(try await phone.body("GET", "machine")["id"]?.string == machine.id)
        // A lost answer costs nothing, also when time went by, and at another door.
        #expect(await phone.token() == .paired(deviceId: device))
        await phone.wait(.seconds(301))
        await machine.openDoor()
        #expect(await phone.token() == .paired(deviceId: device))
    }

    /// What a pairing leaves is all that the client needs.
    @Test func whoIsPairedCanAskAndSign() async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine).paired()
        let credentials = Credentials(try #require(phone.record))
        #expect(credentials.deviceId == phone.id && credentials.machineId == machine.id)
        // As it is kept on the phone.
        let kept = try JSONDecoder().decode(Credentials.self, from: JSONEncoder().encode(credentials))
        #expect(kept == credentials)
        let client = try #require(MachineClient(kept, key: phone.approvalKey, requestKey: phone.requestKey, transport: machine))
        #expect(try await client.machine().name == "Studio")
        let session = try await client.start(NewSession(projectId: nil, backend: "claude-acp", prompt: NewPrompt(text: "go"))).id
        #expect(await machine.log(of: session).contains { $0.kind == .prompt })
        #expect(await machine.requests.suffix(2) == ["POST /challenge", "POST /sessions"])
    }

    @Test func theSamePhoneMayAskAgainAndNobodyElse() async throws {
        let machine = FakeMachine(name: "Studio")
        let code = await machine.openPairing()
        let (first, second) = try await (Phone(machine, code: code), Phone(machine, code: code))
        let answer = try await first.ask()
        #expect(try await first.ask() == answer)
        #expect(try await second.ask() == .refused(code: "pairing_used"))
        // The keys fit, and what was fixed with them does not.
        let keys = PairingKeys(approval: first.item.keys.approval, request: first.item.keys.request)
        let other = try #require(PairingItem(code, readAt: first.item.readAt, keys: keys))
        #expect(await PairingLine(other, requestKey: first.requestKey, transport: machine).pair(name: "Duo", keyKind: "software").answer == .refused(code: "pairing_used"))
        // Nor for this phone, when somebody else is logged in on it.
        await machine.set(login: "somebody@example.com")
        #expect(try await first.ask() == .refused(code: "pairing_used"))
        await machine.set(login: FakeMachine.login)
        _ = try await first.paired()
        #expect(try await first.ask() == .refused(code: "pairing_used"))
        // Until its time is over, or the next one is opened. Then nobody knows the code any more.
        _ = await machine.openPairing()
        #expect(try await first.ask() == .stranger(status: 403))
        #expect(await first.token() == .paired(deviceId: first.id))
    }

    // MARK: Without Tailscale, and with it later

    private static let atHome = ["192.168.50.20", "10.0.0.7", "172.17.0.1", "10.9.8.7"].map { HomeAddress(host: $0, port: 7333) }
    private static let nowhere = "https://monad.invalid:7443"

    /// monadd builds the text of each proof with the address that the phone was paired with. So this one is not in Tailscale at first, gets there, has
    /// another name there and leaves it, and each phone goes on signing its own, whichever way it comes.
    @Test func eachPhoneSignsTheAddressOfItsPairing() async throws {
        let machine = FakeMachine(name: "Studio", hasTailscale: false)
        await machine.set(homes: Self.atHome)
        await machine.set(relay: "relay.example.net")
        let first = try await Phone(machine)
        #expect(first.code.address == Self.nowhere && machine.address == Self.nowhere)
        #expect(try await first.ask() == .nothing)
        first.go(by: .home)
        _ = try await first.paired()
        #expect(first.record?.address == Self.nowhere)
        /// What its list of ways has besides those at home, in its order.
        func others(_ phone: Phone) async throws -> [String] {
            let ways = try #require(await phone.body("GET", "machine")["ways"]?.array)
            #expect(ways.prefix(Self.atHome.count).allSatisfy { $0["kind"]?.string == "home" })
            return ways.dropFirst(Self.atHome.count).map { "\($0["kind"]?.string ?? "") \($0["host"]?.string ?? "")" }
        }
        #expect(try await others(first) == ["relay relay.example.net"])

        await machine.set(tailnet: "studio.tail0000ab.example.ts.net")
        let second = try await Phone(machine).paired()
        #expect(second.code.address == "https://studio.tail0000ab.example.ts.net:7443" && machine.address == Self.nowhere)
        for way in FakeMachine.Way.allCases {
            for phone in [first, second] { phone.go(by: way) }
            #expect(try await others(first) == ["tailnet studio.tail0000ab.example.ts.net", "relay relay.example.net"], "\(way)")
            #expect(try await others(second) == ["relay relay.example.net"], "\(way)")
        }
        // Whoever signs the address that it has now, and was paired with another one, is nobody.
        let record = try #require(first.record), now = second.code.address
        var other = Credentials(record)
        #expect(other.tailnetHost == nil)
        other.address = now
        #expect(other.tailnetHost == "studio.tail0000ab.example.ts.net")
        for way in FakeMachine.Way.allCases {
            let client = try #require(
                MachineClient(other, key: first.approvalKey, requestKey: first.requestKey, transport: By(machine: machine, way: way)))
            await #expect(throws: MachineFailure.stranger(status: 401), "\(way)") { _ = try await client.machine() }
        }

        await machine.set(tailnet: "studio-1.tail0000ab.example.ts.net")
        for phone in [first, second] { #expect(try await others(phone) == ["tailnet studio-1.tail0000ab.example.ts.net", "relay relay.example.net"]) }
        await machine.set(tailnet: nil)
        for phone in [first, second] {
            phone.go(by: .home)
            #expect(try await others(phone) == ["relay relay.example.net"])
            phone.go(by: .tailnet)
            #expect(try await phone.says("GET", "machine").contains("unreachable"))
        }
    }

    /// Nobody says at home who is logged in to Tailscale. Who came from there has no login that another one could differ from, and what was said through
    /// Tailscale is compared only there.
    @Test(arguments: [FakeMachine.Way.home, .tailnet]) func aLoginCountsOnlyWhereItIsSaid(at first: FakeMachine.Way) async throws {
        let machine = FakeMachine(name: "Studio")
        await machine.set(homes: Self.atHome)
        let phone = try await Phone(machine)
        phone.go(by: first)
        try await phone.ask()
        await machine.set(login: "somebody@example.com")
        let isOther = first == .tailnet
        phone.go(by: .tailnet)
        #expect(try await phone.ask() == (isOther ? .refused(code: "pairing_used") : .requested(random: #require(phone.item.random))))
        #expect(await phone.token() == (isOther ? .refused(code: "login_refused") : .waiting))
        phone.go(by: .home)
        #expect(try await phone.ask() == .requested(random: #require(phone.item.random)))
        _ = try await phone.paired()
        #expect(try await phone.says("GET", "machine") == "200")
        phone.go(by: .tailnet)
        #expect(try await phone.says("GET", "machine") == (isOther ? "403 login_refused" : "200"))
        await machine.set(login: FakeMachine.login)
        #expect(try await phone.says("GET", "machine") == "200")
    }

    /// The one on the screen says where the open door at home is, and the one to copy never does. Both are of one pairing.
    @Test func oneCodeHasTwoTexts() async throws {
        let studio = FakeMachine(name: "Studio")
        var (onScreen, toCopy) = await studio.openCode()
        #expect(onScreen == toCopy && ProofLink(onScreen)?.homes == [])
        // A name has no place in it, and neither has a fourth address.
        await studio.set(homes: [HomeAddress(host: "studio.local", port: 7333)] + Self.atHome)
        (onScreen, toCopy) = await studio.openCode()
        let (screen, copy) = (try #require(ProofLink(onScreen)), try #require(toCopy.flatMap(ProofLink.init)))
        #expect(screen.homes == Array(Self.atHome.prefix(3)) && copy.homes == [] && screen.isSamePairing(as: copy) && screen.address == studio.address)
        #expect(await ProofLink(studio.openPairing())?.homes == [])
        // There is nothing to copy where nobody could go with it.
        let shed = FakeMachine(name: "Shed", hasTailscale: false)
        await shed.set(homes: [Self.atHome[0]])
        let code = await shed.openCode()
        #expect(code.toCopy == nil && ProofLink(code.onScreen)?.address == Self.nowhere && ProofLink(code.onScreen)?.homes == [Self.atHome[0]])
        #expect(await ProofLink(shed.openPairing())?.homes == [Self.atHome[0]])
        await shed.set(tailnet: "shed.tail0000ab.example.ts.net")
        #expect(await shed.openCode().toCopy.flatMap(ProofLink.init)?.host == "shed.tail0000ab.example.ts.net")
    }

    /// monadd listens there only while it is of use to somebody.
    @Test func theDoorAtHomeIsOpenForAPhoneOrACode() async throws {
        let machine = FakeMachine(name: "Studio", hasTailscale: false)
        await machine.set(homes: Self.atHome)
        let signKey = try #require(Base64URL.decode(await machine.door.computer.signKey))
        func isThere() async -> Bool { await machine.isAtHome(Self.atHome[0], signKey) }
        #expect(await !isThere())
        let phone = try await Phone(machine)
        #expect(await isThere())
        // Five minutes are the code's, and one more is for whoever comes late.
        await phone.wait(.seconds(330))
        #expect(await isThere())
        await phone.wait(.seconds(31))
        #expect(await !isThere())
        phone.go(by: .home)
        #expect(try await phone.ask() == .nothing)
        let next = try await Phone(machine)
        await next.wait(.seconds(361))
        next.go(by: .home)
        _ = try await next.paired()
        await next.wait(.seconds(3600))
        #expect(await isThere())
    }

    @Test func anotherRevealIsNone() async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine)
        try await phone.ask()
        let line = ProvenLine(identity: ProofIdentity(phone.code.computer, .pairing(phone.code.pairingId), requestKey: phone.requestKey), transport: machine)
        for body in [
            #"{"pairingId":"\#(phone.code.pairingId)","reveal":"\#(ProofForm.random(32))"}"#, #"{"pairingId":"\#(phone.code.pairingId)"}"#,
            #"{"pairingId":"\#(machine.id)","reveal":"\#(phone.item.keys.reveal)"}"#,
            #"{"pairingId":"\#(phone.code.pairingId)","reveal":"\#(phone.item.keys.reveal)","more":"x"}"#,
        ] {
            let said = try await line.attempt("POST", "/app/v1/pair/token", body: Data(body.utf8), approval: nil, door: machine.door.id)
            #expect(said.status == 400 && said.refusal?.code == "invalid_request")
        }
        #expect(await machine.type(digits: try #require(phone.item.digits)) == .refused("phone_not_ready"))
    }

    /// Why a pairing ends, and that it is told for one more minute.
    @Test(arguments: ["wrong", "cancelled", "over"]) func anEndIsToldForAMinute(_ why: String) async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine)
        try await phone.ask()
        #expect(await phone.token() == .waiting)
        switch why {
        case "wrong":
            for left in [2, 1, 0] {
                #expect(await machine.type(digits: "none") == .refused("wrong_digits"))
                #expect(await phone.token() == (left > 0 ? .waiting : .refused(code: "pairing_failed")))
            }
            #expect(await machine.type(digits: try #require(phone.item.digits)) == .refused("not_waiting"))
        case "cancelled": await machine.cancelPairing()
        default:
            await phone.wait(.seconds(299))
            #expect(await phone.token() == .waiting)
            await phone.wait(.seconds(2))
        }
        let end = PairingAnswer.refused(code: why == "over" ? "pairing_expired" : "pairing_failed")
        #expect(await phone.token() == end)
        #expect(try await phone.ask() == end)
        await phone.wait(.seconds(50))
        #expect(await phone.token() == end)
        await phone.wait(.seconds(15))
        #expect(await phone.token() == .stranger(status: 401))
        #expect(try await phone.ask() == .stranger(status: 403))
    }

    /// A pairing ends with its door, and with the next one that is opened.
    @Test func anotherDoorDoesNotKnowThePairing() async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine)
        try await phone.ask()
        await machine.openDoor()
        #expect(await phone.token() == .stranger(status: 401))
        let second = try await Phone(machine)
        try await second.ask()
        _ = await machine.openPairing()
        #expect(await second.token() == .stranger(status: 401))
    }

    // MARK: What a test does with it

    /// One signed refusal, for the route that it names. Nothing ran then, unless the test says so.
    @Test func itRefusesOnceWhatATestNames() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Talk")
        let phone = try await Phone(machine).paired()
        let target = "sessions/\(session)/prompt"
        await machine.refuse("POST /sessions/*/prompt", 403, "not_writable")
        #expect(try await phone.says("GET", "sessions/\(session)") == "200")
        #expect(try await phone.says("POST", target, #"{"id":"m1","text":"Go"}"#) == "403 not_writable")
        #expect(await machine.log(of: session).allSatisfy { $0.kind != .prompt })
        await machine.refuse("POST /\(target)", 500, "internal", ran: true)
        #expect(try await phone.says("POST", target, #"{"id":"m1","text":"Go"}"#) == "500 internal")
        #expect(await machine.log(of: session).count { $0.kind == .prompt } == 1)
        #expect(try await phone.says("POST", target, #"{"id":"m1","text":"Go"}"#) == "200")
        await machine.refuse("GET /stream", 429, "too_many_streams", times: 2)
        for _ in 0..<2 {
            guard case .answer(let answer) = try await phone.line().open("/app/v1/stream", door: machine.door.id) else { Issue.record("a stream"); return }
            #expect(answer.refusal?.code == "too_many_streams")
        }
        #expect(try await stream(phone).next() == .proven)
    }

    /// Somebody passes it on twice, and the phone gets the second answer.
    @Test func itHearsARequestTwice() async throws {
        let machine = FakeMachine(name: "Studio")
        let session = await machine.tell("Talk")
        let phone = try await Phone(machine).paired()
        await machine.sayTwice("POST /sessions/*/prompt")
        #expect(try await phone.says("POST", "sessions/\(session)/prompt", #"{"id":"m1","text":"Go"}"#) == "409 request_repeated")
        #expect(await machine.log(of: session).count { $0.kind == .prompt } == 1)
        await machine.sayTwice("GET /stream")
        guard case .answer(let answer) = try await phone.line().open("/app/v1/stream", door: machine.door.id) else { Issue.record("a stream"); return }
        #expect(answer.refusal?.code == "request_repeated")
        #expect(try await phone.says("GET", "projects") == "200")
    }

    @Test func itsDoorItsClockAndItsLoginCanChange() async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine).paired()
        let old = await machine.door.id
        let open = try await stream(phone)
        #expect(try await open.next() == .proven)
        await machine.openDoor()
        await #expect(throws: URLError.self) { try await readOn(open) }
        #expect(try await phone.says("GET", "projects", door: old) == "409 door_changed")
        #expect(try await phone.says("GET", "projects") == "200")
        for offset in [-61, 61] {
            await machine.set(clockOffset: .seconds(offset))
            #expect(try await phone.says("GET", "projects") == "401 clock_differs")
        }
        await machine.set(clockOffset: .zero)
        await machine.set(login: "somebody@example.com")
        #expect(try await phone.says("GET", "projects") == "403 login_refused")
        await machine.set(login: FakeMachine.login)
        #expect(try await phone.says("GET", "projects") == "200")
    }

    /// What the computer does not say leaves no hole in the count, and half of an event is none.
    @Test func itsStreamsCanBeSilentAndCut() async throws {
        let machine = FakeMachine(name: "Studio")
        let phone = try await Phone(machine).paired()
        let stream = try await stream(phone)
        await machine.withhold("quiet")
        for name in ["quiet", "one", "quiet"] { await machine.say(name, [:]) }
        await machine.withhold(nil)
        await machine.say("quiet", [:])
        #expect(try await names(stream, until: "quiet") == ["event: hello", "event: one", "event: quiet"])
        await machine.cut()
        #expect(try await stream.next() == .progress)
        await #expect(throws: URLError.self) { try await stream.next() }
        await machine.say("late", [:])
        #expect(try await self.stream(phone).next() == .proven)
    }
}

extension Phone {
    /// Signed over a number that nobody gave out.
    fileprivate func approvalForNothing(_ target: String, _ body: String) async throws -> Approval {
        try await approval("POST", target, body, nonce: ProofForm.random(32))
    }
}
#endif
