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

private func link(_ dice: inout Dice, address: String = address) throws -> String {
    let computer = try ProofComputer(signKey: dice.bytes(32), agreeKey: dice.bytes(32))
    return try #require(computer.link(address: address, pairingId: dice.id(), secret: dice.text(32), machineId: dice.id()))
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
        return try [first, random, entry, #require(entry.with(door: dice.text(16))), entry.withApprovalOut(), entry.withOneMoreEntry().withOneMoreEntry().withApprovalOut()]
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
            #expect(field == "link" ? mark == changed.map { EndedCodes.Mark($0.string ?? "", readAt: morning) } : mark?.sha256 == EndedCodes.Mark(whole.text, readAt: 0).sha256)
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
        let first = try link(&dice)
        #expect(!ended.has(first))
        // Read last of all by a clock that was wrong. It is the oldest one.
        ended.add(.init(first, readAt: morning * 2))
        for number in 1..<100 {
            ended.add(.init("\(number)", readAt: Int64(number)))
            ended.add(.init("\(number)", readAt: Int64(number)))
        }
        #expect(ended.has(first) && ended.marks.count == 100)
        #expect(try EndedCodes(ended.data()) == ended)
        #expect(!ended.has(first.dropLast() + "_") && !ended.has(first + " "))
        ended.add(.init("100", readAt: 0))
        #expect(!ended.has(first) && ended.marks.count == 100)
        #expect((1...100).allSatisfy { ended.has("\($0)") })
        let text = try #require(String(data: ended.data(), encoding: .utf8))
        #expect(ended.marks[0] == .init("1", readAt: 1) && ended.marks[0].sha256 == SHA256.hex(Data("1".utf8)) && !text.contains("monad-pair"))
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
    let secrets = [item.link.secret, item.keys.reveal, item.text] + handles.flatMap { [$0.base64EncodedString(), Base64URL.encode($0), "\($0 as NSData)"] }
    for text in ["\(thing)", String(reflecting: thing), dumped] {
        #expect(!secrets.contains { text.contains($0) }, "\(type(of: thing))")
        #expect(!text.contains("32 bytes"), "a handle in \(type(of: thing))")
    }
}
