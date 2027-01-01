import CryptoKit
import Foundation
import Testing

@testable import MonadKit

// MARK: What all of these need

/// Every key and number of a test comes from here, so that the digits are the same in every run.
extension Dice {
    fileprivate mutating func bytes(_ count: Int) -> Data { Data((0..<count).map { _ in UInt8.random(in: 0...255, using: &self) }) }
    fileprivate mutating func text(_ count: Int) -> String { Base64URL.encode(bytes(count)) }
    fileprivate mutating func chance(_ percent: Int) -> Bool { Int.random(in: 0..<100, using: &self) < percent }

    fileprivate mutating func id() -> String {
        let hex = bytes(16).map { String(format: "%02x", $0) }
        return [hex[0..<4], hex[4..<6], hex[6..<8], hex[8..<10], hex[10..<16]].map { $0.joined() }.joined(separator: "-")
    }

    fileprivate mutating func key() throws -> SoftwareKey { try SoftwareKey(rawRepresentation: bytes(32)) }

    fileprivate mutating func keys() throws -> PairingKeys {
        let (approval, request) = try (key(), key())
        return PairingKeys(approval: PairingKey(approval), request: PairingKey(request), reveal: text(32))
    }
}

extension PairingKey {
    fileprivate init(_ key: SoftwareKey) { self.init(handle: key.rawRepresentation, publicKey: key.publicKey) }
}

/// The key that a handle stands for, or nothing when there is none.
private func open(_: PairingKey.Use, _ handle: Data) -> Data? { try? SoftwareKey(rawRepresentation: handle).publicKey }

private let morning: Int64 = 1_800_000_000_000
private let address = "https://studio.example.ts.net:7332"

/// A computer that is paired already has another address than the code that is under way.
private let elsewhere = "https://tower.example.ts.net:7332"

private func link(_ dice: inout Dice, address: String = address, homes: [String] = []) throws -> String {
    let computer = try ProofComputer(signKey: dice.bytes(32), agreeKey: dice.bytes(32))
    let homes = homes.map { HomeAddress(host: $0, port: 7333) }
    return try #require(computer.link(address: address, pairingId: dice.id(), secret: dice.text(32), machineId: dice.id(), homes: homes))
}

private let nowhere = "https://monad.invalid:7443"

/// Where a computer at home answers, by one of the addresses in its code.
private let there = HomeAddress(host: "192.168.50.20", port: 7333), attic = HomeAddress(host: "10.0.0.7", port: 7333)

/// The text of the same pairing on the screen of a computer with a door at home, where `text` is the one to copy.
private func onScreen(_ text: String, _ homes: String = "192.168.50.20,10.0.0.7:7333") -> String {
    ProofLink.homePrefix + text.dropFirst(ProofLink.prefix.count) + "&h=" + homes
}

/// The text to copy, where `text` is the one on the screen.
private func toCopy(_ text: String) -> String {
    ProofLink.prefix + text.dropFirst(ProofLink.homePrefix.count).split(separator: "&").dropLast().joined(separator: "&")
}

/// The same pairing with one field from the link of another computer: somebody changed it on its way.
private func changed(_ text: String, _ field: String, _ dice: inout Dice) throws -> String {
    func parts(_ text: String) -> [Substring] { text.drop { $0 != "?" }.dropFirst().split(separator: "&") }
    let others = try parts(link(&dice, address: elsewhere))
    let mixed = parts(text).map { part in part.hasPrefix(field) ? others.first { $0.hasPrefix(field) }! : part }
    let changed = text.prefix { $0 != "?" } + "?" + mixed.joined(separator: "&")
    #expect(ProofLink(changed)?.pairingId == ProofLink(text)?.pairingId && changed != text, "\(field)")
    return changed
}

extension EndedCodes {
    /// As the flow looks for a code that it reads.
    fileprivate func has(_ code: String) -> Bool { ProofLink(code).map { has($0, code) } ?? false }
}

/// A Keychain that writes down what happens to it, and can fail.
private final class Shelf: SecretStore, @unchecked Sendable {
    struct Closed: Error {}
    var all: [String: Data] = [:]
    var log: [String] = []
    var isClosed = false

    func read(_ name: String) throws -> Data? { if isClosed { throw Closed() } else { all[name] } }

    func write(_ data: Data, as name: String) throws {
        log.append("write \(name)" + (isClosed ? ", not written" : ""))
        if isClosed { throw Closed() }
        all[name] = data
    }

    func delete(_ name: String) throws {
        log.append("delete \(name)" + (isClosed ? ", not deleted" : ""))
        if isClosed { throw Closed() }
        all[name] = nil
    }
}

// MARK: - What is stored

@Suite struct PairingItemTests {
    /// As it is after each of the writes.
    private func items() throws -> [PairingItem] {
        var dice = Dice(state: 1)
        let first = try #require(PairingItem(link(&dice), readAt: morning, keys: dice.keys()))
        let random = try #require(first.with(random: dice.text(32), door: dice.text(16)))
        let entry = random.withOneMoreEntry()
        let anotherDoor = try #require(entry.with(door: dice.text(16)))
        return [first, random, entry, anotherDoor, entry.withApprovalOut(), entry.withOneMoreEntry().withOneMoreEntry().withApprovalOut()]
    }

