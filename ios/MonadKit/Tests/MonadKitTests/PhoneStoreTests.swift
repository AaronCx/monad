import Foundation
import Testing

@testable import MonadKit

/// A chat on this iPhone has no original on a computer. So nothing that can be wrong with a file takes one away, and only Delete does.
@Suite struct PhoneStoreTests {
    private let folder = FileManager.default.temporaryDirectory.appending(path: "monad-chats-\(UUID().uuidString)")
    private let id = UUID()

    private static let time = "2027-01-01T20:15:00.000Z"
    /// The time of each file that `leave` makes.
    private static let old = Date(timeIntervalSince1970: 1_798_761_600), oldTime = "2027-01-01T00:00:00.000Z"

    private static func answer(_ text: String, _ end: PhoneEnd?) -> PhoneAnswer {
        PhoneAnswer(model: "apple", name: "Apple's model", text: text, end: end, from: 0)
    }
    private static let chat = PhoneChat(
        changed: time, draft: "And \"now\"?",
        turns: [
            PhoneTurn(at: time, said: "What is a lantern?", answer: answer("A lamp.\n\n- with a handle \u{1F3EE}", .whole)),
            PhoneTurn(at: time, said: "Go on", answer: PhoneAnswer(model: "apple", name: "Apple's model", end: .busy, until: time, from: 1)),
            PhoneTurn(at: time, said: "Go on", answer: PhoneAnswer(model: "apple", name: "Apple's model", text: "It", end: .failed, why: "No room", from: 1)),
        ])
    /// As it is written while the answer comes.
    private static let running = PhoneChat(changed: time, turns: [PhoneTurn(at: time, said: "Go on", answer: answer("It was", nil))])

    private func file(_ id: UUID, _ ending: String = ".json") -> URL { folder.appending(path: id.uuidString.lowercased() + ending) }

    /// As another version of the app, or a broken disk, left it.
    private func leave(_ text: String, as id: UUID) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data(text.utf8).write(to: file(id))
        try FileManager.default.setAttributes([.modificationDate: Self.old], ofItemAtPath: file(id).path(percentEncoded: false))
    }

    private func names() throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: folder.path(percentEncoded: false)).sorted() }

    private func allow(_ rights: Int, _ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: rights], ofItemAtPath: url.path(percentEncoded: false))
    }

    /// What the next start of the app finds.
    private func found() async -> [PhoneStore.Found] { await PhoneStore(folder: folder).look().found }

    private func read(_ text: String) async throws -> PhoneChat? {
        try leave(text, as: id)
        guard case .chat(id, let chat)? = await found().first else { return nil }
        return chat
    }

    // MARK: What comes back

    @Test func aChatComesBackAsItWas() async throws {
        let store = PhoneStore(folder: folder)
        try await store.write(PhoneChat(changed: Self.time, draft: "Wh"), as: id)
        try await store.write(Self.chat, as: id)
        #expect(await found() == [.chat(id, Self.chat)])
        #expect(try names() == [file(id).lastPathComponent])
        let fields = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: file(id)))
        #expect(fields["version"] == 1)
        // One in which nothing was asked yet is not empty: somebody wrote that.
        let draft = PhoneChat(changed: Self.time, draft: "Wh")
        try await store.write(draft, as: id)
        #expect(await found() == [.chat(id, draft)])
    }

    @Test(arguments: PhoneEnd.allCases) func eachEndComesBack(end: PhoneEnd) async throws {
        let chat = PhoneChat(changed: Self.time, turns: [PhoneTurn(at: Self.time, said: "Go on", answer: Self.answer("It was", end))])
        try await PhoneStore(folder: folder).write(chat, as: id)
        #expect(await found() == [.chat(id, chat)])
    }

    /// In memory a chat is with whoever shows it. The store has nothing to give then, and fails at nothing.
    @Test func withoutAFolderNothingIsKept() async throws {
        let store = PhoneStore(folder: nil)
        try await store.write(Self.chat, as: id)
        try await store.remove(id)
        let look = await store.look()
        #expect(look.found.isEmpty && look.later == 0)
    }

    @Test func aTitleIsTheFirstLineOfTheFirstMessage() {
        func title(_ said: String...) -> String? { PhoneChat(changed: Self.time, turns: said.map { PhoneTurn(at: Self.time, said: $0) }).title }
        #expect(title() == nil && PhoneChat(changed: Self.time, draft: "Wh").title == nil)
        #expect(title("What is a lantern?\nAnd a lamp?", "Go on") == "What is a lantern?")
        #expect(title("\n  \r\n\tA lantern\r\nis this") == "A lantern")
        #expect(title(String(repeating: "\u{1F3EE}", count: 61)) == String(repeating: "\u{1F3EE}", count: 60))
    }

    // MARK: Files of other versions

    /// Nothing but the words is needed, and one odd field takes nothing else with it.
    @Test(arguments: [
        #"{"turns":[{"said":"Hi"}]}"#,
        #"{"version":1,"changed":5,"draft":["x"],"turns":[{"at":null,"said":"Hi","answer":"no","again":7}]}"#,
        #"{"changed":null,"draft":null,"turns":[{"at":{},"said":"Hi","answer":{"model":1,"name":{},"text":false,"until":7,"why":[],"from":"x"}}]}"#,
    ]) func aFieldThatIsMissingOrOddIsNoDamage(text: String) async throws {
        let left = PhoneTurn(at: "", said: "Hi", answer: PhoneAnswer(model: "", name: "", end: .left))
        #expect(try await read(text) == PhoneChat(changed: Self.oldTime, turns: [left]))
        let odd = #"{"changed":"\#(Self.time)","turns":[{"said":"Hi","answer":{"model":"apple","text":"Hello","end":"whole","until":3,"from":0.5}}]}"#
        let whole = PhoneTurn(at: "", said: "Hi", answer: PhoneAnswer(model: "apple", name: "", text: "Hello", end: .whole))
        #expect(try await read(odd) == PhoneChat(changed: Self.time, turns: [whole]))
    }

    @Test func aFileWithMoreFieldsIsRead() async throws {
        let text = #"""
            {"version":1,"changed":"\#(Self.time)","draft":"","name":"Lamps","turns":[{"at":"\#(Self.time)","said":"Go on","photos":[{"id":1}],
             "answer":{"model":"apple","name":"Apple's model","text":"It was","end":"whole","from":0,"thought":{"text":"Hm"}}}]}
            """#
        let turn = PhoneTurn(at: Self.time, said: "Go on", answer: Self.answer("It was", .whole))
        #expect(try await read(text) == PhoneChat(changed: Self.time, turns: [turn]))
    }

    @Test(arguments: [#""paused""#, "7", #"{"by":"a person"}"#, "null"]) func anUnknownEndIsEnded(end: String) async throws {
        let answer = try await read(#"{"turns":[{"said":"Hi","answer":{"text":"Hello","end":\#(end)}}]}"#)?.turns.first?.answer
        #expect(answer?.end == .ended && answer?.text == "Hello")
    }

    @Test func noEndIsLeft() async throws {
        try await PhoneStore(folder: folder).write(Self.running, as: id)
        var left = Self.running
        left.turns[0].answer?.end = .left
        #expect(await found() == [.chat(id, left)])
        // The same with another try, which is one answer with the old one from then on.
        for (old, new, text) in [("It was", "It", "It was"), ("It was", "It was a lamp", "It was a lamp"), ("It was", "", "It was"), ("", "It", "It")] {
            var chat = Self.running
            chat.turns[0].answer = Self.answer(old, .busy)
            chat.turns[0].again = Self.answer(new, nil)
            try await PhoneStore(folder: folder).write(chat, as: id)
            chat.turns[0] = PhoneTurn(at: Self.time, said: "Go on", answer: Self.answer(text, .left))
            #expect(await found() == [.chat(id, chat)], "\(old), then \(new)")
        }
    }

    @Test func aTurnWithoutAnAnswerIsLeft() async throws {
        var chat = Self.running
        chat.turns[0].answer = nil
        try await PhoneStore(folder: folder).write(chat, as: id)
        chat.turns[0].answer = PhoneAnswer(model: "", name: "", end: .left)
        #expect(await found() == [.chat(id, chat)])
        // What was tried again is there then, and no answer before it.
        chat.turns[0].answer = Self.answer("It", .left)
        let again = #"{"model":"apple","name":"Apple's model","text":"It","from":0}"#
        #expect(try await read(#"{"changed":"\#(Self.time)","turns":[{"at":"\#(Self.time)","said":"Go on","again":\#(again)}]}"#) == chat)
    }

    /// Of an answer and another try at the same message one stays, and nobody loses words by trying again.
    @Test func anotherTryTakesNoWordsAway() {
        let old = PhoneAnswer(model: "apple", name: "Apple's model", text: "It was a lamp", end: .failed, why: "No room", from: 2)
        func after(_ new: PhoneAnswer?, over before: PhoneAnswer?) -> PhoneTurn {
            var turn = PhoneTurn(at: Self.time, said: "Go on", answer: before, again: new)
            turn.takeAgain()
            return turn
        }
        func turn(_ answer: PhoneAnswer?) -> PhoneTurn { PhoneTurn(at: Self.time, said: "Go on", answer: answer) }
        #expect(after(nil, over: old) == turn(old) && after(nil, over: nil) == turn(nil))
        // A whole one takes its place, also a shorter one.
        #expect(after(Self.answer("A lamp", .whole), over: old) == turn(Self.answer("A lamp", .whole)))
        // Else the longer one stays, with all that is known of its words, and the end is that of the new try.
        #expect(after(Self.answer("It", .stopped), over: old) == turn(PhoneAnswer(model: "apple", name: "Apple's model", text: old.text, end: .stopped, from: 2)))
        let busy = PhoneAnswer(model: "apple", name: "Apple's model", end: .busy, until: Self.time, from: 0)
        #expect(after(busy, over: old) == turn(PhoneAnswer(model: "apple", name: "Apple's model", text: old.text, end: .busy, until: Self.time, from: 2)))
        #expect(after(Self.answer("It was a lamp, and", .stopped), over: old) == turn(Self.answer("It was a lamp, and", .stopped)))
        #expect(after(busy, over: nil) == turn(busy))
    }

    // MARK: Files that give no chat

    private func staysUntouched(_ text: String, _ seal: PhoneSeal) async throws {
        try leave(text, as: id)
        for start in 1...2 {
            #expect(await found() == [.sealed(PhoneSealed(id: id, seal: seal, changed: Self.oldTime))], "start \(start)")
            #expect(try names() == [file(id).lastPathComponent] && Data(contentsOf: file(id)) == Data(text.utf8), "start \(start)")
        }
    }

    /// An app of before would write less than it read.
    @Test(arguments: [
        #"{"version":2,"chats":{"a":1}}"#, #"{"version":2,"turns":[]}"#, #"{"version":"1b","turns":[{"said":"Hi"}]}"#,
        #"{"version":1.5,"turns":[{"said":"Hi"}]}"#, #"{"version":null,"turns":[{"said":"Hi"}]}"#,
    ]) func aNewerVersionStaysUntouched(text: String) async throws {
        try await staysUntouched(text, .newer)
    }

    @Test(arguments: [
        "{}", "[]", #""Hi""#, #"{"version":1,"draft":"Hi"}"#, #"{"turns":{}}"#, #"{"turns":["Hi"]}"#, #"{"turns":[{"said":5}]}"#,
        #"{"turns":[{"said":"Hi"},{"at":"now"}]}"#, #"{"turns":[],"draft":{"text":"Hi"}}"#,
    ]) func anotherShapeStaysUntouched(text: String) async throws {
        try await staysUntouched(text, .unknown)
    }

    @Test(arguments: ["", "Hello", #"{"version":1,"turns":[{"said":"Hi"#]) func noJSONIsPutAsideAndFoundAgain(text: String) async throws {
        try leave(text, as: id)
        let aside = file(id, ".json.unreadable")
        for start in 1...2 {
            #expect(await found() == [.sealed(PhoneSealed(id: id, seal: .damaged, changed: Self.oldTime, file: aside))], "start \(start)")
            #expect(try names() == [aside.lastPathComponent] && Data(contentsOf: aside) == Data(text.utf8), "start \(start)")
        }
    }

    /// The name that says it is damaged needs room in the folder. Without that it is shown all the same, and tried again at the next start.
    @Test func whatCannotBePutAsideIsShownWhereItIs() async throws {
        try leave("Hello", as: id)
        try allow(0o500, folder)
        #expect(await found() == [.sealed(PhoneSealed(id: id, seal: .damaged, changed: Self.oldTime, file: file(id)))])
        try allow(0o700, folder)
        #expect(await found() == [.sealed(PhoneSealed(id: id, seal: .damaged, changed: Self.oldTime, file: file(id, ".json.unreadable")))])
    }

    @Test func anEmptyChatIsNotKept() async throws {
        try await PhoneStore(folder: folder).write(PhoneChat(changed: Self.time), as: id)
        #expect(try names().count == 1)
        let look = await PhoneStore(folder: folder).look()
        #expect(look.found.isEmpty && look.later == 0)
        #expect(try names() == [])
    }

    /// None of them is a chat that cannot be read now either, and there is no folder before the first chat.
    @Test func otherFilesAreNoChats() async throws {
        let first = await PhoneStore(folder: folder).look()
        #expect(first.found.isEmpty && first.later == 0)
        try leave("Hello", as: id)
        let others = ["notes.json", ".DS_Store", "\(UUID().uuidString.lowercased()).txt"]
        for name in others { try FileManager.default.copyItem(at: file(id), to: folder.appending(path: name)) }
        try FileManager.default.removeItem(at: file(id))
        let look = await PhoneStore(folder: folder).look()
        #expect(look.found.isEmpty && look.later == 0)
        #expect(try names() == others.sorted())
    }

    // MARK: A second look

    /// As while the phone is locked: that there is a chat is known, and nothing of it.
    @Test func whatIOSDoesNotGiveIsAskedForAgain() async throws {
        try await PhoneStore(folder: folder).write(Self.chat, as: id)
        let store = PhoneStore(folder: folder)
        try allow(0o000, file(id))
        for _ in 1...2 {
            let look = await store.look()
            #expect(look.found.isEmpty && look.later == 1)
        }
        try allow(0o600, file(id))
        let look = await store.look()
        #expect(look.found == [.chat(id, Self.chat)] && look.later == 0)
        // And once only.
        let again = await store.look()
        #expect(again.found.isEmpty && again.later == 0)
    }

    /// A folder that says nothing must not look like one without chats.
    @Test func aFolderThatIOSDoesNotGiveIsNotEmpty() async throws {
        try await PhoneStore(folder: folder).write(Self.chat, as: id)
        let store = PhoneStore(folder: folder)
        try allow(0o000, folder)
        let look = await store.look()
        try allow(0o700, folder)
        #expect(look.found.isEmpty && look.later == 1)
        #expect(await store.look().found == [.chat(id, Self.chat)])
    }

    /// What the disk has of a chat in this app is older than the chat itself, and would end an answer that still comes.
    @Test func aChatWrittenHereIsNotFoundAgain() async throws {
        try await PhoneStore(folder: folder).write(Self.chat, as: id)
        let store = PhoneStore(folder: folder)
        try allow(0o000, file(id))
        #expect(await store.look().later == 1)
        let new = UUID()
        try await store.write(Self.running, as: new)
        try allow(0o600, file(id))
        let look = await store.look()
        #expect(look.found == [.chat(id, Self.chat)] && look.later == 0)
        #expect(await found().count == 2)
    }

    // MARK: Delete

    @Test func nothingIsWrittenAfterDelete() async throws {
        let store = PhoneStore(folder: folder), other = UUID()
        try await store.write(Self.chat, as: id)
        try await store.write(Self.chat, as: other)
        try await store.remove(id)
        #expect(try names() == [file(other).lastPathComponent])
        // The answer that still came, and was on its way to the disk.
        try await store.write(Self.running, as: id)
        #expect(try names() == [file(other).lastPathComponent])
        #expect(await store.look().found == [])
        // It was never saved, or it is gone already.
        try await store.remove(id)
        try await store.remove(UUID())
    }

    @Test func aDamagedOneIsDeletedByItsOtherName() async throws {
        try leave("Hello", as: id)
        let store = PhoneStore(folder: folder)
        #expect(await store.look().found.count == 1)
        try await store.remove(id)
        #expect(try names() == [])
    }

    /// The chat is still on screen then, and goes on.
    @Test func afterADeleteThatFailedItIsWrittenAgain() async throws {
        let store = PhoneStore(folder: folder)
        try await store.write(Self.running, as: id)
        try allow(0o500, folder)
        await #expect(throws: PhoneSaveMiss.other) { try await store.remove(id) }
        try allow(0o700, folder)
        try await store.write(Self.chat, as: id)
        #expect(await found() == [.chat(id, Self.chat)])
        #expect(await store.look().found == [])
    }

    // MARK: The disk

    @Test func aSaveThatFailsSaysWhy() async throws {
        let store = PhoneStore(folder: folder)
        try await store.write(Self.running, as: id)
        try allow(0o500, folder)
        await #expect(throws: PhoneSaveMiss.other) { try await store.write(Self.chat, as: UUID()) }
        try allow(0o700, folder)
        let below = [NSUnderlyingErrorKey: NSError(domain: NSPOSIXErrorDomain, code: Int(ENOSPC))]
        let full: [any Error] = [CocoaError(.fileWriteOutOfSpace), POSIXError(.ENOSPC), POSIXError(.EDQUOT), CocoaError(.fileWriteUnknown, userInfo: below)]
        for why in full {
            await store.refuse(why)
            await #expect(throws: PhoneSaveMiss.full, "\(why)") { try await store.write(Self.chat, as: id) }
        }
        await store.refuse(CocoaError(.fileWriteNoPermission))
        await #expect(throws: PhoneSaveMiss.other) { try await store.write(Self.chat, as: id) }
        // Whatever it was, the file of before is as it was.
        #expect(await found().count == 1)
        #expect(try names() == [file(id).lastPathComponent])
        await store.refuse(nil)
        try await store.write(Self.chat, as: id)
        #expect(await found() == [.chat(id, Self.chat)])
    }

    /// On a full disk a chat is deleted to get room.
    @Test func aFullDiskTakesADelete() async throws {
        let store = PhoneStore(folder: folder)
        try await store.write(Self.chat, as: id)
        await store.refuse(CocoaError(.fileWriteOutOfSpace))
        try await store.remove(id)
        #expect(try names() == [])
    }

    @Test func theFolderIsInNoBackup() async throws {
        try await PhoneStore(folder: folder).write(Self.chat, as: id)
        #expect(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    }
}