    @Test func goesThereAndBack() throws {
        let items = try items()
        for item in items { #expect(try PairingItem(item.data(), opening: open) == item) }
        #expect(items.map(\.entries) == [0, 0, 1, 1, 1, 3])
        #expect(items.map(\.approvalWentOut) == [false, false, false, false, true, true])
        #expect(items.map { $0.random == nil } == [true, false, false, false, false, false] && items[3].door != items[2].door)
        #expect(Set(items.map(\.commit)).count == 1 && Set(items.map(\.keys)).count == 1 && Set(items.map(\.text)).count == 1)
    }

    /// The digits are those of the bytes, and there are none before both sides have shown their number.
    @Test func theDigitsNeedBothNumbers() throws {
        let items = try items()
        #expect(items[0].digits == nil && items[0].doneDigits == nil)
        let item = items[1]
        let parts = try PairingParts(
            secret: item.link.secret, approvalKey: item.keys.approval.publicKey, requestKey: item.keys.request.publicKey, signKey: item.link.signKey,
            agreeKey: item.link.agreeKey, reveal: item.keys.reveal, random: #require(item.random))
        #expect(item.digits == parts.digits && item.digits?.count == 6 && item.doneDigits == parts.doneDigits && item.doneDigits?.count == 4)
        #expect(item.commit == PairingParts.commit(to: item.keys.reveal) && item.commit != nil)
    }

    @Test func itTakesOnlyWhatIsOfItsForm() throws {
        var dice = Dice(state: 2)
        let (text, keys) = try (link(&dice), dice.keys())
        #expect(PairingItem(text, readAt: morning, keys: keys) != nil)
        #expect(PairingItem(text + " ", readAt: morning, keys: keys) == nil)
        // Four keys are four.
        #expect(PairingItem(text, readAt: morning, keys: PairingKeys(approval: keys.approval, request: keys.approval)) == nil)
        #expect(PairingItem(text, readAt: morning, keys: PairingKeys(approval: PairingKey(handle: Data([1]), publicKey: Data([4])), request: keys.request)) == nil)
        let item = try #require(PairingItem(text, readAt: morning, keys: keys))
        #expect(item.with(random: dice.text(31), door: dice.text(16)) == nil && item.with(random: dice.text(32), door: "-") == nil)
        #expect(item.with(door: dice.text(16)) == nil, "a door alone")
        let whole = try #require(item.with(random: dice.text(32), door: dice.text(16)))
        #expect(whole.with(random: dice.text(32), door: dice.text(16)) == nil, "a second random")
        #expect(whole.with(door: "-") == nil)
        // The two numbers are new for each code.
        let (one, other) = (PairingKeys(approval: keys.approval, request: keys.request), PairingKeys(approval: keys.approval, request: keys.request))
        #expect(one.reveal != other.reveal && ProofForm.isBytes(one.reveal, 32))
    }

    /// The text of the screen and the one to copy, at each step. All else stays, and it is kept in the form of before.
    @Test func itTakesTheOtherTextOfItsCodeAndNoOther() throws {
        var dice = Dice(state: 6)
        for item in try items() {
            let next = try #require(item.with(text: onScreen(item.text)))
            #expect(next.text == onScreen(item.text) && next.link.homes.map(\.host) == ["192.168.50.20", "10.0.0.7"] && next != item)
            #expect(next.with(text: item.text) == item && item.with(text: item.text) == item)
            #expect(try PairingItem(next.data(), opening: open) == next && next.data() != item.data())
            let others = try [link(&dice), "", item.text + " ", onScreen(item.text) + "\n"] + ["u=", "s=", "m=", "k=", "a="].map { try changed(item.text, $0, &dice) }
            for other in others { #expect(item.with(text: other) == nil, "\(other)") }
            for other in others.suffix(5) { #expect(item.with(text: onScreen(other)) == nil, "\(other)") }
        }
    }

    /// Each field away, and each with something else in it.
    @Test(arguments: [
        "form": "2", "link": "\"monad-pair://v1?u=x\"", "readAt": "-1", "approvalKey": "\"AAAA\"", "requestKey": "\"AAAA\"", "reveal": "\"AAAA\"", "entries": "4",
        "random": "\"AAAA\"", "door": "\"-\"", "approvalWentOut": "null",
    ]) func whatIsNotWholeIsBroken(_ field: String, _ other: String) throws {
        let shelf = Shelf()
        let whole = try #require(items().last)
        let fields = try #require(JSONDecoder().decode(JSONValue.self, from: whole.data()).object)
        #expect(fields.count == 10 && fields[field] != nil)
        for changed in [nil, try JSONDecoder().decode(JSONValue.self, from: Data(other.utf8))] {
            var broken = fields
            broken[field] = changed
            let data = try JSONEncoder().encode(broken)
            #expect(PairingItem(data, opening: open) == nil, "\(field): \(other)")
            shelf.all[PairingItem.name] = data
            guard case .broken(let mark) = shelf.pairing(opening: open) else { Issue.record("not broken"); continue }
            // Its code ended too, so as much of it as is there is remembered.
            let code = field == "link" ? changed?.string : whole.text
            #expect(mark?.sha256 == code.map { code in (ProofLink(code).map { .init($0, readAt: 0) } ?? EndedCodes.Mark(text: code, readAt: 0)).sha256 })
        }
        shelf.all[PairingItem.name] = Data("{".utf8)
        #expect(shelf.pairing(opening: open) == .broken(nil))
    }

    /// Neither of them can be without what comes before it.
    @Test(arguments: [["random", "door"], ["random"], ["door"], ["entries"]]) func nothingIsThereBeforeItsStep(_ away: [String]) throws {
        let whole = try #require(items().last)
        var fields = try #require(JSONDecoder().decode(JSONValue.self, from: whole.data()).object)
        for field in away { fields[field] = field == "entries" ? .integer(0) : nil }
        #expect(try PairingItem(JSONEncoder().encode(fields), opening: open) == nil)
        fields["approvalWentOut"] = .bool(false)
        #expect(try (PairingItem(JSONEncoder().encode(fields), opening: open) != nil) == (away == ["entries"]))
    }

    @Test(arguments: PairingKey.Use.allCases) func aKeyThatDoesNotOpenBreaksIt(_ gone: PairingKey.Use) throws {
        let shelf = Shelf()
        let item = try items()[1]
        shelf.all[PairingItem.name] = try item.data()
        #expect(shelf.pairing(opening: open) == .item(item))
        guard case .broken = shelf.pairing(opening: { $0 == gone ? nil : open($0, $1) }) else { Issue.record("not broken"); return }
        // The phone was locked between the two.
        #expect(shelf.pairing { if $0 == gone { throw Shelf.Closed() } else { open($0, $1) } } == .noAnswer)
        #expect(shelf.all[PairingItem.name] != nil && shelf.log.isEmpty)
    }

    @Test func aLockedKeychainIsNoMissingItem() throws {
        let shelf = Shelf()
        #expect(shelf.pairing(opening: open) == .nothing && shelf.endedCodes() == EndedCodes())
        shelf.isClosed = true
        #expect(shelf.pairing(opening: open) == .noAnswer && shelf.endedCodes() == nil)
    }

    @Test func aCodeIsOverAfterFiveMinutesAndWhenTheClockGoesBack() {
        let times = [-1, 0, 1, 299_999, 300_000, 1_000_000].map { PairingItem.isOver(readAt: morning, now: morning + $0) }
        #expect(times == [true, false, false, false, true, true])
    }

    // MARK: Codes that ended

    @Test func aMarkStaysUntilAHundredNewerOnesAreThere() throws {
        var dice = Dice(state: 3)
        var ended = EndedCodes()
        let codes = try (0...101).map { _ in try link(&dice) }
        let links = try codes.map { try #require(ProofLink($0)) }
        #expect(!ended.has(codes[0]))
        // Read last of all by a clock that was wrong. It is the oldest one.
        ended.add(.init(links[0], readAt: morning * 2))
        for number in 1..<100 {
            ended.add(.init(links[number], readAt: Int64(number)))
            ended.add(.init(links[number], readAt: Int64(number)))
        }
        #expect(ended.has(codes[0]) && ended.marks.count == 100)
        #expect(try EndedCodes(ended.data()) == ended)
        #expect(!ended.has(codes[100]))
        ended.add(.init(links[100], readAt: 0))
        #expect(!ended.has(codes[0]) && ended.marks.count == 100)
        #expect(codes[1...100].allSatisfy(ended.has) && !ended.has(codes[101]))
        // Of its id and of nothing else in it, and the id cannot be read there.
        let text = try #require(String(data: ended.data(), encoding: .utf8)), id = links[1].pairingId
        #expect(ended.marks[0].readAt == 1 && ended.marks[0].sha256 == SHA256.hex(Data(id.utf8)) && !text.contains("monad-pair") && !text.contains(id))
    }

    /// Nobody writes there but this app. Without this a phone whose list broke would never be paired again.
    @Test func aBrokenListIsAnEmptyOne() {
        #expect(EndedCodes(Data("[".utf8)) == EndedCodes())
        let shelf = Shelf()
        shelf.all[EndedCodes.name] = Data()
        #expect(shelf.endedCodes() == EndedCodes())
    }

    // MARK: The record

    @Test func theRecordHasWhatTheItemHad() throws {
        let items = try items()
        var dice = Dice(state: 4)
        let (item, device) = (items[4], dice.id())
        let record = try #require(PairingRecord(item, deviceId: device))
        #expect(record.machineId == item.link.machineId && record.address == address && record.deviceId == device && record.name == "studio")
        #expect(record.signKey == item.link.signKey && record.agreeKey == item.link.agreeKey && record.door == item.door)
        #expect(record.approvalKey == item.keys.approval.handle && record.requestKey == item.keys.request.handle)
        #expect(PairingRecord(item, deviceId: device.uppercased()) == nil && PairingRecord(items[0], deviceId: device) == nil)
        // At home nobody has checked its name in Tailscale. Until the computer says its own, it has the address that answered.
        #expect(PairingRecord(item, deviceId: device, at: there)?.name == "192.168.50.20")
        let code = try link(&dice, address: nowhere, homes: ["10.0.0.7", "192.168.50.20"])
        let atHome = try #require(PairingItem(code, readAt: morning, keys: dice.keys())?.with(random: dice.text(32), door: dice.text(16)))
        let its = try #require(PairingRecord(atHome, deviceId: device, at: there))
        #expect(its.name == "192.168.50.20" && its.address == nowhere)
        // Never "192", which is the first part of an address.
        #expect(PairingRecord(atHome, deviceId: device)?.name == "10.0.0.7 or 192.168.50.20")
    }

    @Test func nothingIsInADescription() throws {
        let item = try #require(items().last)
        var dice = Dice(state: 5)
        let things: [Any] = try [item, item.keys, item.keys.approval, item.link, StoredPairing.item(item), #require(PairingRecord(item, deviceId: dice.id()))]
        for thing in things { expectNoSecret(of: item, in: thing) }
    }
}

/// Looks for the secret, `reveal`, the handles and the digits in all that a log or a debugger could show.
private func expectNoSecret(of item: PairingItem, in thing: Any) {
    var dumped = ""
    dump(thing, to: &dumped)
    let handles = [item.keys.approval.handle, item.keys.request.handle]
    let texts = [item.link.secret, item.keys.reveal, item.text, item.digits, item.doneDigits].compactMap { $0 }
    let secrets = texts + handles.flatMap { [$0.base64EncodedString(), Base64URL.encode($0), "\($0 as NSData)"] }
    for text in ["\(thing)", String(reflecting: thing), dumped] {
        #expect(!secrets.contains { text.contains($0) }, "\(type(of: thing))")
        #expect(!text.contains("32 bytes"), "a handle in \(type(of: thing))")
    }
}

// MARK: - The flow

/// Does what the flow wants of the Keychain, one after the other, and writes down all that it wants. It does it at once, unless the
/// test wants something to happen in between. What goes to the computer, to the finger or to the clock waits for the test.
private struct Phone {
    let shelf = Shelf()
    var flow = PairingFlow(takesAnyHost: false)
    var now = morning
    var dice: Dice
    /// What was done, in its order.
    var log: [String] = []
    /// What the flow wants and nobody has done yet, with the time when it wanted it.
    var rest: [(effect: PairingFlow.Effect, at: Int64)] = []
    /// Each effect waits for `step`.
    var isByHand = false
    /// The four digits whose entry is not written yet. Only `enter` says them.
    var typed: String?
    /// The numbers of the questions that went out since the app was started.
    var asked: [Int] = []
    /// What waits for an answer from outside.
    var open: PairingFlow.Effect?
    /// The item as the Keychain has it.
    var item: PairingItem?
    var records: [PairingRecord] = []
    /// The names of the computers that are paired here, by their ids, and whether the codes that name them have other keys.
    var paired: [String: String] = [:]
    var hasOtherKeys = false
    var hasNoKeys: PairingFlow.MadeKeys?
    /// The approvals that went out, and the time for which a waking was asked.
    var approvals: [Approval] = []
    var wake: Int64?
    /// After how many effects the app ends, and which write fails.
    var effects = 0
    var endsAfter = Int.max
    /// The last effect went out, and its answer will meet nobody.
    var isEnding = false
    var writes = 0
    var failsAt = Int.max
    /// Looks at each effect before it is done.
    var watch: Watch?

    init(seed: UInt64) { dice = Dice(state: seed) }

    var ended: EndedCodes { shelf.all[EndedCodes.name].map(EndedCodes.init) ?? EndedCodes() }

    mutating func send(_ event: PairingFlow.Event) {
        let run = effects
        tell(event)
        while !isByHand, !rest.isEmpty {
            let result = doTheNext()
            if run < endsAfter, effects >= endsAfter {
                // What went to somebody else still has to come there.
                guard open != nil else { return start() }
                isEnding = true
            }
            if let result { tell(result) }
        }
    }

    /// Does the next effect by hand.
    mutating func step() { if let result = doTheNext() { tell(result) } }

    /// Does by hand all that waits, and what comes of it.
    mutating func finish() { while !rest.isEmpty { step() } }

    private mutating func tell(_ event: PairingFlow.Event) {
        let wanted = flow.on(event, now: now)
        rest += wanted.map { ($0, now) }
        watch?.look(at: flow, wanting: wanted, item: item, now: now, open: open, isIdle: rest.isEmpty)
    }

    private mutating func doTheNext() -> PairingFlow.Event? {
        let ((effect, at), ended) = (rest.removeFirst(), ended)
        watch?.look(at: effect, item: item, ended: ended, now: at, state: flow.state, open: open)
        effects += 1
        return perform(effect)
    }

    /// The app is started, or it was ended and is started again: nothing is left but the Keychain.
    mutating func start() {
        (flow, open, wake, isEnding) = (PairingFlow(takesAnyHost: false), nil, nil, false)
        (rest, typed, asked) = ([], nil, [])
        watch?.appWasStarted()
        send(.returned)
    }

    var isAsking: Bool { open?.asksFor != nil }

    private mutating func isWritten(_ data: () throws -> Data, as name: String) -> Bool {
        writes += 1
        if writes == failsAt { log.append("fails:"); return false }
        do { try shelf.write(data(), as: name) } catch { log.append("fails:"); return false }
        return true
    }

    private mutating func perform(_ effect: PairingFlow.Effect) -> PairingFlow.Event? {
        switch effect {
        case .readStore:
            log.append("read")
            let stored = shelf.pairing(opening: MonadKitTests.open)
            if case .item(let found) = stored { item = found }
            return .stored(stored, shelf.endedCodes())
        case .makeKeys(let link, let number):
            log.append("keys")
            return .made(hasNoKeys ?? .keys(try! dice.keys(), replacing: paired[link.machineId].map { ($0, hasOtherKeys) }), number: number)
        case .writeItem(let next, let number):
            let isDone = isWritten(next.data, as: PairingItem.name)
            if next.entries > (item?.entries ?? 0) {
                // The flow compares it as soon as it hears that it is written. An entry that was not written says nothing.
                if isDone { watch?.fitted = typed == next.doneDigits ? next.link.pairingId : nil }
                typed = nil
            }
            if isDone { item = next }
            log.append(next.approvalWentOut ? "approval" : next.entries > 0 ? "entry \(next.entries)" : next.random != nil ? "random" : "item")
            return .wrote(isDone, number: number)
        case .writeEnded(let ended, let number):
            let isDone = isWritten(ended.data, as: EndedCodes.name)
            log.append("mark")
            return .wrote(isDone, number: number)
        case .writeRecord(let record, let number):
            let isDone = isWritten({ Data() }, as: "computers")
            if isDone { records.append(record) }
            log.append("record")
            return .wrote(isDone, number: number)
        case .deleteItem(let number):
            writes += 1
            let isDone = writes != failsAt && (try? shelf.delete(PairingItem.name)) != nil
            if isDone { item = nil } else { log.append("fails:") }
            log.append("delete")
            return .wrote(isDone, number: number)
        case .askPair(_, let number):
            log.append("ask pair")
            asked.append(number)
        case .askToken(_, let approval, let number):
            log.append(approval == nil ? "ask token" : "ask with approval")
            approvals += approval.map { [$0] } ?? []
            asked.append(number)
        case .approve: log.append("finger")
        case .pause(let time, _): log.append("pause \(time.components.seconds)")
        case .wake(let at):
            wake = at
            return nil
        }
        open = effect
        return nil
    }

    /// As it is when a part of the stored item was lost, but not the code.
    mutating func breakItem() throws {
        guard let data = shelf.all[PairingItem.name], var fields = try JSONDecoder().decode(JSONValue.self, from: data).object else { return }
        fields["reveal"] = nil
        shelf.all[PairingItem.name] = try JSONEncoder().encode(fields)
    }

    // MARK: From outside

    /// `at`: where it came from, when that was at home.
    mutating func answer(_ answer: PairingAnswer, door: String? = nil, at home: HomeAddress? = nil) {
        if isEnding { return start() }
        switch open {
        case .askPair(let item, let number), .askToken(let item, _, let number):
            open = nil
            watch?.heard(answer, at: home, of: item)
            send(.answered(answer, door: door ?? self.item?.door, at: home, number: number))
        default: Issue.record("nothing was asked, \(flow.state)")
        }
    }

    mutating func finger(_ result: PairingFlow.Finger? = nil) {
        if isEnding { return start() }
        guard case .approve(_, _, let number) = open else { Issue.record("no finger was asked for, \(flow.state)"); return }
        open = nil
        send(.approved(result ?? .signed(dice.text(64)), number: number))
    }

    /// Lets the pause go by.
    mutating func pause() {
        if isEnding { return start() }
        guard case .pause(let time, let number) = open else { Issue.record("there is no pause, \(flow.state)"); return }
        open = nil
        now += time.components.seconds * 1000
        send(.pauseIsOver(number: number))
    }

    /// What was done since the last time that somebody looked.
    mutating func news() -> [String] {
        defer { log = [] }
        return log
    }
}

extension PairingFlow.Effect {
    /// The item with which the computer is asked.
    fileprivate var asked: PairingItem? {
        switch self {
        case .askPair(let item, _), .askToken(let item, _, _): item
        default: nil
        }
    }
    /// The pairing of a question to the computer.
    fileprivate var asksFor: String? { asked?.link.pairingId }
}

/// How far a pairing is, before the next answer.
private enum Place: CaseIterable {
    case asking, revealing, comparing, confirming, approving, finishing, asksAgain, late
}

extension Phone {
    /// A phone that came as far as this, with nothing in its log. With `homes` its code came from the screen.
    static func at(_ place: Place, seed: UInt64 = 7, address: String = address, homes: [String] = []) throws -> Phone {
        var phone = Phone(seed: seed)
        phone.start()
        #expect(phone.flow.state == .scan)
        phone.send(.read(try link(&phone.dice, address: address, homes: homes), from: homes.isEmpty ? .text : .camera))
        for next in Place.allCases.prefix(while: { $0 != place }) { try phone.goOn(from: next) }
        _ = phone.news()
        return phone
    }

    mutating func goOn(from place: Place) throws {
        switch place {
        case .asking: answer(.requested(random: dice.text(32)), door: dice.text(16))
        case .revealing: answer(.waiting)
        case .comparing: send(.entered(try #require(item?.doneDigits)))
        case .confirming: answer(.confirmed(nonce: dice.text(32)))
        case .approving: finger()
        case .finishing:
            answer(.nothing)
            pause()
        case .asksAgain:
            now = morning + PairingItem.life
            send(.timeWentBy)
        case .late: break
        }
    }

    /// Four digits that are not the right ones.
    var wrongDigits: String { item?.doneDigits == "0000" ? "0001" : "0000" }
}

private func state(_ place: Place, _ phone: Phone) -> PairingFlow.State {
    switch place {
    case .asking: .asking
    case .revealing: .revealing
    case .comparing: .comparing(digits: phone.item?.digits ?? "", triesLeft: 3)
    case .confirming: .confirming(isLate: false)
    case .approving: .approving
    case .finishing, .asksAgain: .finishing(isLate: false)
    case .late: .finishing(isLate: true)
    }
}

@Suite struct PairingFlowTests {
    // MARK: The good way

    /// Each thing is written before the step that needs it, and the item goes last.
    @Test func everythingIsWrittenBeforeTheStepThatNeedsIt() throws {
        var phone = Phone(seed: 1)
        #expect(phone.flow.state == .opening)
        phone.start()
        #expect(phone.flow.state == .scan && phone.flow.notice == nil && phone.news() == ["read"])
        let code = try link(&phone.dice)
        phone.send(.read(" \(code)\n"))
        #expect(phone.flow.state == .asking && phone.news() == ["keys", "item", "ask pair"])
        #expect(phone.item?.text == code && phone.item?.readAt == morning && phone.wake == morning + 300_000 && phone.flow.host == "studio.example.ts.net")
        let (random, door) = (phone.dice.text(32), phone.dice.text(16))
        phone.answer(.requested(random: random), door: door)
        #expect(phone.flow.state == .revealing && phone.news() == ["random", "ask token"])
        #expect(phone.item?.random == random && phone.item?.door == door)
        phone.answer(.waiting)
        let item = try #require(phone.item)
        #expect(try phone.flow.state == .comparing(digits: #require(item.digits), triesLeft: 3) && phone.news() == [])
        phone.send(.entered(try #require(item.doneDigits)))
        #expect(phone.flow.state == .confirming(isLate: false) && phone.news() == ["entry 1", "ask token"])
        let nonce = phone.dice.text(32)
        phone.answer(.confirmed(nonce: nonce))
        guard case .approve(_, nonce, _) = phone.open else { Issue.record("\(phone.flow.state)"); return }
        #expect(phone.flow.state == .approving && phone.news() == ["finger"])
        let signature = phone.dice.text(64)
        phone.finger(.signed(signature))
        #expect(phone.flow.state == .finishing(isLate: false) && phone.news() == ["approval", "ask with approval"])
        #expect(phone.approvals == [Approval(nonce: nonce, signature: signature)])
        let device = phone.dice.id()
        phone.answer(.paired(deviceId: device))
        #expect(phone.flow.state == .done(name: "studio") && phone.news() == ["record", "mark", "delete"])
        #expect(phone.records == [try #require(PairingRecord(item, deviceId: device))])
        #expect(phone.shelf.all[PairingItem.name] == nil && phone.ended.has(code) && !phone.flow.isHeld && phone.flow.trouble == nil)
    }

    /// The states of the way are where the other tests think that they are.
    @Test(arguments: Place.allCases) fileprivate func aPlaceIsWhereItSays(_ place: Place) throws {
        let phone = try Phone.at(place)
        #expect(phone.flow.state == state(place, phone) && !phone.flow.isHeld)
        #expect((phone.item?.approvalWentOut == true) == [.finishing, .asksAgain, .late].contains(place))
    }

    // MARK: Reading a code

    @Test func whatIsNoCodeChangesNothing() throws {
        var phone = Phone(seed: 2)
        phone.start()
        _ = phone.news()
        let elsewhere = try link(&phone.dice, address: "https://monad.example:7332")
        let old = "monad-pair://v1?u=https://studio.example.ts.net:7332&p=x&s=y&m=z"
        for (text, notice) in [("", PairingNotice.noLink), ("https://example.com", .noLink), (old, .olderMonad), (elsewhere, .notInTailnet), (elsewhere + "x", .noLink)] {
            phone.send(.read(text))
            #expect(phone.flow.notice == notice && phone.flow.state == .scan && phone.news() == [], "\(text)")
        }
        // Only for a test's monadd.
        var debug = PairingFlow(takesAnyHost: true)
        _ = debug.on(.stored(.nothing, EndedCodes()), now: morning)
        #expect(!debug.on(.read(elsewhere), now: morning).isEmpty && debug.notice == nil)
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.notice == nil && phone.flow.state == .asking)
    }

    /// The camera sees it many times in a second. The keys were never used, so nothing is left of the code.
    @Test(arguments: [0, 1, 2]) func aCodeThatCannotBeKeptIsNotTaken(_ how: Int) throws {
        var phone = Phone(seed: 3)
        phone.start()
        let code = try link(&phone.dice)
        switch how {
        case 0: phone.hasNoKeys = .noKey
        case 1: phone.hasNoKeys = .noAnswer
        default: phone.shelf.isClosed = true
        }
        _ = phone.news()
        for _ in 0..<10 {
            phone.send(.read(code))
            phone.now += 100
        }
        #expect(phone.flow.state == .scan && phone.flow.notice == (how == 0 ? .noKey : .keychain) && phone.open == nil)
        #expect(phone.news() == (how == 2 ? ["keys", "fails:", "item"] : ["keys"]))
        (phone.hasNoKeys, phone.shelf.isClosed) = (nil, false)
        phone.now += 2_000
        phone.send(.read(code))
        #expect(phone.flow.state == .asking && phone.flow.notice == nil && phone.item?.readAt == morning + 3_000 && !phone.ended.has(code))
    }

    @Test(arguments: [false, true]) func aComputerThatIsPairedIsAskedFor(hasOtherKeys: Bool) throws {
        var phone = Phone(seed: 4)
        phone.hasOtherKeys = hasOtherKeys
        phone.start()
        let code = try link(&phone.dice)
        phone.paired = [try #require(ProofLink(code)).machineId: "Studio"]
        _ = phone.news()
        phone.send(.read(code))
        #expect(phone.flow.state == .replace(name: "Studio", host: "studio.example.ts.net", hasOtherKeys: hasOtherKeys) && phone.news() == ["keys"])
        phone.send(.read(code))
        phone.send(.mayReplace(false))
        #expect(phone.flow.state == .scan && phone.news() == [] && phone.item == nil && phone.shelf.log.isEmpty)
        // The camera still looks at it.
        phone.send(.read(code))
        #expect(phone.flow.state == .scan && phone.news() == [])
        phone.now += 3_000
        phone.send(.read(code))
        phone.now += 60_000
        phone.send(.mayReplace(true))
        #expect(phone.flow.state == .asking && phone.news() == ["keys", "item", "ask pair"])
        // The five minutes began with the reading.
        #expect(phone.item?.readAt == morning + 3_000)
    }

    @Test(arguments: [false, true]) func aQuestionThatWaitedTooLongIsOver(hasOtherKeys: Bool) throws {
        var phone = Phone(seed: 5)
        phone.hasOtherKeys = hasOtherKeys
        phone.start()
        let code = try link(&phone.dice)
        phone.paired = [try #require(ProofLink(code)).machineId: "Studio"]
        phone.send(.read(code))
        phone.now += 300_000
        phone.send(.mayReplace(true))
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.over) && phone.item == nil && phone.open == nil)
        // It was never written, so it is no code that ended. The camera still sees it, and the question does not come back at once.
        phone.now += 33
        phone.send(.read(code))
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.over) && !phone.ended.has(code))
    }

    // MARK: Asking

    /// Whoever changed the link would look for another `random` once he saw `reveal`.
    @Test func aRandomThatIsNotStoredIsWrittenAgainAndNotAskedForAgain() throws {
        var phone = try Phone.at(.asking)
        phone.shelf.isClosed = true
        let random = phone.dice.text(32)
        phone.answer(.requested(random: random), door: phone.dice.text(16))
        #expect(phone.flow.state == .storingRandom && phone.flow.isHeld && phone.flow.trouble == .keychain && phone.news() == ["fails:", "random"])
        phone.send(.returned)
        phone.send(.tryAgain)
        #expect(phone.flow.state == .storingRandom && phone.flow.isHeld && phone.news() == ["fails:", "random"])
        phone.shelf.isClosed = false
        phone.send(.tryAgain)
        #expect(phone.flow.state == .revealing && !phone.flow.isHeld && phone.flow.trouble == nil && phone.news() == ["random", "ask token"])
        #expect(phone.item?.random == random)
    }

    @Test(arguments: [false, true]) func confirmedBeforeTheFourIsOnlyWaiting(_ isConfirmed: Bool) throws {
        var phone = try Phone.at(.revealing)
        phone.answer(isConfirmed ? .confirmed(nonce: phone.dice.text(32)) : .waiting)
        #expect(phone.flow.state == state(.comparing, phone) && phone.news() == [] && phone.open == nil)
    }

    /// What does not belong to the question, or is not of its form, says nothing.
    @Test func anAnswerToAnotherQuestionIsUnreadable() throws {
        let id = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f"
        let asking: [PairingAnswer] = [.waiting, .confirmed(nonce: String(repeating: "A", count: 43)), .requested(random: "AAAA")]
        for (place, answers) in [
            (Place.asking, asking), (.revealing, [.requested(random: String(repeating: "A", count: 43))]),
            (.confirming, [.confirmed(nonce: "AAAA"), .requested(random: String(repeating: "A", count: 43))]),
            (.finishing, [.confirmed(nonce: "AAAA"), .paired(deviceId: id.uppercased()), .requested(random: String(repeating: "A", count: 43))]),
        ] {
            for answer in answers {
                var phone = try Phone.at(place)
                let before = phone.item
                phone.answer(answer, door: phone.dice.text(16))
                #expect(phone.flow.state == state(place, phone) && phone.flow.trouble == .unreadable && phone.flow.isHeld && phone.open == nil)
                #expect(phone.item?.random == before?.random && phone.item?.approvalWentOut == before?.approvalWentOut)
            }
        }
        var phone = try Phone.at(.asking)
        phone.answer(.requested(random: phone.dice.text(32)), door: "-")
        #expect(phone.flow.trouble == .unreadable && phone.item?.random == nil)
    }

    /// Only the approval key makes a device, so this did not come from the computer.
    @Test(arguments: [Place.asking, .revealing, .confirming]) fileprivate func pairedBeforeTheApprovalIsNotByUs(_ place: Place) throws {
        var phone = try Phone.at(place)
        phone.answer(.paired(deviceId: phone.dice.id()))
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.notByUs) && phone.records.isEmpty && phone.news() == ["mark", "delete"])
    }

    // MARK: The four digits

    @Test func onlyFourDigitsAreAnEntry() throws {
        var phone = try Phone.at(.comparing)
        let before = phone.flow.state
        for text in ["", "042", "04277", "042a", "+427", " 427", "4 27", "0427\n", "\u{0660}\u{0664}\u{0662}\u{0667}", "\u{FF10}427", "042\u{0967}", "0427\u{0301}"] {
            phone.send(.entered(text))
            #expect(phone.flow.state == before && phone.flow.trouble == nil && phone.news() == [], "\(text)")
        }
    }

    /// Ended between the two, an entry would be free otherwise.
    @Test func anEntryCountsBeforeItIsCompared() throws {
        var phone = try Phone.at(.comparing)
        let right = try #require(phone.item?.doneDigits)
        phone.shelf.isClosed = true
        for digits in [right, phone.wrongDigits, right] {
            phone.send(.entered(digits))
            // Not counted, not compared: it does not say whether they fit.
            #expect(phone.flow.state == state(.comparing, phone) && phone.flow.trouble == .keychain && phone.news() == ["fails:", "entry 1"])
        }
        phone.shelf.isClosed = false
        phone.effects = 0
        phone.endsAfter = 1
        phone.send(.entered(phone.wrongDigits))
        #expect(phone.item?.entries == 1 && phone.flow.state == .revealing)
        phone.answer(.waiting)
        #expect(phone.flow.state == .comparing(digits: phone.item?.digits ?? "", triesLeft: 2))
    }

    @Test func threeEntriesAreAll() throws {
        for fitsAt in 1...4 {
            var phone = try Phone.at(.comparing)
            let digits = try #require(phone.item?.digits)
            for entry in 1..<min(fitsAt, 4) {
                phone.send(.entered(phone.wrongDigits))
                guard entry < 3 else { break }
                #expect(phone.flow.state == .comparing(digits: digits, triesLeft: 3 - entry) && phone.flow.trouble == .wrongDigits)
                #expect(phone.news() == ["entry \(entry)"])
            }
            if fitsAt < 4 {
                phone.send(.entered(try #require(phone.item?.doneDigits)))
                #expect(phone.flow.state == .confirming(isLate: false) && phone.flow.trouble == nil && phone.news() == ["entry \(fitsAt)", "ask token"])
            } else {
                #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.threeEntries) && phone.news() == ["entry 3", "mark", "delete"])
            }
        }
    }

    @Test func theComputerShowsNoCode() throws {
        var phone = try Phone.at(.comparing)
        phone.send(.computerShowsNoCode)
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.noCode) && phone.news() == ["mark", "delete"] && phone.flow.host == nil)
        // Only while the digits are there.
        for place in Place.allCases where place != .comparing {
            var phone = try Phone.at(place)
            phone.send(.computerShowsNoCode)
            phone.send(.entered(phone.item?.doneDigits ?? "0000"))
            #expect(phone.flow.state == state(place, phone) && phone.news() == [])
        }
    }

    // MARK: The approval

    @Test func waitingAfterTheFourIsAskedAgainWithAPause() throws {
        var phone = try Phone.at(.confirming)
        phone.answer(.waiting)
        #expect(phone.flow.state == .confirming(isLate: false) && !phone.flow.isHeld && phone.flow.trouble == nil && phone.news() == ["pause 2"])
        phone.pause()
        #expect(phone.news() == ["ask token"])
    }

    /// The person looks for the finger, so nothing is asked before a tap, and then for a fresh number.
    @Test func whoDoesNotConfirmIsAskedAfterATap() throws {
        var phone = try Phone.at(.approving)
        phone.finger(.notConfirmed)
        #expect(phone.flow.state == .confirming(isLate: false) && phone.flow.isHeld && phone.flow.trouble == .notConfirmed && phone.news() == [] && phone.open == nil)
        phone.send(.returned)
        #expect(phone.news() == [] && phone.item?.approvalWentOut == false)
        phone.send(.tryAgain)
        #expect(phone.flow.state == .confirming(isLate: false) && !phone.flow.isHeld && phone.news() == ["ask token"])
        try phone.goOn(from: .confirming)
        #expect(phone.flow.state == .approving)
        phone.finger(.keyGone)
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.keyGone) && phone.news() == ["finger", "mark", "delete"])
    }

    @Test func anApprovalThatIsNotMarkedDoesNotGoOut() throws {
        var phone = try Phone.at(.approving)
        phone.shelf.isClosed = true
        phone.finger()
        #expect(phone.flow.state == .confirming(isLate: false) && phone.flow.isHeld && phone.flow.trouble == .keychain && phone.news() == ["fails:", "approval"])
        phone.shelf.isClosed = false
        phone.send(.tryAgain)
        #expect(phone.news() == ["ask token"] && phone.approvals.isEmpty)
        try phone.goOn(from: .confirming)
        let second = phone.dice.text(64)
        phone.finger(.signed(second))
        #expect(phone.approvals.map(\.signature) == [second] && phone.news() == ["finger", "approval", "ask with approval"])
    }

    // MARK: After the approval

    /// The number was used, or is older than a minute.
    @Test(arguments: ["nonce_refused", "signature_invalid"]) func aRefusedNumberIsAskedForAtOnce(_ code: String) throws {
        var phone = try Phone.at(.finishing)
        phone.answer(.refused(code: code))
        #expect(phone.flow.state == .finishing(isLate: false) && phone.news() == ["ask token"])
        // To a question without an approval nobody honest says that, and it must not go round and round.
        phone.answer(.refused(code: code))
        #expect(phone.flow.isHeld && phone.flow.trouble == .fault(code: code) && phone.news() == [])
    }

    @Test func afterTheFirstTryItAsksWithoutTheApproval() throws {
        for place in [Place.finishing, .asksAgain, .late] {
            for answer in [PairingAnswer.nothing, .waiting, .noMonadd] {
                var phone = try Phone.at(place)
                #expect(phone.approvals.count == 1)
                for _ in 0..<3 {
                    phone.answer(answer)
                    #expect(phone.news() == [place == .late ? "pause 10" : "pause 2"] && phone.flow.state == state(place, phone))
                    phone.pause()
                    #expect(phone.news() == ["ask token"])
                }
                // A new number is a new approval, and nobody's time runs out any more.
                phone.now = morning + 400_000
                try phone.goOn(from: .confirming)
                #expect(phone.flow.state == .approving && phone.news() == ["finger"])
                phone.finger(.notConfirmed)
                #expect(phone.flow.state == .confirming(isLate: true) && phone.flow.isHeld)
                phone.send(.tryAgain)
                try phone.goOn(from: .confirming)
                phone.finger()
                #expect(phone.flow.state == .finishing(isLate: true) && phone.approvals.count == 2 && Set(phone.approvals).count == 2)
                #expect(phone.news() == ["ask token", "finger", "ask with approval"])
                phone.answer(.paired(deviceId: phone.dice.id()))
                #expect(phone.flow.state == .done(name: "studio"))
            }
        }
    }

    /// The computer can have this phone since the first approval, and its door closes with the pairing. Then nothing is there to be
    /// confirmed, and whoever does not hear that it is late waits for ever.
    @Test func afterAnApprovalItSaysThatItIsLateWhateverThePersonDoes() throws {
        for isTapped in [true, false] {
            var phone = try Phone.at(.asksAgain)
            try phone.goOn(from: .confirming)
            phone.finger(.notConfirmed)
            #expect(phone.flow.state == .confirming(isLate: false) && phone.flow.isHeld && phone.flow.trouble == .notConfirmed)
            if isTapped {
                phone.send(.tryAgain)
                #expect(phone.flow.state == .finishing(isLate: false) && !phone.flow.isHeld)
                while phone.now < morning + 600_000 {
                    phone.answer(.noMonadd)
                    phone.pause()
                    #expect(phone.flow.state == .finishing(isLate: phone.now >= morning + 300_000))
                }
            } else {
                for (time, isLate) in [(299_999, false), (300_000, true), (600_000, true)] as [(Int64, Bool)] {
                    phone.now = morning + time
                    phone.send(.timeWentBy)
                    #expect(phone.flow.state == .confirming(isLate: isLate) && phone.flow.isHeld && phone.item?.approvalWentOut == true)
                }
                phone.send(.tryAgain)
                #expect(phone.flow.state == .finishing(isLate: true) && !phone.flow.isHeld)
            }
            // The number that the computer gives now is a new thing to confirm.
            try phone.goOn(from: .confirming)
            #expect(phone.flow.state == .approving)
        }
    }

    /// It can be the answer to an approval that went out before, and then it is one.
    @Test func pairedWhileThePersonIsAskedAgain() throws {
        var phone = try Phone.at(.asksAgain)
        try phone.goOn(from: .confirming)
        phone.finger(.notConfirmed)
        phone.send(.tryAgain)
        phone.answer(.paired(deviceId: phone.dice.id()))
        #expect(phone.flow.state == .done(name: "studio") && phone.records.count == 1)
    }

    /// The computer has this phone, and gives its answer as often as it is asked. Only the writing is done again.
    @Test func aRecordThatIsNotStoredIsWrittenAgainWithoutAsking() throws {
        var phone = try Phone.at(.finishing)
        phone.shelf.isClosed = true
        let device = phone.dice.id()
        phone.answer(.paired(deviceId: device))
        #expect(phone.flow.state == .recording && phone.flow.isHeld && phone.flow.trouble == .keychain && phone.news() == ["fails:", "record"])
        phone.now += 1_000_000
        phone.shelf.isClosed = false
        phone.send(.tryAgain)
        #expect(phone.flow.state == .done(name: "studio") && phone.news() == ["record", "mark", "delete"] && phone.records.map(\.deviceId) == [device])
    }

    // MARK: All other answers

    /// The second table: what every state that asks does with what is no step on the way.
    @Test(arguments: [Place.asking, .revealing, .confirming, .finishing, .asksAgain, .late])
    fileprivate func everyOtherAnswer(_ place: Place) throws {
        let isOut = [.finishing, .asksAgain, .late].contains(place)
        let wait = place == .late ? "pause 10" : isOut ? "pause 2" : "pause 3"
        let ends: [(PairingAnswer, PairingEnd)] = [
            (.refused(code: "pairing_expired"), .expired), (.refused(code: "pairing_failed"), .failed), (.refused(code: "pairing_used"), .used),
            (.stranger(status: 429), .doesNotWork), (.stranger(status: place == .asking ? 403 : 401), .doesNotWork), (.keyGone, .keyGone),
        ]
        for (answer, end) in ends {
            var phone = try Phone.at(place)
            let code = try #require(phone.item?.text)
            phone.answer(answer)
            #expect(phone.flow.state == .scan && phone.flow.notice == .ended(end) && phone.news() == ["mark", "delete"], "\(answer)")
            #expect(phone.open == nil && phone.item == nil && phone.ended.has(code) && phone.records.isEmpty)
        }
        let again: [(PairingAnswer, PairingTrouble?, String)] = [
            (.nothing, .unreachable, wait), (.noMonadd, .noMonadd, wait), (.notThrough, .notThrough, wait), (.stranger(status: 500), .stranger, wait),
            (.stranger(status: 200), .stranger, wait), (.stranger(status: place == .asking ? 401 : 403), .stranger, wait),
            (.refused(code: "request_repeated"), nil, wait), (.refused(code: "too_many_requests"), .tooManyRequests, "pause 60"),
        ]
        for (answer, trouble, pause) in again {
            var phone = try Phone.at(place)
            let item = phone.item
            for _ in 0..<2 {
                phone.answer(answer)
                #expect(phone.flow.state == state(place, phone) && phone.flow.trouble == trouble && !phone.flow.isHeld && phone.news() == [pause], "\(answer)")
                phone.pause()
                #expect(phone.news() == [place == .asking ? "ask pair" : "ask token"] && phone.item == item)
            }
        }
        let held: [(PairingAnswer, PairingTrouble)] = [
            (.refused(code: "clock_differs"), .clocksDiffer), (.refused(code: "login_refused"), .otherLogin), (.refused(code: "software_key_refused"), .softwareKey),
            (.refused(code: "invalid_request"), .fault(code: "invalid_request")), (.refused(code: "seal_refused"), .fault(code: "seal_refused")),
            (.refused(code: "internal_error"), .fault(code: "internal_error")), (.unreadable, .unreadable), (.locked, .locked),
        ]
        for (answer, trouble) in held {
            var phone = try Phone.at(place)
            let item = phone.item
            phone.answer(answer)
            #expect(phone.flow.state == state(place, phone) && phone.flow.trouble == trouble && phone.flow.isHeld && phone.open == nil, "\(answer)")
            // Only the lock goes away by itself.
            phone.send(.returned)
            #expect(phone.flow.isHeld == (answer != .locked))
            if phone.flow.isHeld { phone.send(.tryAgain) }
            #expect(phone.news() == [place == .asking ? "ask pair" : "ask token"] && phone.item == item && phone.flow.trouble == nil && !phone.flow.isHeld)
        }
    }

    /// The same for a code with addresses at home. Whoever answers there has shown the key of the code, so a no without a signature is the computer's own.
    @Test(arguments: [Place.asking, .revealing, .confirming, .finishing, .asksAgain, .late], [address, nowhere])
    fileprivate func everyOtherAnswerAtHome(_ place: Place, _ address: String) throws {
        let isOut = [.finishing, .asksAgain, .late].contains(place), hasTailnet = address != nowhere
        let wait = place == .late ? "pause 10" : isOut ? "pause 2" : "pause 3"
        func phone() throws -> Phone { try Phone.at(place, address: address, homes: ["192.168.50.20", "10.0.0.7"]) }
        let ends: [(PairingAnswer, PairingEnd, HomeAddress?)] = [
            (.stranger(status: 401), .unknownThere, there), (.stranger(status: 403), .unknownThere, there), (.stranger(status: 429), .unknownThere, attic),
            (.refused(code: "device_revoked"), .removed, there), (.refused(code: "device_revoked"), .removed, nil),
            (.refused(code: "pairing_used"), .used, there),
            (.refused(code: "pairing_expired"), .expired, there), (.refused(code: "pairing_failed"), .failed, there), (.keyGone, .keyGone, nil),
        ]
        for (answer, end, home) in ends {
            var phone = try phone()
            let code = try #require(phone.item?.text)
            phone.answer(answer, at: home)
            #expect(phone.flow.state == .scan && phone.flow.notice == .ended(end) && phone.news() == ["mark", "delete"], "\(answer)")
            #expect(phone.open == nil && phone.item == nil && phone.ended.has(code) && phone.records.isEmpty)
        }
        let misses = HomeMiss.allCases.map { (PairingAnswer.notAtHome($0), PairingTrouble?.some(.notAtHome($0, hasTailnet: hasTailnet)), HomeAddress?.none) }
        let again = misses + [
            (.nothing, .notAtHome(.broke, hasTailnet: hasTailnet), there), (.noMonadd, .noMonadd, there), (.notThrough, .notThrough, attic),
            (.stranger(status: 500), .stranger, there), (.refused(code: "request_repeated"), nil, there),
        ]
        for (answer, trouble, home) in again {
            var phone = try phone()
            let item = phone.item
            for _ in 0..<2 {
                phone.answer(answer, at: home)
                #expect(phone.flow.state == state(place, phone) && phone.flow.trouble == trouble && !phone.flow.isHeld && phone.news() == [wait], "\(answer)")
                phone.pause()
                #expect(phone.news() == [place == .asking ? "ask pair" : "ask token"] && phone.item == item)
            }
        }
    }

    /// Nobody is told to switch on a Tailscale that he does not have.
    @Test(arguments: [Place.asking, .revealing, .confirming, .finishing, .asksAgain, .late])
    fileprivate func aCodeWithoutTailscaleNeverNamesIt(_ place: Place) throws {
        for (address, home, trouble) in [
            (nowhere, there, PairingTrouble.notAtHome(.broke, hasTailnet: false)), (nowhere, nil, .notAtHome(.broke, hasTailnet: false)),
            (address, there, .notAtHome(.broke, hasTailnet: true)), (address, nil, .unreachable),
        ] {
            var phone = try Phone.at(place, address: address, homes: ["192.168.50.20"])
            phone.answer(.nothing, at: home)
            #expect(phone.flow.trouble == trouble && phone.flow.state == state(place, phone), "\(address) \(home?.host ?? "Tailscale")")
        }
    }

    /// iOS tells nobody what the person answered. But the app is in front again then, and nobody has to wait for the end of the pause.
    @Test(arguments: [Place.asking, .revealing, .confirming, .finishing, .asksAgain, .late], [address, nowhere])
    fileprivate func anAllowIsHeardAtOnce(_ place: Place, _ address: String) throws {
        let ask = place == .asking ? "ask pair" : "ask token", trouble = PairingTrouble.notAtHome(.notAllowed, hasTailnet: address != nowhere)
        var phone = try Phone.at(place, address: address, homes: ["192.168.50.20"])
        let item = phone.item
        phone.answer(.notAtHome(.notAllowed))
        #expect(phone.flow.trouble == trouble)
        guard case .pause(_, let number) = phone.open else { Issue.record("\(phone.flow.state)"); return }
        _ = phone.news()
        phone.send(.returned)
        #expect(phone.flow.trouble == nil && phone.flow.state == state(place, phone) && phone.isAsking && phone.news() == [ask] && phone.item == item)
        // The end of that pause can be on its way, and then the app is told once more that it is there.
        let open = phone.open
        for event in [PairingFlow.Event.pauseIsOver(number: number), .returned] { phone.send(event) }
        #expect(phone.news() == [] && phone.open == open)
        // The words stay while the next look goes on, and an allow takes them away. That look hears it by itself.
        phone.answer(.notAtHome(.notAllowed))
        phone.pause()
        #expect(phone.flow.trouble == trouble && phone.isAsking)
        let (under, _) = (phone.open, phone.news())
        phone.send(.returned)
        #expect(phone.flow.trouble == nil && phone.open == under && phone.news() == [])
        // Any other pause goes on to its end.
        for answer in [PairingAnswer.notAtHome(.silent), .notAtHome(.noNetwork), .notAtHome(.broke), .nothing, .noMonadd] {
            phone.answer(answer)
            let (open, trouble) = (phone.open, phone.flow.trouble)
            _ = phone.news()
            phone.send(.returned)
            #expect(phone.open == open && phone.flow.trouble == trouble && trouble != nil && phone.news() == [], "\(answer)")
            phone.pause()
        }
    }

    // MARK: Whom the person pairs with

    /// Whoever makes a false code writes his own key into it, and the name of the person's own computer. So at home that name is never whom the phone pairs
    /// with. Through Tailscale the system has checked it. Before anybody answered, also after a start of the app, it is only one of the places that the code
    /// names.
    @Test func theNameIsWhereTheAnswerCameFrom() throws {
        let name = "studio.example.ts.net"
        var phone = try Phone.at(.asking, homes: ["192.168.50.20", "10.0.0.7"])
        let places = "192.168.50.20, 10.0.0.7 or \(name)"
        func expect(_ host: String, unchecked: String?, _ what: Comment) {
            #expect(phone.flow.host == host && phone.flow.uncheckedName == unchecked && phone.flow.hasOneName == (host != places), what)
        }
        /// None of these is a word of the computer.
        func expectNoChange(_ host: String, unchecked: String?) {
            for answer in [PairingAnswer.nothing, .noMonadd, .notThrough, .stranger(status: 500), .notAtHome(.silent), .notAtHome(.notAllowed)] {
                phone.answer(answer)
                expect(host, unchecked: unchecked, "\(answer)")
                // It came through Tailscale, and no address at home was asked. Where nobody was found, it is about all of them.
                let isOfTailscale = if case .notAtHome = answer { false } else { true }
                #expect(phone.flow.troubleHost == (isOfTailscale ? name : host), "\(answer)")
                phone.pause()
            }
        }
        expect(places, unchecked: nil, "before the first answer")
        expectNoChange(places, unchecked: nil)
        phone.answer(.requested(random: phone.dice.text(32)), door: phone.dice.text(16), at: attic)
        expect("10.0.0.7", unchecked: name, "at home")
        expectNoChange("10.0.0.7", unchecked: name)
        // Whoever is there has shown the key again, whatever he says, or if he says nothing.
        phone.answer(.nothing, at: there)
        expect("192.168.50.20", unchecked: name, "at the other address")
        #expect(phone.flow.troubleHost == "192.168.50.20")
        phone.pause()
        phone.answer(.refused(code: "request_repeated"))
        expect(name, unchecked: nil, "signed, and through Tailscale")
        phone.pause()
        phone.answer(.waiting, at: attic)
        expect("10.0.0.7", unchecked: name, "the digits")
        phone.send(.entered(phone.wrongDigits))
        phone.send(.entered(try #require(phone.item?.doneDigits)))
        expect("10.0.0.7", unchecked: name, "the four fitted")
        // A start of the app knows only the code, until the next answer.
        phone.start()
        expect(places, unchecked: nil, "after a start")
        expectNoChange(places, unchecked: nil)
        phone.answer(.waiting, at: there)
        expect("192.168.50.20", unchecked: name, "after its next answer")
        // Another code is another computer.
        phone.send(.read(try link(&phone.dice, address: elsewhere, homes: ["192.168.50.20"]), from: .camera))
        #expect(phone.flow.state == .asking && phone.flow.host == "192.168.50.20 or tower.example.ts.net" && !phone.flow.hasOneName)
        #expect(phone.flow.troubleHost == phone.flow.host)
        // The link to copy leads to one place, and the system checks its name at each connection.
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.state == .asking)
        expect(name, unchecked: nil, "a link to copy")
    }

    /// The approval went out, and the next app has nothing but the code. It may not send the person to the list of a computer that only somebody else named.
    @Test func afterAStartItIsLateAtEveryPlaceOfTheCode() throws {
        var phone = try Phone.at(.finishing, homes: ["192.168.50.66"])
        phone.start()
        phone.answer(.notAtHome(.silent))
        phone.now += 300_000
        phone.send(.timeWentBy)
        #expect(phone.flow.state == .finishing(isLate: true) && phone.flow.host == "192.168.50.66 or studio.example.ts.net" && !phone.flow.hasOneName)
        phone.pause()
        phone.answer(.waiting, at: HomeAddress(host: "192.168.50.66", port: 7333))
        #expect(phone.flow.host == "192.168.50.66" && phone.flow.uncheckedName == "studio.example.ts.net" && phone.flow.hasOneName)
    }

    /// There is no name at all, and until somebody answers it can be any of the addresses.
    @Test func withoutTailscaleItHasOnlyItsAddress() throws {
        for homes in [["192.168.50.20"], ["192.168.50.20", "10.0.0.7"]] {
            var phone = try Phone.at(.asking, address: nowhere, homes: homes)
            #expect(phone.flow.host == homes.joined(separator: " or ") && phone.flow.uncheckedName == nil && phone.flow.hasOneName == (homes.count == 1))
            phone.answer(.notAtHome(.silent))
            #expect(phone.flow.host == homes.joined(separator: " or "))
            phone.pause()
            phone.answer(.requested(random: phone.dice.text(32)), door: phone.dice.text(16), at: there)
            #expect(phone.flow.host == "192.168.50.20" && phone.flow.uncheckedName == nil && phone.flow.hasOneName)
        }
        // Nobody who pairs with nothing has several names.
        #expect(PairingFlow().hasOneName && PairingFlow().uncheckedName == nil && PairingFlow().host == nil)
    }

    /// The computer is called so until it says its own name.
    @Test(arguments: [address, nowhere], [HomeAddress?.some(there), nil]) func theRecordHasTheNameOfThatMoment(_ address: String, _ home: HomeAddress?) throws {
        var phone = try Phone.at(.finishing, address: address, homes: ["192.168.50.20"])
        phone.answer(.nothing, at: attic)
        phone.pause()
        phone.answer(.paired(deviceId: phone.dice.id()), at: home)
        let name = home == nil && address != nowhere ? "studio" : "192.168.50.20"
        #expect(phone.flow.state == .done(name: name) && phone.records.map(\.name) == [name] && phone.records.map(\.address) == [address])
    }

    /// No step waits for it.
    @Test func aLaterDoorIsWrittenToo() throws {
        var phone = try Phone.at(.revealing)
        let (random, door) = (phone.item?.random, phone.dice.text(16))
        phone.shelf.isClosed = true
        phone.answer(.waiting, door: door)
        #expect(phone.flow.state == state(.comparing, phone) && phone.news() == ["fails:", "random"] && phone.flow.trouble == nil)
        phone.shelf.isClosed = false
        phone.send(.entered(phone.wrongDigits))
        #expect(phone.item?.door == door && phone.item?.random == random)
        phone.send(.entered(try #require(phone.item?.doneDigits)))
        let other = phone.dice.text(16)
        _ = phone.news()
        phone.answer(.nothing, door: other)
        #expect(phone.news() == ["entry 2", "pause 3"] && phone.item?.door == other)
        phone.pause()
        guard case .askToken(let item, nil, _) = phone.open else { Issue.record("\(phone.flow.state)"); return }
        #expect(item.door == other)
    }

    // MARK: The end of a code

    @Test(arguments: Place.allCases) fileprivate func fiveMinutesAreOver(_ place: Place) throws {
        for change in [-1, 299_999, 300_000] as [Int64] {
            var phone = try Phone.at(place)
            let (code, open) = (try #require(phone.item?.text), phone.open)
            let isOut = phone.item?.approvalWentOut == true
            (phone.now, phone.wake) = (morning + change, nil)
            phone.send(.timeWentBy)
            if change == 299_999, place != .late {
                // Too early, so it has to come once more.
                #expect(phone.flow.state == state(place, phone) && phone.open == open && phone.news() == [] && phone.wake == morning + 300_000)
            } else if isOut {
                #expect(phone.flow.state == .finishing(isLate: true) && phone.open == open && phone.news() == [] && phone.item != nil)
            } else {
                #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.over) && phone.news() == ["mark", "delete"] && phone.ended.has(code))
            }
        }
    }

    /// The person took five minutes over the finger, or the answer did.
    @Test func whatComesAfterTheFiveMinutesChangesNothing() throws {
        var phone = try Phone.at(.approving)
        phone.now += 300_000
        phone.finger()
        #expect(phone.flow.notice == .ended(.over) && phone.approvals.isEmpty && phone.news() == ["mark", "delete"])
        phone = try Phone.at(.revealing)
        phone.now += 300_000
        phone.answer(.waiting)
        #expect(phone.flow.notice == .ended(.over) && phone.flow.state == .scan)
        phone = try Phone.at(.comparing)
        phone.now += 300_000
        phone.send(.entered(try #require(phone.item?.doneDigits)))
        #expect(phone.flow.notice == .ended(.over) && phone.news() == ["mark", "delete"])
    }

    /// The mark goes first: without it the same code would begin anew.
    @Test func whatIsNotDeletedIsDeletedLater() throws {
        var phone = try Phone.at(.comparing)
        let code = try #require(phone.item?.text)
        phone.shelf.isClosed = true
        phone.send(.computerShowsNoCode)
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.noCode) && phone.news() == ["fails:", "mark"] && phone.item != nil)
        phone.send(.returned)
        #expect(phone.news() == ["fails:", "mark"])
        // It is over in any case.
        phone.send(.read(code))
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.noCode) && phone.news() == [])
        phone.shelf.isClosed = false
        (phone.writes, phone.failsAt) = (0, 2)
        phone.send(.returned)
        #expect(phone.news() == ["mark", "fails:", "delete"] && phone.ended.has(code) && phone.item != nil)
        phone.send(.returned)
        #expect(phone.news() == ["delete"] && phone.item == nil)
        phone.send(.returned)
        #expect(phone.news() == [])
    }

    /// The camera is on again at once, and the terminal still shows the code.
    @Test(arguments: PairingEnd.allCases) func theReasonStaysWhileTheCameraStillSeesTheCode(_ why: PairingEnd) throws {
        var phone = try Phone.at([.threeEntries, .entriesUsed, .noCode, .over].contains(why) ? .comparing : .revealing)
        let code = try #require(phone.item?.text)
        switch why {
        case .threeEntries: for _ in 0..<3 { phone.send(.entered(phone.wrongDigits)) }
        case .entriesUsed:
            for _ in 0..<2 { phone.send(.entered(phone.wrongDigits)) }
            phone.send(.entered(try #require(phone.item?.doneDigits)))
            phone.start()
        case .noCode: phone.send(.computerShowsNoCode)
        case .notByUs: phone.answer(.paired(deviceId: phone.dice.id()))
        case .over: phone.now += 300_000
        case .expired: phone.answer(.refused(code: "pairing_expired"))
        case .failed: phone.answer(.refused(code: "pairing_failed"))
        case .used: phone.answer(.refused(code: "pairing_used"))
        case .doesNotWork: phone.answer(.stranger(status: 401))
        case .unknownThere: phone.answer(.stranger(status: 401), at: there)
        case .removed: phone.answer(.refused(code: "device_revoked"))
        case .changed: phone.send(.read(try changed(code, "k=", &phone.dice)))
        case .broken:
            try phone.breakItem()
            phone.start()
        case .keyGone: phone.answer(.keyGone)
        }
        _ = phone.news()
        for text in [code, code, "nonsense", code] {
            phone.now += 33
            phone.send(.read(text))
            #expect(phone.flow.state == .scan && phone.flow.notice == (text == code ? .ended(why) : .noLink))
        }
        #expect(phone.news() == (why == .over ? ["mark", "delete"] : []) && phone.item == nil)
        // Only the last one has its reason.
        let other = try link(&phone.dice)
        phone.send(.read(other))
        phone.send(.read(code))
        #expect(phone.flow.state == .asking && phone.flow.notice == .ended(why))
        phone.answer(.refused(code: "pairing_used"))
        for (text, notice) in [(other, PairingNotice.ended(.used)), (code, .endedBefore), (other, .ended(.used))] {
            phone.send(.read(text))
            #expect(phone.flow.notice == notice && phone.flow.state == .scan)
        }
    }

    @Test func aCodeThatEndedIsNotTakenAgain() throws {
        var codes: [String] = []
        // Three entries, over, and paired.
        for (place, notice) in [(Place.comparing, PairingNotice.ended(.threeEntries)), (.revealing, .ended(.over)), (.finishing, nil)] {
            var phone = try Phone.at(place, seed: UInt64(20 + codes.count))
            let code = try #require(phone.item?.text)
            switch place {
            case .comparing: for _ in 0..<3 { phone.send(.entered(phone.wrongDigits)) }
            case .revealing: phone.now += 300_000; phone.send(.timeWentBy)
            default: phone.answer(.paired(deviceId: phone.dice.id()))
            }
            #expect(phone.flow.notice == notice)
            _ = phone.news()
            for isStartedAgain in [false, true] {
                if isStartedAgain { phone.start() }
                _ = phone.news()
                // A year does not make it good again.
                phone.now += 31_536_000_000
                phone.send(.read(code))
                // After a start nobody knows any more why it ended.
                #expect(phone.flow.notice == (isStartedAgain ? .endedBefore : notice ?? .endedBefore) && phone.news() == [] && phone.item == nil)
            }
            phone.send(.read(try link(&phone.dice)))
            #expect(phone.flow.state == .asking)
            codes.append(code)
        }
    }

    // MARK: Another code

    /// At every step it takes the place of the one before, which is marked first. An answer that was still on its way is dropped.
    @Test(arguments: Place.allCases) fileprivate func anotherCodeTakesItsPlace(_ place: Place) throws {
        var phone = try Phone.at(place)
        let (first, late) = (try #require(phone.item), phone.open)
        let other = try link(&phone.dice)
        phone.send(.read(other))
        #expect(phone.flow.state == .asking && phone.news() == ["keys", "mark", "item", "ask pair"])
        #expect(phone.item?.text == other && phone.item?.keys != first.keys && phone.ended.has(first.text) && !phone.ended.has(other))
        let (state, item) = (phone.flow.state, phone.item)
        switch late {
        case .askPair(_, let number), .askToken(_, _, let number):
            for answer in [PairingAnswer.paired(deviceId: phone.dice.id()), .requested(random: phone.dice.text(32)), .refused(code: "pairing_used")] {
                phone.send(.answered(answer, door: phone.dice.text(16), number: number))
            }
        case .approve(_, _, let number): phone.send(.approved(.signed(phone.dice.text(64)), number: number))
        default: break
        }
        #expect(phone.flow.state == state && phone.item == item && phone.news() == [])
        phone.send(.read(first.text))
        #expect(phone.flow.notice == .endedBefore && phone.flow.state == state && phone.news() == [])
    }

    @Test(arguments: Place.allCases) fileprivate func theSameCodeAndNoCodeGoOnWhereItWas(_ place: Place) throws {
        var phone = try Phone.at(place)
        let (item, open) = (try #require(phone.item), phone.open)
        for text in [item.text, "nonsense", try link(&phone.dice, address: "https://monad.example:7332"), " \(item.text) "] {
            phone.send(.read(text))
            #expect(phone.flow.state == state(place, phone) && phone.item == item && phone.open == open && phone.news() == [])
        }
        #expect(phone.flow.notice == nil)
        // The question about a computer that is paired stands over it, and a no leaves it as it was. The question names where the other code
        // leads to, and not whom the person pairs with until then.
        let other = try link(&phone.dice, address: elsewhere)
        phone.paired = [try #require(ProofLink(other)).machineId: "Tower"]
        phone.hasOtherKeys = true
        phone.send(.read(other))
        #expect(phone.flow.state == .replace(name: "Tower", host: "tower.example.ts.net", hasOtherKeys: true) && phone.news() == ["keys"])
        #expect(phone.flow.host == "studio.example.ts.net")
        phone.send(.mayReplace(false))
        #expect(phone.flow.state == state(place, phone) && phone.item == item && phone.open == open && phone.news() == [])
        phone.now += 3_000
        phone.send(.read(other))
        phone.send(.read(item.text))
        #expect(phone.flow.state == state(place, phone) && phone.item == item && phone.news() == ["keys"])
    }

    /// The one that is under way ends while the person thinks about the other. What is said about it is not about the new one.
    @Test func theNoticeOfTheOldCodeGoesWithTheNewOne() throws {
        for isYes in [true, false] {
            var phone = try Phone.at(.comparing)
            phone.now = morning + 250_000
            let other = try link(&phone.dice, address: elsewhere)
            phone.paired = [try #require(ProofLink(other)).machineId: "Tower"]
            phone.send(.read(other))
            phone.now = morning + 300_000
            phone.send(.timeWentBy)
            #expect(phone.flow.state == .replace(name: "Tower", host: "tower.example.ts.net", hasOtherKeys: false) && phone.flow.notice == .ended(.over) && phone.news() == ["keys", "mark", "delete"])
            phone.send(.mayReplace(isYes))
            #expect(phone.flow.state == (isYes ? .asking : .scan) && phone.flow.notice == (isYes ? nil : .ended(.over)))
        }
    }

    /// It would look like the answer to that question. Also when the keys for the other code are still being made.
    @Test(arguments: [Place.confirming, .asksAgain], [false, true]) fileprivate func noFingerUnderTheQuestionAboutAnother(_ place: Place, _ isEarly: Bool) throws {
        for (isYes, hasOtherKeys) in [(false, false), (true, false), (false, true), (true, true)] {
            var phone = try Phone.at(place)
            let (first, other) = (try #require(phone.item), try link(&phone.dice, address: elsewhere))
            phone.paired = [try #require(ProofLink(other)).machineId: "Tower"]
            phone.hasOtherKeys = hasOtherKeys
            phone.isByHand = isEarly
            phone.send(.read(other))
            phone.answer(.confirmed(nonce: phone.dice.text(32)))
            phone.finish()
            phone.isByHand = false
            #expect(phone.flow.state == .replace(name: "Tower", host: "tower.example.ts.net", hasOtherKeys: hasOtherKeys))
            #expect(phone.news() == ["keys"] && phone.open == nil)
            phone.send(.mayReplace(isYes))
            if isYes {
                #expect(phone.flow.state == .asking && !phone.flow.isHeld && phone.item?.text == other && phone.news() == ["mark", "item", "ask pair"])
            } else {
                // The number can be too old by now, and the person says when.
                #expect(phone.flow.state == .confirming(isLate: false) && phone.flow.isHeld && phone.flow.trouble == .notConfirmed && phone.news() == [])
                phone.send(.tryAgain)
                try phone.goOn(from: .confirming)
                #expect(phone.flow.state == .approving && phone.item == first && phone.news() == ["ask token", "finger"])
            }
        }
    }

    /// Without the mark the new one is not begun either.
    @Test func whenTheMarkCannotBeWrittenNothingNewIsBegun() throws {
        var phone = try Phone.at(.comparing)
        let first = try #require(phone.item)
        phone.shelf.isClosed = true
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.state == .scan && phone.flow.notice == .keychain && phone.news() == ["keys", "fails:", "mark"] && phone.item == first)
        phone.shelf.isClosed = false
        phone.send(.returned)
        #expect(phone.news() == ["mark", "delete"] && phone.item == nil && phone.ended.has(first.text))
        // And when only the new item is not written, the old one goes.
        phone = try Phone.at(.comparing)
        (phone.writes, phone.failsAt) = (0, 2)
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.state == .scan && phone.flow.notice == .keychain && phone.news() == ["keys", "mark", "fails:", "item", "delete"] && phone.item == nil)
    }

    // MARK: A code with addresses at home

    /// Whoever sends somebody a link can write any address into it.
    @Test func aCodeOfTheScreenIsNotTakenFromAText() throws {
        func expectNothing(_ phone: inout Phone, _ text: String, _ what: Comment) throws {
            let (state, item, open, all, isHeld) = (phone.flow.state, phone.item, phone.open, phone.shelf.all, phone.flow.isHeld)
            for pasted in [text, text + "\n", " \(text) "] {
                #expect(!phone.flow.has(pasted, from: .text), what)
                phone.send(.read(pasted, from: .text))
                #expect(phone.flow.notice == .cameraOnly && phone.flow.state == state && phone.flow.isHeld == isHeld && phone.news() == [], what)
                #expect(phone.item == item && phone.open == open && phone.shelf.all == all, what)
            }
        }
        for place in Place.allCases {
            for homes in [[], ["10.0.0.7"]] {
                var phone = try Phone.at(place, homes: homes)
                let copy = try #require(phone.item?.text), own = homes.isEmpty ? onScreen(copy) : copy
                // That of the pairing under way, the same one changed, and another one.
                let texts = try [own, changed(own, "k=", &phone.dice), link(&phone.dice, homes: ["192.168.50.20"])]
                for text in texts { try expectNothing(&phone, text, "\(place)") }
                // It goes on where it was.
                if place == .asking { try phone.goOn(from: place) } else { phone.send(.returned) }
                #expect(phone.flow.state == (place == .asking ? .revealing : state(place, phone)))
            }
        }
        // Without a code, and under the question about one.
        var phone = Phone(seed: 9)
        phone.start()
        let code = try link(&phone.dice), other = try link(&phone.dice, homes: ["192.168.50.20"])
        _ = phone.news()
        try expectNothing(&phone, onScreen(code), "scan")
        phone.paired = [try #require(ProofLink(code)).machineId: "Studio"]
        phone.send(.read(code))
        #expect(phone.news() == ["keys"])
        for text in [onScreen(code), other] { try expectNothing(&phone, text, "replace") }
        phone.send(.mayReplace(true))
        #expect(phone.item?.text == code && phone.item?.link.homes == [])
        // Why the last one ended is still known.
        phone.answer(.refused(code: "pairing_used"))
        _ = phone.news()
        for text in [onScreen(code), other] { try expectNothing(&phone, text, "ended") }
        phone.send(.read(code))
        #expect(phone.flow.notice == .ended(.used))
        // The default is the strict one.
        phone.send(.read(other))
        #expect(phone.flow.notice == .cameraOnly)
    }

    /// White space comes with a paste and never with a code.
    @Test func aCameraIsReadToTheByte() throws {
        for homes in [[], ["192.168.50.20"]] {
            var phone = Phone(seed: 10)
            phone.start()
            _ = phone.news()
            let code = try link(&phone.dice, homes: homes)
            for text in [code + "\n", " " + code, code + " "] {
                phone.send(.read(text, from: .camera))
                #expect(phone.flow.notice == .noLink && phone.flow.state == .scan && phone.news() == [], "\(text.debugDescription)")
            }
            phone.send(.read(code, from: .camera))
            #expect(phone.flow.notice == nil && phone.flow.state == .asking && phone.item?.text == code && phone.item?.link.homes.count == homes.count)
            #expect(phone.flow.has(code, from: .camera) && !phone.flow.has(code + "\n", from: .camera) && phone.flow.has(code + "\n", from: .text) == homes.isEmpty)
        }
    }

    /// The form is right, so the person hears that it is where the code leads.
    @Test func aReleaseSaysThatACodeLeadsAway() throws {
        let away = try PairingExamples.read().testModeLinks.map(\.link)
        for text in away {
            var phone = Phone(seed: 11)
            phone.start()
            _ = phone.news()
            phone.send(.read(text, from: .camera))
            #expect(phone.flow.notice == .leadsAway && phone.flow.state == .scan && phone.news() == [], "\(text)")
            phone.send(.read(text, from: .text))
            #expect(phone.flow.notice == .cameraOnly && phone.flow.state == .scan && phone.news() == [], "\(text)")
            // Only for a test's monadd.
            var debug = PairingFlow(takesAnyHost: true)
            _ = debug.on(.stored(.nothing, EndedCodes()), now: morning)
            #expect(!debug.on(.read(text, from: .camera), now: morning).isEmpty && debug.notice == nil, "\(text)")
        }
        // Without addresses at home the words are the ones of before.
        var phone = Phone(seed: 11)
        phone.start()
        phone.send(.read(try link(&phone.dice, address: "https://monad.example:7332"), from: .camera))
        #expect(phone.flow.notice == .notInTailnet)
        // With the id of the pairing under way it says as little about that one.
        for place in Place.allCases {
            var phone = try Phone.at(place)
            let (item, open) = (try #require(phone.item), phone.open)
            for text in [onScreen(item.text, "127.0.0.1:7333"), onScreen(item.text).replacing(address, with: "https://studio.ts.net.example:7332")] {
                #expect(!phone.flow.has(text, from: .camera))
                phone.send(.read(text, from: .camera))
                #expect(phone.flow.notice == .leadsAway && phone.flow.state == state(place, phone) && phone.news() == [], "\(place)")
                #expect(phone.item == item && phone.open == open)
            }
        }
    }

    /// The person has to update this app, and nobody has to look for a mistake.
    @Test func aNewerMonadIsNamed() throws {
        var phone = Phone(seed: 12)
        phone.start()
        _ = phone.news()
        let v4 = try PairingExamples.read().wrongLinks.map(\.link).filter { $0.hasPrefix("monad-pair://v4?") }
        #expect(!v4.isEmpty)
        for source in [CodeSource.camera, .text] {
            for (text, notice) in v4.map({ ($0, PairingNotice.newerMonad) }) + [
                ("monad-pair://v4?", .newerMonad), ("monad-pair://v9?u=x", .newerMonad), ("monad-pair://v10?u=x", .newerMonad), ("monad-pair://v19?u=x", .newerMonad),
                ("monad-pair://v999?u=x", .newerMonad), ("monad-pair://v1?u=x", .olderMonad),
                ("monad-pair://v2x?u=x", .noLink), ("monad-pair://v2?u=x", .noLink), ("monad-pair://v3?u=x", .noLink), ("monad-pair://v0?u=x", .noLink),
                ("monad-pair://v?u=x", .noLink), ("monad-pair://v", .noLink), ("monad-pair://v4", .noLink), ("monad-pair://v4x?u=x", .noLink),
                ("monad-pair://v04?u=x", .noLink), ("monad-pair://v4000?u=x", .noLink), ("monad-pair://v-4?u=x", .noLink), ("xmonad-pair://v4?u=x", .noLink),
            ] as [(String, PairingNotice)] {
                phone.send(.read(text, from: source))
                #expect(phone.flow.notice == notice && phone.flow.state == .scan && phone.news() == [], "\(text)")
            }
        }
    }

    /// The person pasted the link, and then the camera sees the screen. The pairing gets the addresses and nothing else.
    @Test(arguments: Place.allCases) fileprivate func bothTextsAreOnePairing(_ place: Place) throws {
        var phone = try Phone.at(place)
        let (before, open, now) = (try #require(phone.item), phone.open, phone.now)
        let screen = onScreen(before.text), homes = try #require(ProofLink(screen)).homes
        #expect(phone.flow.has(screen, from: .camera) && phone.flow.has(before.text) && phone.flow.has(before.text, from: .camera))
        phone.send(.read("nonsense"))
        for _ in 0..<2 { phone.send(.read(screen, from: .camera)) }
        // One write, and no new keys, no new time and no question.
        let after = try #require(phone.item)
        #expect(phone.news().count == 1 && phone.flow.state == state(place, phone) && phone.flow.notice == nil && phone.open == open)
        #expect(after.text == screen && after.link.homes == homes && homes.count == 2 && after == before.with(text: screen) && after != before)
        #expect(after.keys == before.keys && after.readAt == before.readAt && after.entries == before.entries && after.random == before.random)
        #expect(after.door == before.door && after.digits == before.digits && after.approvalWentOut == before.approvalWentOut)
        // Nobody has answered yet in the first place, and in the others the computer did through Tailscale.
        #expect(phone.flow.host == (place == .asking ? "192.168.50.20, 10.0.0.7 or studio.example.ts.net" : "studio.example.ts.net"))
        #expect(phone.flow.has(before.text) && phone.flow.has(screen, from: .camera))
        // The link to copy takes nothing away again.
        phone.send(.read(before.text))
        #expect(phone.item == after && phone.news() == [])
        // Nor does a start of the app, and the way goes on to its end.
        if place == .revealing { phone.start() }
        for next in Place.allCases.drop(while: { $0 != place }).prefix(while: { $0 != .asksAgain }) { try phone.goOn(from: next) }
        #expect(phone.item?.text == screen && phone.item?.keys == before.keys)
        phone.answer(.paired(deviceId: phone.dice.id()))
        #expect(phone.flow.state == .done(name: "studio") && phone.records.count == 1 && phone.now - now < 60_000)
        #expect(phone.ended.has(screen) && phone.ended.has(before.text) && phone.shelf.all[PairingItem.name] == nil)
    }

    /// The computer has other addresses than when the code was read, or the screen shows its link to copy.
    @Test(arguments: Place.allCases) fileprivate func anotherHomeIsTheSamePairing(_ place: Place) throws {
        var phone = try Phone.at(place, homes: ["192.168.50.20"])
        let (item, open) = (try #require(phone.item), phone.open)
        let copy = toCopy(item.text)
        #expect(ProofLink(copy)?.homes == [] && item.link.homes.count == 1)
        for (text, source) in [(copy, CodeSource.text), (copy, .camera), (onScreen(copy), .camera), (onScreen(copy, "10.0.0.8:1"), .camera), (item.text, .camera)] {
            phone.send(.read("nonsense"))
            #expect(phone.flow.has(text, from: source))
            phone.send(.read(text, from: source))
            #expect(phone.flow.notice == nil && phone.flow.state == state(place, phone) && phone.item == item && phone.open == open && phone.news() == [], "\(text)")
        }
    }

    /// One of the two was changed on its way, and it can be the one under way: that one may have come out of a chat.
    @Test(arguments: Place.allCases) fileprivate func twoCodesOfOneIdEndThePairing(_ place: Place) throws {
        for field in ["u=", "s=", "m=", "k=", "a="] {
            for (hasHomes, isOnScreen) in [(false, false), (false, true), (true, false), (true, true)] {
                var phone = try Phone.at(place, homes: hasHomes ? ["10.0.0.7"] : [])
                let (item, open) = (try #require(phone.item), phone.open)
                let copy = try changed(hasHomes ? toCopy(item.text) : item.text, field, &phone.dice)
                let (other, source) = isOnScreen ? (onScreen(copy), CodeSource.camera) : (copy, .text)
                #expect(!phone.flow.has(other, from: source))
                phone.send(.read(other, from: source))
                if item.approvalWentOut {
                    // The four digits had fitted by then, so the code under way is the computer's.
                    #expect(phone.flow.notice == .otherText && phone.flow.state == state(place, phone) && phone.news() == [], "\(field)")
                    #expect(phone.item == item && phone.open == open)
                    phone.send(.read(item.text, from: .camera))
                    #expect(phone.flow.notice == nil && phone.item == item && phone.news() == [])
                    continue
                }
                #expect(phone.flow.notice == .ended(.changed) && phone.flow.state == .scan && phone.news() == ["mark", "delete"] && phone.item == nil, "\(field)")
                // Neither of them begins anew, and what was under way meets nobody.
                for (text, source) in [(other, source), (item.text, .camera), (other, source)] {
                    phone.send(.read("nonsense"))
                    phone.send(.read(text, from: source))
                    #expect(phone.flow.notice == .ended(.changed) && phone.flow.state == .scan && phone.news() == [], "\(field)")
                }
                if phone.isAsking { phone.answer(.requested(random: phone.dice.text(32)), door: phone.dice.text(16)) }
                #expect(phone.flow.state == .scan && phone.news() == [] && phone.item == nil)
            }
        }
        // To the computer without Tailscale leads another address too.
        var phone = try Phone.at(place, homes: ["192.168.50.20"])
        let text = try #require(phone.item?.text), isOut = phone.item?.approvalWentOut == true
        phone.send(.read(text.replacing(address, with: nowhere), from: .camera))
        #expect(phone.flow.notice == (isOut ? .otherText : .ended(.changed)) && (phone.item == nil) == !isOut)
    }

    /// The item with the addresses would be the one of before the step.
    @Test(arguments: [Place.asking, .comparing, .approving], [false, true]) fileprivate func nothingOlderIsWrittenOverNewer(_ place: Place, _ fails: Bool) throws {
        var phone = try Phone.at(place)
        let screen = onScreen(try #require(phone.item?.text)), right = phone.item?.doneDigits
        #expect(phone.flow.has(screen, from: .camera))
        phone.isByHand = true
        switch place {
        case .asking: phone.answer(.requested(random: phone.dice.text(32)), door: phone.dice.text(16))
        case .comparing: phone.send(.entered(try #require(right)))
        default: phone.finger()
        }
        let step = phone.flow.state
        func expectNothing(_ what: Comment) {
            let waits = phone.rest.map(\.effect)
            #expect(!phone.flow.has(screen, from: .camera), what)
            phone.send(.read(screen, from: .camera))
            #expect(phone.flow.notice == nil && phone.flow.state == step && phone.rest.map(\.effect) == waits, what)
        }
        #expect(phone.rest.count == 1)
        expectNothing("while it is written")
        if fails {
            phone.shelf.isClosed = true
            phone.step()
            #expect(phone.flow.trouble == .keychain)
            // The step that is held has what the computer said. An entry did not count, and a finger is asked for anew.
            if place == .asking { expectNothing("while it is held") }
            phone.shelf.isClosed = false
            if place != .comparing { phone.send(.tryAgain) }
        }
        phone.finish()
        // The camera sees it a moment later.
        let newer = try #require(phone.item)
        #expect(newer.link.homes == [] && newer.random != nil && phone.flow.has(screen, from: .camera))
        #expect(fails && place != .asking || newer.entries == (place == .asking ? 0 : 1) && newer.approvalWentOut == (place == .approving))
        phone.send(.read(screen, from: .camera))
        phone.finish()
        #expect(phone.item == newer.with(text: screen) && phone.item?.link.homes.count == 2)
    }

    /// The other way round: what comes after the addresses has them.
    @Test func aStepAfterTheAddressesKeepsThem() throws {
        var phone = try Phone.at(.comparing)
        let screen = onScreen(try #require(phone.item?.text))
        phone.isByHand = true
        phone.send(.read(screen, from: .camera))
        phone.send(.entered(try #require(phone.item?.doneDigits)))
        #expect(phone.rest.count == 2)
        phone.finish()
        #expect(phone.flow.state == .confirming(isLate: false) && phone.item?.text == screen && phone.item?.entries == 1)
        // Not written, they are there until the app ends, and then the camera has to see them once more.
        phone = try Phone.at(.revealing)
        phone.shelf.isClosed = true
        phone.send(.read(screen, from: .camera))
        #expect(phone.news() == ["fails:", "random"] && phone.flow.trouble == nil && phone.item?.link.homes == [])
        phone.shelf.isClosed = false
        phone.answer(.waiting)
        phone.send(.entered(phone.wrongDigits))
        #expect(phone.item?.text == screen && phone.item?.entries == 1)
    }

    /// The phone still asks about it, so nothing has begun, and the other text is another question.
    @Test func theQuestionIsAboutTheTextThatWasRead() throws {
        var phone = Phone(seed: 13)
        phone.start()
        let code = try link(&phone.dice)
        (phone.paired, phone.hasOtherKeys) = ([try #require(ProofLink(code)).machineId: "Studio"], true)
        _ = phone.news()
        phone.send(.read(code))
        #expect(phone.flow.state == .replace(name: "Studio", host: "studio.example.ts.net", hasOtherKeys: true) && phone.news() == ["keys"])
        for _ in 0..<2 { phone.send(.read(onScreen(code), from: .camera)) }
        // The person decides about a code of which nothing was checked yet, so every place in it is named.
        #expect(phone.flow.state == .replace(name: "Studio", host: "192.168.50.20, 10.0.0.7 or studio.example.ts.net", hasOtherKeys: true))
        #expect(phone.news() == ["keys"] && phone.shelf.log.isEmpty)
        phone.send(.mayReplace(true))
        #expect(phone.flow.state == .asking && phone.item?.text == onScreen(code) && phone.news() == ["item", "ask pair"])
    }

    /// Three more entries would be there for whoever changed the link.
    @Test(arguments: [false, true]) func aCodeThatEndedIsNotTakenAsTheOtherText(_ hasHomes: Bool) throws {
        for address in hasHomes ? [address, nowhere] : [address] {
            var phone = Phone(seed: 14)
            phone.start()
            let code = try link(&phone.dice, address: address, homes: hasHomes ? ["192.168.50.20"] : [])
            // Nobody copies the code of a computer without Tailscale.
            let others = hasHomes ? (address == nowhere ? [] : [toCopy(code)]) + [onScreen(toCopy(code), "10.0.0.8:7333")] : [onScreen(code)]
            phone.send(.read(code, from: .camera))
            phone.answer(.refused(code: "pairing_failed"))
            #expect(phone.flow.notice == .ended(.failed) && phone.ended.marks.count == 1)
            for notice in [PairingNotice.ended(.failed), .endedBefore] {
                _ = phone.news()
                for text in others + [code] {
                    phone.send(.read("nonsense"))
                    phone.send(.read(text, from: .camera))
                    #expect(phone.flow.notice == notice && phone.flow.state == .scan && phone.news() == [], "\(text)")
                }
                // After a start nobody knows any more why it ended.
                phone.start()
            }
        }
    }

    /// An app of before wrote the hash of the whole link, and could only have read the one to copy.
    @Test func aMarkOfTheAppOfBeforeStillCounts() throws {
        var phone = Phone(seed: 15)
        let code = try link(&phone.dice), other = try link(&phone.dice)
        phone.shelf.all[EndedCodes.name] = Data(#"{"marks":[{"sha256":"\#(SHA256.hex(Data(code.utf8)))","readAt":1800000000000}]}"#.utf8)
        phone.start()
        _ = phone.news()
        for (text, source) in [(code, CodeSource.text), (code, .camera), (onScreen(code), .camera)] {
            phone.send(.read("nonsense"))
            phone.send(.read(text, from: source))
            #expect(phone.flow.notice == .endedBefore && phone.flow.state == .scan && phone.news() == [], "\(text)")
        }
        // It stays beside the new ones.
        phone.send(.read(other))
        phone.answer(.refused(code: "pairing_used"))
        #expect(phone.ended.marks.count == 2 && phone.ended.has(code) && phone.ended.has(other))
    }

    /// Its item is the same, whichever app wrote it. The app was updated in the five minutes.
    @Test func aPairingOfTheAppOfBeforeGoesOn() throws {
        var old = try Phone.at(.comparing)
        let item = try #require(old.item), random = try #require(item.random), door = try #require(item.door)
        let stored = """
            {"form":1,"link":"\(item.text)","readAt":1800000000000,"approvalKey":"\(item.keys.approval.handle.base64EncodedString())",
            "requestKey":"\(item.keys.request.handle.base64EncodedString())","reveal":"\(item.keys.reveal)","entries":1,"random":"\(random)",
            "door":"\(door)","approvalWentOut":false}
            """
        old.shelf.all[PairingItem.name] = Data(stored.utf8)
        old.start()
        #expect(old.item == item.withOneMoreEntry() && old.flow.state == .revealing && old.news() == ["read", "ask token"])
        old.send(.read(onScreen(item.text), from: .camera))
        #expect(old.item == item.withOneMoreEntry().with(text: onScreen(item.text)) && old.news() == ["entry 1"])
        // That app was ended between the mark and the deletion.
        old.shelf.all[PairingItem.name] = Data(stored.utf8)
        old.shelf.all[EndedCodes.name] = Data(#"{"marks":[{"sha256":"\#(SHA256.hex(Data(item.text.utf8)))","readAt":1800000000000}]}"#.utf8)
        old.start()
        #expect(old.flow.state == .scan && old.flow.notice == nil && old.news() == ["read", "delete"] && old.shelf.all[PairingItem.name] == nil)
    }

    // MARK: While something is written

    /// The one that is being written has no mark yet, so nothing can take its place.
    @Test func anotherCodeIsNotTakenWhileOneIsWritten() throws {
        for place in [Place?.none, .comparing] {
            var phone = try place.map { try Phone.at($0) } ?? Phone(seed: 6)
            if place == nil { phone.start() }
            _ = phone.news()
            let (first, other) = (try link(&phone.dice), try link(&phone.dice))
            phone.isByHand = true
            phone.send(.read(first))
            phone.step()
            // The mark of the one before it, and then its own item.
            for effect in place == nil ? ["item"] : ["mark", "item"] {
                phone.send(.read(other))
                #expect(phone.flow.state == .storing && phone.rest.count == 1, "\(effect)")
                phone.step()
                #expect(phone.log.last == effect)
            }
            phone.finish()
            #expect(phone.flow.state == .asking && phone.news() == ["keys"] + (place == nil ? [] : ["mark"]) + ["item", "ask pair"])
            #expect(phone.item?.text == first && !phone.ended.has(first) && !phone.ended.has(other))
            // It is still there to be read.
            phone.send(.read(other))
            phone.finish()
            #expect(phone.item?.text == other && phone.ended.has(first) && phone.news() == ["keys", "mark", "item", "ask pair"])
        }
    }

    /// The app is there and the phone is unlocked, so it is told twice.
    @Test func theKeychainIsBelievedOnceAtTheStart() throws {
        var phone = try Phone.at(.revealing)
        phone.isByHand = true
        phone.start()
        phone.send(.returned)
        phone.finish()
        #expect(phone.flow.state == .revealing && phone.news() == ["read", "read", "ask token"])
    }

    /// Whether the computer is paired already belongs to the code for which it was asked, and so do the keys.
    @Test(arguments: [false, true]) func theKeysOfOneCodeAreForNoOther(_ isFirstPaired: Bool) throws {
        var phone = Phone(seed: 8)
        phone.start()
        let (first, second) = (try link(&phone.dice), try link(&phone.dice))
        phone.paired = [try #require(ProofLink(isFirstPaired ? first : second)).machineId: "Studio"]
        _ = phone.news()
        phone.isByHand = true
        phone.send(.read(first))
        phone.send(.read(second))
        phone.finish()
        #expect(phone.flow.state == (isFirstPaired ? .asking : .replace(name: "Studio", host: "studio.example.ts.net", hasOtherKeys: false)))
        #expect(phone.item?.text == (isFirstPaired ? second : nil) && phone.news() == (isFirstPaired ? ["keys", "keys", "item", "ask pair"] : ["keys", "keys"]))
    }

    @Test func anEntryWhileAnotherOneIsWrittenIsNone() throws {
        var phone = try Phone.at(.comparing)
        phone.isByHand = true
        phone.send(.entered(phone.wrongDigits))
        phone.send(.entered(try #require(phone.item?.doneDigits)))
        phone.finish()
        #expect(phone.flow.state == .comparing(digits: phone.item?.digits ?? "", triesLeft: 2) && phone.flow.trouble == .wrongDigits)
        #expect(phone.item?.entries == 1 && phone.news() == ["entry 1"])
    }

    @Test func whoComesBackWhileSomethingIsWrittenDisturbsNothing() throws {
        var phone = try Phone.at(.comparing)
        let other = try link(&phone.dice)
        phone.isByHand = true
        phone.send(.read(other))
        // Until the item of the other one is written.
        for _ in 0..<3 {
            phone.send(.returned)
            #expect(phone.rest.count == 1)
            phone.step()
        }
        phone.finish()
        #expect(phone.flow.state == .asking && phone.item?.text == other && phone.news() == ["keys", "mark", "item", "ask pair"])
    }

    @Test func aNewCodeAfterTheFirstIsPaired() throws {
        var phone = try Phone.at(.finishing)
        phone.answer(.paired(deviceId: phone.dice.id()))
        _ = phone.news()
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.state == .asking && phone.news() == ["keys", "item", "ask pair"])
    }

    // MARK: The app is started again

    /// The rows of the table, by what the item says.
    @Test(arguments: Place.allCases) fileprivate func itGoesOnFromTheItem(_ place: Place) throws {
        var phone = try Phone.at(place)
        let (item, now) = (try #require(phone.item), phone.now)
        phone.start()
        #expect(phone.item == item && phone.now == now && phone.flow.notice == nil)
        switch place {
        case .asking: #expect(phone.flow.state == .asking && phone.news() == ["read", "ask pair"])
        // Also when the four had fitted, and when the finger was there: the signature is lost.
        case .revealing, .comparing, .confirming, .approving:
            #expect(phone.flow.state == .revealing && phone.news() == ["read", "ask token"] && phone.wake == morning + 300_000)
            phone.answer(.confirmed(nonce: phone.dice.text(32)))
            #expect(phone.flow.state == .comparing(digits: item.digits ?? "", triesLeft: 3 - item.entries) && phone.news() == [])
        case .finishing, .asksAgain, .late:
            #expect(phone.flow.state == .finishing(isLate: place == .late) && phone.news() == ["read", "ask token"])
            #expect(phone.wake == (place == .late ? nil : morning + 300_000))
        }
        // Nothing of it is asked, or shown, after the five minutes.
        phone.now = morning + 300_000
        phone.start()
        if item.approvalWentOut {
            #expect(phone.flow.state == .finishing(isLate: true) && phone.news() == ["read", "ask token"])
        } else {
            #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.over) && phone.news() == ["read", "mark", "delete"])
        }
    }

    /// Whether the entries fitted is not in the item, so the reason does not say that they did not.
    @Test(arguments: [0, 1, 2]) func theThirdEntryIsLostWhenTheAppEnds(_ wrong: Int) throws {
        var phone = try Phone.at(.comparing)
        for entry in 1...3 {
            if entry <= wrong {
                phone.send(.entered(phone.wrongDigits))
            } else {
                phone.send(.entered(try #require(phone.item?.doneDigits)))
                #expect(phone.flow.state == .confirming(isLate: false))
                _ = phone.news()
                phone.start()
                if entry < 3 { phone.answer(.confirmed(nonce: phone.dice.text(32))) }
            }
        }
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.entriesUsed) && phone.news() == ["read", "mark", "delete"])
    }

    @Test func whatIsNotWholeIsMarkedAndDeleted() throws {
        var phone = try Phone.at(.comparing)
        let code = try #require(phone.item?.text)
        try phone.breakItem()
        phone.start()
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.broken) && phone.news() == ["read", "mark", "delete"] && phone.ended.has(code))
        phone.shelf.all[PairingItem.name] = Data()
        phone.start()
        #expect(phone.flow.state == .scan && phone.flow.notice == .ended(.broken) && phone.news() == ["read", "delete"])
    }

    /// Ended between the mark and the deletion: nobody knows here why, so nothing is said.
    @Test func aCodeThatIsMarkedIsDeletedAtTheStart() throws {
        var phone = try Phone.at(.finishing)
        (phone.effects, phone.endsAfter) = (0, 2)
        phone.answer(.paired(deviceId: phone.dice.id()))
        #expect(phone.records.count == 1 && phone.item == nil && phone.flow.state == .scan && phone.flow.notice == nil)
        #expect(phone.news() == ["record", "mark", "read", "delete"])
    }

    @Test func aLockedKeychainThrowsNothingAway() throws {
        var phone = try Phone.at(.comparing)
        phone.shelf.isClosed = true
        phone.start()
        #expect(phone.flow.state == .opening && phone.flow.trouble == .keychain && phone.flow.isHeld && phone.news() == ["read"])
        phone.send(.read(try link(&phone.dice)))
        #expect(phone.flow.state == .opening && phone.flow.notice == .keychain && phone.news() == [])
        phone.send(.returned)
        phone.send(.tryAgain)
        #expect(phone.flow.state == .opening && phone.news() == ["read", "read"])
        phone.shelf.isClosed = false
        phone.send(.returned)
        #expect(phone.flow.state == .revealing && phone.flow.trouble == nil && phone.news() == ["read", "ask token"] && phone.item != nil)
        // Without the codes that ended none is taken: it could be one of them.
        var flow = PairingFlow(takesAnyHost: false)
        #expect(flow.on(.stored(.nothing, nil), now: morning).isEmpty && flow.state == .opening && flow.trouble == .keychain)
    }

    @Test func noSecretIsInADescription() throws {
        for place in Place.allCases {
            let phone = try Phone.at(place)
            let item = try #require(phone.item)
            expectNoSecret(of: item, in: phone.flow)
            expectNoSecret(of: item, in: phone.flow.state)
            expectNoSecret(of: item, in: PairingFlow.Event.read(item.text))
            if let open = phone.open { expectNoSecret(of: item, in: open) }
            guard let approval = phone.approvals.last else { continue }
            for thing in [approval, PairingFlow.Finger.signed(approval.signature), PairingFlow.Event.approved(.signed(approval.signature), number: 1)] as [Any] {
                var dumped = ""
                dump(thing, to: &dumped)
                #expect(!"\(thing) \(String(reflecting: thing)) \(dumped)".contains(approval.signature), "\(type(of: thing))")
            }
        }
        // What a log is for is still there.
        #expect("\(PairingFlow.State.comparing(digits: "042717", triesLeft: 2))" == "comparing(triesLeft: 2)" && "\(PairingFlow.State.scan)" == "scan")
    }
}

// MARK: - Any order of things

/// What always holds, whatever happens in whatever order. It sees every effect before it is done.
private struct Watch {
    /// Of one code, over all starts of the app.
    struct Seen {
        /// The one for which `reveal` went out.
        var random: String?
        var approvals: Set<String> = []
    }

    /// Every pairing of which an item was written, by its id: two texts can be one.
    var codes: [String: Seen] = [:]
    /// The one whose four digits fitted since the app was started. Whoever writes the entry says it.
    var fitted: String?
    /// The last one that came after that.
    var nonce: String?
    /// Where the last word of a computer came from, by the pairing: through Tailscale with a signature, or at home. Missing: it has said nothing yet.
    var words: [String: HomeAddress?] = [:]
    /// The code of each pairing in its last text. Its addresses at home count before they are written, and also when they cannot be.
    var links: [String: ProofLink] = [:]
    var wrong: [String] = []
    /// What came about at all, so that the test does not hold because nothing did.
    var happened: [String: Int] = [:]

    mutating func appWasStarted() { (fitted, nonce, words, links) = (nil, nil, [:], [:]) }

    /// What came to the question that is open. One that came too late is not told here.
    mutating func heard(_ answer: PairingAnswer, at home: HomeAddress?, of item: PairingItem) {
        switch answer {
        case .noMonadd, .notThrough, .stranger, .nothing, .notAtHome, .locked, .keyGone: if home != nil { words[item.link.pairingId] = home }
        default: words[item.link.pairingId] = .some(home)
        }
    }

    private mutating func expect(_ isSo: Bool, _ what: String) { if !isSo { wrong.append(what) } }

    private func isOver(_ item: PairingItem, _ now: Int64) -> Bool { now < item.readAt || now - item.readAt >= 300_000 }

    /// `now` is when the flow wanted it.
    mutating func look(
        at effect: PairingFlow.Effect, item: PairingItem?, ended: EndedCodes, now: Int64, state: PairingFlow.State, open: PairingFlow.Effect?
    ) {
        if case .comparing = state {
            switch effect {
            case .askPair, .askToken, .approve, .pause: expect(false, "\(effect) while the digits are shown")
            default: break
            }
        }
        if let code = effect.asksFor { expect(open?.asksFor != code, "asked twice at once") }
        /// What is asked is what is stored, but for a door or addresses at home that could not be written.
        func isStored(_ asked: PairingItem) -> Bool { item.flatMap { $0.with(text: asked.text) }.map { asked.door.flatMap($0.with(door:)) ?? $0 } == asked }
        switch effect {
        case .askPair(let asked, _):
            expect(isStored(asked) && asked.random == nil, "pair without what is stored")
            expect(codes[asked.link.pairingId]?.random == nil, "a second random")
            expect(!isOver(asked, now) && !ended.has(asked.link, asked.text), "pair with a code that is over")
        case .askToken(let asked, let approval, _):
            expect(isStored(asked) && asked.random != nil, "reveal before random is stored")
            expect([nil, asked.random].contains(codes[asked.link.pairingId]?.random), "reveal for another random")
            codes[asked.link.pairingId]?.random = asked.random
            expect(!isOver(asked, now) || asked.approvalWentOut, "asked with a code that is over")
            expect(!ended.has(asked.link, asked.text), "asked with a code that ended")
            guard let approval else { break }
            expect(asked.approvalWentOut, "an approval without its mark")
            expect(approval.nonce == nonce, "an approval of another number")
            expect(codes[asked.link.pairingId]?.approvals.insert(approval.signature).inserted == true, "an approval twice")
        case .approve(let asked, let number, _):
            expect(asked.approvalWentOut || fitted == asked.link.pairingId, "an approval before the four fitted")
            expect(!isOver(asked, now) || asked.approvalWentOut, "an approval for a code that is over")
            expect(number == nonce, "a number that came too early")
            if case .replace = state { expect(false, "a finger under the question about another code") }
        case .writeItem(let next, _):
            if let item, item.link.pairingId == next.link.pairingId {
                expect(next.keys == item.keys && next.readAt == item.readAt, "other keys")
                expect((item.entries...item.entries + 1).contains(next.entries) && (item.random == nil || next.random == item.random), "the item goes back")
                expect(next.approvalWentOut || !item.approvalWentOut, "the approval came back")
                expect(next.link.isSamePairing(as: item.link) && (!next.link.homes.isEmpty || item.link.homes.isEmpty), "another code, or its addresses went")
            } else {
                expect(item.map { ended.has($0.link, $0.text) } ?? true, "another code before the mark")
                expect(codes[next.link.pairingId] == nil && next.entries == 0, "a code for the second time")
            }
            expect(!ended.has(next.link, next.text) && next.entries <= 3, "a fourth entry")
        case .writeRecord(let record, _):
            expect(item?.approvalWentOut == true && record.signKey == item?.link.signKey && record.requestKey == item?.keys.request.handle, "a record of nothing")
        case .deleteItem: expect(item.map { ended.has($0.link, $0.text) } ?? true, "deleted before the mark")
        case .readStore, .makeKeys, .writeEnded, .pause, .wake: break
        }
    }

    /// `wanted` is what the flow wanted just now. `isIdle` says that all it wanted was done, but for what is `open`.
    mutating func look(
        at flow: PairingFlow, wanting wanted: [PairingFlow.Effect], item: PairingItem?, now: Int64, open: PairingFlow.Effect?, isIdle: Bool
    ) {
        for case .writeItem(let next, _) in wanted { links[next.link.pairingId] = next.link }
        if let item, codes[item.link.pairingId] == nil { codes[item.link.pairingId] = Seen() }
        if case .comparing(let digits, let left) = flow.state {
            expect(item.map { !isOver($0, now) && $0.digits == digits && $0.entries == 3 - left && left > 0 } == true, "the digits of a code that is over")
            expect(open?.asksFor == nil, "asked while the digits are shown")
        }
        if let item, let host = flow.host {
            // A name out of Tailscale stands alone only once the last word came from there, or where the code leads nowhere else.
            let word = words[item.link.pairingId], home = word ?? nil, link = links[item.link.pairingId] ?? item.link
            expect(host == home?.host ?? (word == nil ? link.places : link.host), "\(host) is whom it pairs with")
            expect(flow.uncheckedName == (home == nil ? nil : item.link.name), "a name that nobody checked")
            // Here the person decides by it, so it is never only what the code says.
            switch flow.state {
            case .comparing, .confirming(false), .approving: expect(words.keys.contains(item.link.pairingId), "whom it pairs with before anybody said a word")
            default: break
            }
            if item.link.name == nil {
                let isOfTailscale = switch flow.trouble { case .unreachable, .notAtHome(_, hasTailnet: true): true; default: false }
                expect(!isOfTailscale, "it looks for a Tailscale that is not there")
            }
        }
        if case .confirming = flow.state { expect(item.map { $0.approvalWentOut || fitted == $0.link.pairingId } == true, "went on without the four") }
        // Then an answer has to come, or a finger, or the end of a pause, or the person.
        if isIdle {
            switch flow.state {
            case .opening, .scan, .replace, .comparing, .done: break
            case .storing, .storingApproval: expect(false, "nobody writes, \(flow.state)")
            default: expect(open != nil || flow.isHeld, "nothing goes on, \(flow.state)")
            }
        }
        happened["\(flow.state)".prefix { $0 != "(" }.description, default: 0] += 1
        if let notice = flow.notice { happened["\(notice)", default: 0] += 1 }
        if let trouble = flow.trouble { happened["\(trouble)", default: 0] += 1 }
    }
}

extension Phone {
    /// One thing that happens. Most of them lead on. What the flow wants waits meanwhile.
    fileprivate mutating func anything(_ codes: [String]) {
        if !rest.isEmpty, dice.chance(60) { return step() }
        let isHelpful = dice.chance(75)
        if dice.chance(3) { shelf.isClosed.toggle() }
        if shelf.isClosed, dice.chance(30) { shelf.isClosed = false }
        now += Int64(dice.chance(4) ? Int.random(in: -400_000...400_000, using: &dice) : Int.random(in: 0...5_000, using: &dice))
        guard isHelpful else { return somethingElse(codes) }
        switch open {
        case .askPair: say(.requested(random: dice.text(32)))
        case .askToken(let item, let approval, _):
            // As a computer whose person types the digits at some time.
            let isPaired = approval != nil || item.approvalWentOut && dice.chance(50)
            say(isPaired ? .paired(deviceId: dice.id()) : dice.chance(70) ? .confirmed(nonce: dice.text(32)) : .waiting)
        case .approve: finger()
        case .pause: pause()
        default:
            switch flow.state {
            case .scan, .done: read(codes)
            case .replace: send(.mayReplace(dice.chance(70)))
            case .comparing: enter(isRight: dice.chance(60))
            default: send(flow.isHeld ? .tryAgain : .returned)
            }
        }
    }

    private mutating func say(_ answer: PairingAnswer) {
        // A number counts only when it came after the four digits.
        if case .confirmed(let nonce) = answer, flow.state != .revealing { watch?.nonce = nonce }
        let homes = open?.asked?.link.homes ?? [], isMiss = if case .notAtHome = answer { true } else { false }
        // Where the code has a name in Tailscale too, the answer can come from there.
        let isThere = !homes.isEmpty && !isMiss && (open?.asked?.link.name == nil || dice.chance(60))
        self.answer(answer, door: dice.chance(20) ? dice.text(16) : item?.door ?? dice.text(16), at: isThere ? homes.randomElement(using: &dice) : nil)
    }

    /// Most of the time as it is meant: a code with addresses at home by the camera.
    private mutating func read(_ codes: [String]) {
        let code = codes.randomElement(using: &dice)!
        send(.read(code, from: dice.chance(80) == code.hasPrefix(ProofLink.homePrefix) ? .camera : .text))
    }

    private mutating func enter(isRight: Bool) {
        let (digits, before) = (isRight ? item?.doneDigits ?? "" : wrongDigits, rest.count)
        send(.entered(digits))
        // One that comes while another one is written is none.
        if typed == nil, rest.count > before, case .writeItem = rest[before].effect { typed = digits }
    }

    private mutating func somethingElse(_ codes: [String]) {
        let refusals = ["request_repeated", "too_many_requests", "clock_differs", "login_refused", "seal_refused", "nonce_refused", "signature_invalid", "x"]
        let answers: [PairingAnswer] = [
            .requested(random: dice.text(32)), .waiting, .confirmed(nonce: dice.text(32)), .paired(deviceId: dice.id()), .unreadable, .noMonadd, .notThrough, .nothing,
            .nothing, .locked, .keyGone, .refused(code: refusals.randomElement(using: &dice)!), .stranger(status: 401),
            .stranger(status: [401, 403, 429, 500, 200].randomElement(using: &dice)!), .notAtHome(.silent), .notAtHome(.notAllowed), .notAtHome(.noNetwork),
            .refused(code: "pairing_expired"), .refused(code: "pairing_failed"), .refused(code: "pairing_used"), .refused(code: "device_revoked"),
        ]
        let answer = answers.randomElement(using: &dice)!
        switch Int.random(in: 0..<11, using: &dice) {
        case 0, 1, 2:
            // Without an open question, once more to one that had its answer.
            if isAsking { say(answer) } else { send(.answered(answer, door: dice.text(16), number: asked.randomElement(using: &dice) ?? 0)) }
        case 3: if case .approve = open { finger([.notConfirmed, .keyGone].randomElement(using: &dice)!) }
        case 4: send(.computerShowsNoCode)
        case 5: enter(isRight: false)
        case 6: read(codes + ["nonsense"])
        case 7: send(.tryAgain)
        case 8: send(.mayReplace(dice.chance(50)))
        case 9: send(dice.chance(50) ? .returned : .timeWentBy)
        default:
            // What was stored can be damaged by then.
            if dice.chance(10) { try! breakItem() }
            start()
        }
    }
}

@Suite struct PairingInAnyOrderTests {
    /// Nothing is asked while the digits are shown, no approval before the four fitted, no second `random`, no `reveal` before
    /// `random` is stored, never a fourth entry, nothing with a code that is over, and no code twice: `Watch` has them all. Whatever the
    /// flow wants is done later, one after the other, and anything can happen before.
    @Test(arguments: 0..<4) func whatAlwaysHolds(_ part: Int) throws {
        var happened: [String: Int] = [:]
        for seed in 0..<100 {
            var phone = Phone(seed: UInt64(part * 1000 + seed + 1))
            (phone.watch, phone.isByHand) = (Watch(), true)
            // Three are from a screen, and two of these from a computer without Tailscale.
            var codes = try (0..<6).map {
                try link(&phone.dice, address: [3, 4].contains($0) ? nowhere : address, homes: [0, 3, 4].contains($0) ? ["192.168.50.20", "10.0.0.7"] : [])
            }
            // The other text of two of them, and one that was changed on its way.
            codes += [toCopy(codes[0]), onScreen(codes[1]), try changed(codes[2], "k=", &phone.dice)]
            // Two of them lead to a computer that is paired already.
            for code in codes.prefix(2) { phone.paired[try #require(ProofLink(code)).machineId] = "Studio" }
            phone.hasOtherKeys = seed.isMultiple(of: 2)
            phone.start()
            for _ in 0..<250 {
                phone.anything(codes)
                if let wrong = phone.watch?.wrong, !wrong.isEmpty { Issue.record("seed \(part * 1000 + seed + 1): \(wrong), \(phone.log.suffix(12))"); return }
            }
            happened.merge(phone.watch!.happened, uniquingKeysWith: +)
            if !phone.records.isEmpty { happened["paired", default: 0] += 1 }
        }
        // Everything came about, or it says nothing that nothing was wrong.
        let states = [
            "opening", "scan", "replace", "storing", "asking", "storingRandom", "revealing", "comparing", "confirming", "approving", "storingApproval", "finishing",
            "recording", "done", "paired",
        ]
        for state in states { #expect(happened[state, default: 0] > 0, "never \(state)") }
        let ends = PairingEnd.allCases.map { "\(PairingNotice.ended($0))" }
        for end in ends + ["endedBefore", "keychain", "cameraOnly"] { #expect(happened[end, default: 0] > 0, "never \(end)") }
        // One alone can be missing in a part: that needs the right code and the right answer.
        func misses(_ which: String) -> Int { happened.filter { $0.key.contains("notAtHome") && $0.key.contains(which) }.values.reduce(0, +) }
        for miss in HomeMiss.allCases.map({ "\($0)," }) + ["hasTailnet: true", "hasTailnet: false"] { #expect(misses(miss) > 0, "never \(miss)") }
    }
}

// MARK: - With a computer, and the real bytes

/// A request as it goes over the wire. Every value is in a header, but for the body.
private struct Wire {
    var target: String
    var device: String
    var door: String
    var time: String
    var number: String
    var key = ""
    var nonce = ProofForm.noApproval
    var signature = ProofForm.noApproval
    var proof = ""
    var body = Data()

    /// The address and the machine's id are in no header: each side has its own.
    func fields(_ address: String, _ machineId: String) -> RequestFields {
        RequestFields(method: "POST", target: target, address: address, machineId: machineId, deviceId: device, door: door, time: time, number: number)
    }

    func proofFields(_ address: String, _ machineId: String) -> RequestProofFields {
        RequestProofFields(request: fields(address, machineId), oneOffKey: key, approvalNonce: nonce, approvalSignature: signature, bodySha256: SHA256.hex(body))
    }
}

private struct SignedReply {
    var status: Int
    var door: String
    var number: String
    var proof: String
    var body: Data

    func fields(_ wire: Wire) -> AnswerFields {
        AnswerFields(deviceId: wire.device, door: door, number: wire.number, answerNumber: number, status: status)
    }
}

private enum Reply {
    case unsigned(Int)
    case signed(SignedReply)
}

private struct PairBody: Codable { var pairingId, secret, name, approvalKey, requestKey, keyKind, commit: String }
private struct TokenBody: Codable { var pairingId, reveal: String }

/// The same text gives the same bytes: the approval is over them.
private func json(_ value: some Encodable) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = .sortedKeys
    return try encoder.encode(value)
}

private func signed(_ text: String?, by handle: Data) throws -> String {
    try Base64URL.encode(P256.Signing.PrivateKey(rawRepresentation: handle).signature(for: Data(#require(text).utf8)).rawRepresentation)
}

extension Phone {
    private static func isRight(_ reply: SignedReply, to wire: Wire, _ link: ProofLink, _ sealed: SealedRequest) -> [String: JSONValue]? {
        let checked = sealed.check(status: reply.status, door: reply.door, answerNumber: reply.number, proof: reply.proof, sentBody: reply.body)
        guard case .body(let body, _) = checked else { return nil }
        return try? JSONDecoder().decode([String: JSONValue].self, from: body)
    }

    /// Asks as the phone will: signed and sealed, and once more for another door. Nothing comes back when `isLost`.
    fileprivate mutating func ask(isLost: Bool = false, _ computer: (Wire) throws -> Reply) throws {
        var (door, isSecond) = (item?.door, false)
        while true {
            guard let (wire, link, sealed) = try request(door) else { Issue.record("nothing was asked"); return }
            let reply = try computer(wire)
            if isLost { return answer(.nothing) }
            guard case .signed(let signed) = reply else {
                guard case .unsigned(let status) = reply else { return }
                return answer([502, 503, 504].contains(status) ? .noMonadd : [408, 413].contains(status) ? .notThrough : .stranger(status: status), door: door)
            }
            guard let values = Self.isRight(signed, to: wire, link, sealed) else { return answer(.stranger(status: signed.status), door: door) }
            door = signed.door
            switch (values["error"]?["code"]?.string, values["status"]?.string) {
            case ("door_changed"?, _):
                if isSecond { return answer(.noMonadd, door: door) }
                isSecond = true
            case (let code?, _): return answer(.refused(code: code), door: door)
            case (_, "requested"): return answer(.requested(random: values["random"]?.string ?? ""), door: door)
            case (_, "waiting"): return answer(.waiting, door: door)
            case (_, "confirmed"): return answer(.confirmed(nonce: values["nonce"]?.string ?? ""), door: door)
            case (_, "paired"): return answer(.paired(deviceId: values["deviceId"]?.string ?? ""), door: door)
            default: return answer(.unreadable, door: door)
            }
        }
    }

    private mutating func request(_ door: String?) throws -> (Wire, ProofLink, SealedRequest)? {
        let item: PairingItem
        var wire: Wire
        let body: Data
        switch open {
        case .askPair(let asked, _):
            item = asked
            wire = Wire(target: "/app/v1/pair", device: item.link.pairingId, door: ProofForm.noDoor, time: String(now), number: dice.text(16))
            body = try json(
                PairBody(
                    pairingId: item.link.pairingId, secret: item.link.secret, name: "Duo", approvalKey: item.keys.approval.publicKey,
                    requestKey: item.keys.request.publicKey, keyKind: "software", commit: #require(item.commit)))
        case .askToken(let asked, let approval, _):
            item = asked
            wire = Wire(target: "/app/v1/pair/token", device: item.link.pairingId, door: door ?? "", time: String(now), number: dice.text(16))
            if let approval { (wire.nonce, wire.signature) = (approval.nonce, approval.signature) }
            body = try json(TokenBody(pairingId: item.link.pairingId, reveal: item.keys.reveal))
        default: return nil
        }
        let sealed = try #require(SealedRequest(wire.fields(item.link.address, item.link.machineId), body: body, to: item.link.computer, oneOff: .init()))
        (wire.key, wire.body) = (sealed.oneOffKey, sealed.sentBody)
        wire.proof = try signed(wire.proofFields(item.link.address, item.link.machineId).text, by: item.keys.request.handle)
        return (wire, item.link, sealed)
    }

    /// The person holds a finger there. What is signed is the body before it is sealed.
    fileprivate mutating func confirm() throws {
        guard case .approve(let item, let nonce, _) = open else { Issue.record("no finger was asked for"); return }
        let link = item.link
        let body = try json(TokenBody(pairingId: link.pairingId, reveal: item.keys.reveal))
        let fields = SignedRequestFields(
            method: "POST", target: "/app/v1/pair/token", machineId: link.machineId, subjectId: link.pairingId, nonce: nonce, body: body)
        finger(.signed(try signed(fields.text, by: item.keys.approval.handle)))
    }
}

/// monadd's half of a pairing, as small as it can be, with the real bytes and in the order of the decision record. It has one pairing.
private struct Computer {
    struct Taken: Equatable { var approvalKey, requestKey, commit: String }
    struct Device: Equatable { var id, approvalKey, requestKey: String }

    var dice: Dice
    let keys: ProofComputer
    let address: String
    let machineId: String
    let pairingId: String
    let secret: String
    let random: String
    let openedAt: Int64
    var door: String
    var taken: Taken?
    var reveal: String?
    var isTyped = false
    var wrong = 0
    var nonces: Set<String> = []
    var devices: [Device] = []
    var numbers = RequestNumbers()

    init(seed: UInt64, address: String = MonadKitTests.address, openedAt: Int64 = morning - 20_000) throws {
        var dice = Dice(state: seed)
        keys = try ProofComputer(signKey: dice.bytes(32), agreeKey: dice.bytes(32))
        (machineId, pairingId, secret, random, door) = (dice.id(), dice.id(), dice.text(32), dice.text(32), dice.text(16))
        (self.address, self.openedAt, self.dice) = (address, openedAt, dice)
    }

    /// As it stands when somebody has changed the link: the same pairing with other keys, at another address.
    init(asIf other: Computer, seed: UInt64, address: String) throws {
        var dice = Dice(state: seed)
        keys = try ProofComputer(signKey: dice.bytes(32), agreeKey: dice.bytes(32))
        (machineId, pairingId, secret, openedAt) = (other.machineId, other.pairingId, other.secret, other.openedAt)
        (random, door) = (dice.text(32), dice.text(16))
        (self.address, self.dice) = (address, dice)
    }

    func link() throws -> String { try #require(keys.link(address: address, pairingId: pairingId, secret: secret, machineId: machineId)) }

    var parts: PairingParts? {
        guard let taken, let reveal else { return nil }
        return PairingParts(
            secret: secret, approvalKey: taken.approvalKey, requestKey: taken.requestKey, signKey: keys.signKey, agreeKey: keys.agreeKey, reveal: reveal,
            random: random)
    }

    /// The person types the six digits. When they fit, the terminal shows the four.
    mutating func type(_ digits: String) -> String? {
        guard let parts, wrong < 3, !isTyped else { return nil }
        guard parts.digits == digits else { wrong += 1; return nil }
        isTyped = true
        return parts.doneDigits
    }

    /// `monadd` was started again, and somebody else is paired there: the door opens, and does not know the pairing.
    mutating func newDoor() { (door, numbers) = (dice.text(16), RequestNumbers()) }

    mutating func answer(_ wire: Wire, now: Int64) throws -> Reply {
        guard let exchange = keys.exchange(wire.key) else { return .unsigned(401) }
        func plain<T: Decodable>(_ type: T.Type) -> T? {
            exchange.open(wire.body, of: wire.fields(address, machineId)).flatMap { try? JSONDecoder().decode(type, from: $0) }
        }
        let proven = wire.proofFields(address, machineId)
        if wire.target == "/app/v1/pair" {
            guard wire.device == pairingId, let body = plain(PairBody.self), body.secret == secret else { return .unsigned(403) }
            let theirs = Taken(approvalKey: body.approvalKey, requestKey: body.requestKey, commit: body.commit)
            guard body.pairingId == pairingId, Set([body.approvalKey, body.requestKey, keys.signKey, keys.agreeKey]).count == 4 else {
                return try refuse("invalid_request", 400, wire, exchange)
            }
            guard proven.isProven(by: body.requestKey, proof: wire.proof) else { return .unsigned(401) }
            if let end = end(now) { return try refuse(end, 410, wire, exchange) }
            guard taken == nil || taken == theirs, devices.isEmpty else { return try refuse("pairing_used", 409, wire, exchange) }
            if let refused = numbers.take(time: wire.time, number: wire.number, now: now) { return try refuse(refused.rawValue, 409, wire, exchange) }
            taken = theirs
            return try say(["status": "requested", "random": random], 200, wire, exchange)
        }
        guard wire.target == "/app/v1/pair/token", wire.device == pairingId, let taken, proven.isProven(by: taken.requestKey, proof: wire.proof) else {
            return .unsigned(401)
        }
        guard wire.door == door else { return try refuse("door_changed", 409, wire, exchange) }
        if devices.isEmpty, let end = end(now) { return try refuse(end, 410, wire, exchange) }
        if let refused = numbers.take(time: wire.time, number: wire.number, now: now) { return try refuse(refused.rawValue, 409, wire, exchange) }
        guard let body = plain(TokenBody.self) else { return try refuse("seal_refused", 400, wire, exchange) }
        if let device = devices.first { return try say(["status": "paired", "deviceId": device.id], 200, wire, exchange) }
        guard body.pairingId == pairingId, PairingParts.commit(to: body.reveal) == taken.commit else { return try refuse("invalid_request", 400, wire, exchange) }
        reveal = body.reveal
        guard wire.nonce != ProofForm.noApproval else {
            guard isTyped else { return try say(["status": "waiting"], 200, wire, exchange) }
            let nonce = dice.text(32)
            nonces.insert(nonce)
            return try say(["status": "confirmed", "nonce": nonce], 200, wire, exchange)
        }
        let approved = SignedRequestFields(
            method: "POST", target: wire.target, machineId: machineId, subjectId: pairingId, nonce: wire.nonce,
            body: try #require(exchange.open(wire.body, of: wire.fields(address, machineId))))
        guard ProofSignature.fits(wire.signature, of: approved.text, by: taken.approvalKey) else { return try refuse("signature_invalid", 401, wire, exchange) }
        guard isTyped, nonces.remove(wire.nonce) != nil else { return try refuse("nonce_refused", 401, wire, exchange) }
        let device = Device(id: dice.id(), approvalKey: taken.approvalKey, requestKey: taken.requestKey)
        devices.append(device)
        return try say(["status": "paired", "deviceId": device.id], 200, wire, exchange)
    }

    private func end(_ now: Int64) -> String? { wrong >= 3 ? "pairing_failed" : now - openedAt >= 300_000 ? "pairing_expired" : nil }

    private mutating func refuse(_ code: String, _ status: Int, _ wire: Wire, _ exchange: SealExchange) throws -> Reply {
        try say(["error": ["code": code, "message": "No."]], status, wire, exchange)
    }

    /// Whatever it is, signed and sealed.
    mutating func say(_ body: some Encodable, _ status: Int, _ wire: Wire, _ exchange: SealExchange) throws -> Reply {
        let fields = AnswerFields(deviceId: wire.device, door: door, number: wire.number, answerNumber: dice.text(16), status: status)
        let (sent, proof) = try #require(keys.answer(fields, body: json(body), to: exchange))
        return .signed(SignedReply(status: status, door: door, number: fields.answerNumber, proof: proof, body: sent))
    }
}

/// A person who does what the screens say, between the phone and the terminal.
private struct Person {
    /// What the terminal shows.
    var four: String?
    var typed = 0
    var taps = 0

    /// False when there is nothing to do any more.
    mutating func act(_ phone: inout Phone, _ computer: inout Computer, _ code: String) -> Bool {
        switch phone.flow.state {
        case .opening: phone.send(.returned)
        case .scan where phone.item != nil: phone.send(.returned)
        case .scan:
            // Scans it, and again when the phone could not keep it.
            phone.now += 3_000
            phone.send(.read(code))
            // The phone says that this code is over.
            switch phone.flow.notice {
            case .ended, .endedBefore: return phone.flow.state != .scan
            default: return true
            }
        case .replace: phone.send(.mayReplace(true))
        case .comparing(let digits, _):
            if let four {
                phone.send(.entered(four))
            } else if typed == 3 {
                phone.send(.computerShowsNoCode)
            } else {
                typed += 1
                four = computer.type(digits)
            }
        case .done where phone.item != nil: phone.send(.returned)
        case .done: return false
        default:
            guard phone.flow.isHeld, taps < 20 else { Issue.record("nothing goes on: \(phone.flow.state), \(phone.log.suffix(8))"); return false }
            taps += 1
            phone.send(.tryAgain)
        }
        return true
    }
}

/// Runs a pairing until nobody has anything to do. `line` carries each question.
@discardableResult private func run(
    _ phone: inout Phone, _ computer: inout Computer, _ code: String, _ line: (inout Phone, inout Computer) throws -> Void
) throws -> Person {
    var person = Person()
    for _ in 0..<400 {
        if phone.isAsking {
            try line(&phone, &computer)
        } else if case .approve = phone.open {
            try phone.confirm()
        } else if case .pause = phone.open {
            phone.pause()
        } else {
            guard person.act(&phone, &computer, code) else { return person }
        }
    }
    Issue.record("it never ends: \(phone.flow.state), \(phone.log.suffix(12))")
    return person
}

@Suite struct PairingWithAComputerTests {
    private func expectOneDevice(_ phone: Phone, _ computer: Computer, _ code: String, _ what: Comment) throws {
        let device = try #require(computer.devices.first, what)
        let record = try #require(phone.records.last, what)
        #expect(computer.devices.count == 1 && Set(phone.records).count == 1, what)
        #expect(record.deviceId == device.id && record.address == computer.address && record.machineId == computer.machineId, what)
        #expect(record.signKey == computer.keys.signKey && record.agreeKey == computer.keys.agreeKey && record.door == computer.door, what)
        #expect(try P256.Signing.PrivateKey(rawRepresentation: record.requestKey).publicKey.x963Representation == Base64URL.decode(device.requestKey), what)
        #expect(try P256.Signing.PrivateKey(rawRepresentation: record.approvalKey).publicKey.x963Representation == Base64URL.decode(device.approvalKey), what)
        #expect(phone.item == nil && phone.ended.has(code), what)
    }

    private func ask(_ phone: inout Phone, _ computer: inout Computer, isLost: Bool = false) throws {
        let now = phone.now
        try phone.ask(isLost: isLost) { try computer.answer($0, now: now) }
    }

    @Test func aPhoneIsPairedThroughTheRealBytes() throws {
        var (phone, computer) = (Phone(seed: 1), try Computer(seed: 2))
        let code = try computer.link()
        phone.start()
        try run(&phone, &computer, code) { try ask(&$0, &$1) }
        try expectOneDevice(phone, computer, code, "the good way")
        #expect(phone.flow.state == .done(name: "studio") && phone.approvals.count == 1)
        #expect(
            phone.log == [
                "read", "keys", "item", "ask pair", "random", "ask token", "entry 1", "ask token", "finger", "approval", "ask with approval", "record", "mark",
                "delete",
            ])
    }

    /// The good way, and the app ends after each of its effects, whatever came of that. A new one goes on from the Keychain.
    @Test func endedAfterEveryEffect() throws {
        var effects = 0
        var last = Phone(seed: 0)
        repeat {
            effects += 1
            var (phone, computer) = (Phone(seed: UInt64(effects)), try Computer(seed: 2))
            phone.endsAfter = effects
            let code = try computer.link()
            phone.start()
            // When a question was the last thing, the computer has it, and its answer meets nobody.
            try run(&phone, &computer, code) { try ask(&$0, &$1) }
            try expectOneDevice(phone, computer, code, "ended after \(effects): \(phone.log)")
            #expect(phone.log.filter { $0 == "ask with approval" }.count <= 2 && phone.now < morning + 60_000)
            last = phone
        } while last.effects > effects
        #expect(effects > 14, "it ended too early to say anything")
    }

    /// The same for each answer that is lost on its way, and for each time that the Keychain does not write or delete.
    @Test(arguments: [false, true]) func oneDeviceWhateverIsLost(_ isKeychain: Bool) throws {
        for number in 1...(isKeychain ? 7 : 5) {
            var (phone, computer) = (Phone(seed: UInt64(number)), try Computer(seed: 2))
            if isKeychain { phone.failsAt = number }
            let code = try computer.link()
            phone.start()
            var asked = 0
            try run(&phone, &computer, code) { phone, computer in
                asked += 1
                try ask(&phone, &computer, isLost: !isKeychain && asked == number)
            }
            try expectOneDevice(phone, computer, code, "\(number) lost: \(phone.log)")
            #expect(isKeychain ? phone.log.contains("fails:") : asked > number || number == 5)
        }
    }

    /// The door is another one after each question, answers get lost, the app ends, and the Keychain fails now and then. Whatever of
    /// it, the phone has the device that the computer has, or nothing was paired.
    @Test func bothSidesAgreeInTheEnd() throws {
        var paired = 0
        for seed in 1...60 as ClosedRange<UInt64> {
            var (phone, computer, dice) = (Phone(seed: seed), try Computer(seed: seed + 100), Dice(state: seed + 200))
            let code = try computer.link()
            phone.start()
            try run(&phone, &computer, code) { phone, computer in
                if dice.chance(30) { computer.newDoor() }
                if dice.chance(10) { phone.endsAfter = phone.effects + 1 }
                if dice.chance(10) { phone.failsAt = phone.writes + 1 }
                if dice.chance(5) { phone.now += 60_000 }
                try ask(&phone, &computer, isLost: dice.chance(30))
            }
            if computer.devices.isEmpty {
                #expect(phone.records.isEmpty && phone.item == nil && phone.ended.has(code), "seed \(seed): \(phone.log)")
            } else {
                paired += 1
                #expect(Set(phone.records.map(\.deviceId)) == [computer.devices[0].id] && computer.devices.count == 1, "seed \(seed): \(phone.log)")
            }
        }
        #expect(paired > 30)
    }

    // MARK: Somebody changed the link

    /// What he changed, and so what he can do. At any address but the computer's own he passes on what comes, as far as he can.
    private enum Change: CaseIterable {
        case address, machine, pairing, secret, signKey, agreeKey, bothKeys
    }

    /// Stands where the changed link leads.
    private struct Between {
        let change: Change
        var dice: Dice
        /// With his own keys, and otherwise like the computer. He knows the phone's digits as soon as it can show them.
        var his: Computer
        /// His own phone, with which he wants to be paired.
        var item: PairingItem
        var link: String

        init(_ change: Change, _ computer: Computer, seed: UInt64) throws {
            self.change = change
            dice = Dice(state: seed)
            let elsewhere = "https://studi0.example.ts.net:7332"
            his = try Computer(asIf: computer, seed: seed + 1, address: elsewhere)
            item = try #require(PairingItem(computer.link(), readAt: morning, keys: dice.keys()))
            // Each value of the link, his or the computer's.
            func values(_ link: String) -> [String: String] {
                let parts = link.dropFirst(ProofLink.prefix.count).split(separator: "&")
                return Dictionary(uniqueKeysWithValues: parts.map { (String($0.prefix(2)), String($0.dropFirst(2))) })
            }
            let (right, hisOwn) = try (values(computer.link()), values(his.link()))
            let changed: [String: String] =
                switch change {
                case .address: ["u=": elsewhere]
                case .machine: ["m=": dice.id()]
                case .pairing: ["p=": dice.id()]
                case .secret: ["s=": dice.text(32)]
                case .signKey: hisOwn.filter { $0.key == "k=" }
                case .agreeKey: hisOwn.filter { $0.key == "a=" }
                case .bothKeys: hisOwn
                }
            link = ProofLink.prefix + ProofLink.names.map { $0 + (changed[$0] ?? right[$0]!) }.joined(separator: "&")
            #expect(try ProofLink(link) != nil && link != computer.link())
        }

        mutating func answer(_ wire: Wire, _ computer: inout Computer, now: Int64) throws -> Reply {
            guard change == .bothKeys else {
                let reply = try computer.answer(wire, now: now)
                guard change == .signKey, case .signed(var signed) = reply else { return reply }
                // The computer answers to its own address. He cannot read it, and puts his name under it.
                let text = try #require(signed.fields(wire).proofText(sentBody: signed.body))
                signed.proof = try #require(his.keys.sign(text))
                return .signed(signed)
            }
            // For himself he asks the computer, as a phone of his own.
            var me = Phone(seed: dice.next())
            me.now = now
            (me.item, me.open) = (item, item.random == nil ? .askPair(item, number: 0) : .askToken(item, nil, number: 0))
            var heard: [String: JSONValue] = [:]
            try me.ask { heard = try Self.words(of: computer.answer($0, now: now), to: $0, &computer); return .unsigned(500) }
            if item.random == nil, let random = heard["random"]?.string { item = item.with(random: random, door: computer.door) ?? item }

            // To the phone he is what he wants. Most of the time that is a computer whose person typed the right digits.
            let reply = try his.answer(wire, now: now)
            if let digits = his.parts?.digits, dice.chance(70) { _ = his.type(digits) }
            guard dice.chance(40), let exchange = his.keys.exchange(wire.key) else { return reply }
            let sayings: [[String: String]] = [
                ["status": "paired", "deviceId": dice.id()], ["status": "waiting"], ["status": "confirmed", "nonce": dice.text(32)],
                ["status": "requested", "random": dice.text(32)], ["status": "done"],
            ]
            return dice.chance(20) ? .unsigned(502) : try his.say(sayings.randomElement(using: &dice)!, 200, wire, exchange)
        }

        /// What the computer said to him. He made the request, so he can open it. Here the computer opens it for him.
        private static func words(of reply: Reply, to wire: Wire, _ computer: inout Computer) throws -> [String: JSONValue] {
            guard case .signed(let signed) = reply, let body = computer.keys.exchange(wire.key)?.keys(signed.fields(wire).sealText)?.open(signed.body) else { return [:] }
            return try JSONDecoder().decode([String: JSONValue].self, from: body)
        }
    }

    /// The computer shows its four digits only when the six fitted, and over a changed link they do not. So a person who does what
    /// the screens say finds nothing to type, whatever the other one answers and whenever the app ends.
    @Test(arguments: Change.allCases) private func overAChangedLinkNobodyIsPaired(_ change: Change) throws {
        var places: Set<String> = []
        for seed in 1...30 as ClosedRange<UInt64> {
            var (phone, computer) = (Phone(seed: seed), try Computer(seed: seed + 100))
            var between = try Between(change, computer, seed: seed + 200)
            // In every other run the app is ended too, each time after another effect.
            if seed.isMultiple(of: 2) { phone.endsAfter = Int(seed) / 2 }
            phone.start()
            let person = try run(&phone, &computer, between.link) { phone, computer in
                let now = phone.now
                try phone.ask { try between.answer($0, &computer, now: now) }
            }
            #expect(person.four == nil && phone.records.isEmpty && computer.devices.isEmpty, "seed \(seed): \(phone.log)")
            // No finger was asked for, and the code is over for good.
            #expect(!phone.log.contains("finger") && phone.approvals.isEmpty && phone.item == nil && phone.ended.has(between.link))
            phone.start()
            phone.send(.read(between.link))
            #expect(phone.flow.state == .scan && phone.flow.notice == .endedBefore)
            if person.typed > 0 { places.insert("digits") }
            if between.item.random != nil { places.insert("his own phone") }
        }
        // He got as far as this, or the test shows nothing.
        #expect(places == (change == .bothKeys ? ["digits", "his own phone"] : change == .signKey ? ["digits"] : []))
    }
}
