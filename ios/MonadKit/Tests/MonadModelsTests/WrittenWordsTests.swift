import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What a person writes and cannot see: it is said, it does not go out before they saw it written out, and one tap takes it away.
@MainActor @Suite(.timeLimit(.minutes(1))) struct WrittenWordsTests {
    nonisolated private static let pal = "pay\u{200B}pal"
    nonisolated private static let palShown = #"pay\u{200B}pal"#

    /// To the letter: for Swift two texts can be equal and have other letters.
    private func isEqual(_ a: String?, _ b: String) -> Bool { a?.utf8.elementsEqual(b.utf8) == true }

    // MARK: Remove them

    @Test func removeThemIsAnEdit() async throws {
        let stage = try await FolderStage(), new = await stage.sheet()
        #expect(new.unseenWords == nil && !new.isUnseenUnsaid)
        new.text = " \(Self.pal)\u{200B}\n"
        // Of what would be sent: the last one is cut off with the blanks.
        #expect(isEqual(new.unseenWords?.shown, Self.palShown) && new.unseenWords?.letters == "\u{200B}" && new.isUnseenUnsaid)
        new.removeUnseen()
        #expect(isEqual(new.text, " paypal\n") && new.unseenWords == nil && !new.isUnseenUnsaid)
        // So at the end alone nothing is said of it, and it goes with the others.
        new.text = "paypal\u{200B}"
        #expect(new.unseenWords == nil && !new.isUnseenUnsaid)
        // Where nothing is left nothing can start.
        new.text = "\u{2060}"
        #expect(new.canStart && new.isUnseenUnsaid)
        new.removeUnseen()
        #expect(new.text.isEmpty && !new.canStart)
        await stage.app.end()
    }

    /// The draft on the disk is the one without them, and it is another message than the one that was taken back.
    /// "|" is the cursor. iOS counts in UTF-16.
    @Test(arguments: [
        ("|a\u{200B}b", "|ab"), ("a|\u{200B}b", "a|b"), ("a\u{200B}|b", "a|b"), ("a\u{200B}b|", "ab|"), ("\u{200B}\u{200B}|", "|"), ("", ""),
        ("\u{1F600}\u{200B}\u{1F600}|\u{200B}c", "\u{1F600}\u{1F600}|c"), ("nothing |of it", "nothing |of it"),
    ])
    func theCursorStaysBeforeTheSameLetter(before: String, after: String) throws {
        let written = before.replacing("|", with: ""), place = before.prefix { $0 != "|" }.utf16.count
        #expect(WrittenWords.cursor(place, in: written) == after.prefix { $0 != "|" }.utf16.count)
        #expect(isEqual(Unseen(written)?.removed ?? written, after.replacing("|", with: "")))
    }

    @Test func aPlaceThatIsNoneHasNoOther() {
        #expect(WrittenWords.cursor(4, in: "a\u{200B}b") == nil && WrittenWords.cursor(-1, in: "ab") == nil)
        // Between the halves of a letter.
        #expect(WrittenWords.cursor(1, in: "\u{1F600}\u{200B}") == nil)
    }

    @Test func inAChatItIsAnotherMessage() async throws {
        let stage = try await PhotoStage(), talk = stage.talk
        talk.draft = Self.pal
        #expect(isEqual(talk.unseenWords?.shown, Self.palShown) && talk.isUnseenUnsaid && talk.canSendThis)
        talk.unseenWasSaid()
        await stage.line.before("POST prompt") { throw URLError(.cannotConnectToHost) }
        await talk.send()
        let first = try talk.firstBelow()
        try await eventually("it did not go out") { first.id == talk.outbox.first?.id && talk.outbox.first?.why != nil }
        await talk.takeBack(first.id)
        try await eventually("it is in the field again") { talk.outbox.isEmpty && talk.draft == Self.pal }
        // It is asked about anew there.
        #expect(talk.isUnseenUnsaid)
        talk.removeUnseen()
        #expect(isEqual(talk.draft, "paypal") && talk.unseenWords == nil)
        try await eventually("the draft is kept") { isEqual(try await stage.machine.store.draft(for: stage.session), "paypal") }
        await stage.line.forget()
        await talk.send()
        try await eventually("it is there") { talk.outbox.isEmpty && talk.items.contains { $0.row.prompt?.text == "paypal" } }
        #expect(talk.items.last { $0.row.isPrompt }?.row.promptId != first.id)

        talk.draft = "\u{2060}"
        talk.removeUnseen()
        #expect(talk.draft.isEmpty && !talk.hasSomething && !talk.canSendThis)
        await stage.end()
    }

    /// Swift takes two spellings of an accent for the same text, and one of them can come in the place of the other.
    @Test func anotherSpellingIsLookedAtToo() async throws {
        let stage = try await FolderStage(), new = await stage.sheet()
        new.text = "Caf\u{E9}\u{200B}s"
        new.text = "Cafe\u{301}\u{200B}s"
        #expect(isEqual(new.unseenWords?.shown, "Cafe\u{301}\\u{200B}s"))
        new.removeUnseen()
        #expect(isEqual(new.text, "Cafe\u{301}s"))
        await stage.app.end()
    }

    // MARK: The first tap

    @Test(arguments: ["claude-acp", "native:anthropic/claude-x"]) func nothingStartsBeforeItWasSaid(backend: String) async throws {
        let stage = try await FolderStage()
        if backend != "claude-acp" { await stage.host.set(providers: [FakeMachine.Provider("anthropic", ["claude-x"], hasKey: true)]) }
        await stage.machine.refresh()
        let new = await stage.sheet()
        new.model = new.models.first { $0.backend == backend }
        new.text = "Ask \(Self.pal)"
        new.seeLine()
        // The button does what it does without them, so a tap on it shows the text.
        let (reads, isNext) = (await stage.asked("GET /machine"), backend != "claude-acp")
        #expect(new.isReady && new.needsPage == isNext && new.isUnseenUnsaid)
        new.next()
        #expect(new.page == nil)
        #expect(await new.start() == nil && new.page == nil && stage.read.reasons.isEmpty && !new.isBusy && new.problem == nil)
        let (readsNow, starts) = (await stage.asked("GET /machine"), await stage.asked("POST /sessions"))
        #expect(readsNow == reads && starts == 0)
        #expect(isEqual(new.text, "Ask \(Self.pal)"))

        new.unseenWasSaid()
        // What is written behind them changes nothing, and one more of these letters does.
        new.text += " again"
        #expect(!new.isUnseenUnsaid)
        new.text += "\u{2060}!"
        #expect(new.isUnseenUnsaid)
        #expect(await new.start() == nil && new.page == nil)
        new.unseenWasSaid()
        if isNext {
            new.next()
            #expect(new.page != nil)
        } else {
            #expect(await new.startInSight() != nil && stage.read.reasons.count == 1)
            #expect(isEqual(try await stage.starts.first?.prompt.text, "Ask \(Self.pal) again\u{2060}!"))
        }
        // Without any of them nobody saw any, so the same ones are news after that.
        new.text = "Ask"
        new.text = "Ask \(Self.pal) again\u{2060}!"
        #expect(new.isUnseenUnsaid)
        await stage.app.end()
    }

    @Test func nothingIsSentBeforeItWasSaid() async throws {
        let stage = try await PhotoStage(), talk = stage.talk
        for round in 1...2 {
            // In the next message the very same letters are asked about once more.
            talk.draft = Self.pal
            #expect(talk.isUnseenUnsaid && talk.canSendThis)
            await talk.send()
            #expect(isEqual(talk.draft, Self.pal) && talk.outbox.isEmpty && talk.problem == nil)
            #expect(await stage.host.bodies.count { $0.request.hasSuffix("/prompt") } == round - 1)
            talk.unseenWasSaid()
            await talk.send()
            try await eventually("it is there") { talk.outbox.isEmpty && talk.items.count { $0.row.prompt?.text == Self.pal } == round }
            #expect(talk.draft.isEmpty && talk.saidUnseen == nil)
        }
        let sent = try await stage.host.bodies.filter { $0.request.hasSuffix("/prompt") }.map { try JSONDecoder().decode(NewPrompt.self, from: $0.body).text }
        #expect(sent.count == 2 && sent.allSatisfy { isEqual($0, Self.pal) })
        await stage.end()
    }

    // MARK: In a conversation

    /// What a finger is asked for once more is on screen, and the message reads the same before and after it went out.
    @Test func aMessageShowsThem() async throws {
        let stage = try await PhotoStage(), talk = stage.talk, family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"
        func send(_ text: String) async {
            talk.draft = text
            talk.unseenWasSaid()
            await talk.send()
        }
        func below() throws -> (shown: String?, note: String?) {
            let one = try talk.firstBelow()
            return (talk.unseen(of: one)?.shown, talk.unseenNote(for: one))
        }
        // One that is not there yet, and one that waits there.
        await stage.line.before("POST prompt") { throw URLError(.cannotConnectToHost) }
        await send("\(family) \(Self.pal)")
        try await eventually("it did not go out") { talk.outbox.first?.why != nil }
        #expect(try below() == ("\(family) \(Self.palShown)", "Has letters that cannot be seen."))
        let id = try talk.firstBelow().id
        await talk.sendAgain(id)
        try await eventually("it is in the conversation") { talk.outbox.isEmpty && talk.items.last { $0.row.isPrompt }?.row.promptId == id }
        // Nothing can be done about it there any more.
        let sent = try #require(talk.items.last { $0.row.isPrompt })
        #expect(sent.unseen?.shown == "\(family) \(Self.palShown)" && talk.unseenNote(on: sent) == nil)

        await stage.line.before("POST prompt") { throw URLError(.cannotConnectToHost) }
        await send(family)
        try await eventually("it did not go out either") { talk.outbox.first?.why != nil }
        #expect(try below() == (nil, nil))
        await talk.takeBack(try talk.firstBelow().id)

        // One that the agent never got.
        await stage.host.endNext(.failed("The agent ended."))
        await send(Self.pal)
        try await eventually("it can be sent once more") { talk.items.last { $0.row.isPrompt }.map { talk.lost($0.id) == .again } == true }
        let lost = try #require(talk.items.last { $0.row.isPrompt })
        #expect(lost.unseen?.shown == Self.palShown && talk.unseenNote(on: lost) == "Has letters that cannot be seen.")
        await stage.end()
    }

    /// Nothing can be done any more about one that is on its way, so nothing stands at it.
    @Test func whereNothingCanBeDoneNothingIsSaid() async throws {
        let stage = try await PhotoStage(), talk = stage.talk
        let all: [(ConversationModel.Outgoing.State, Bool)] = [
            (.waiting(isUnsure: false), true), (.sending, false), (.sent, false), (.queued, true), (.withdrawn, true), (.failed("x"), true), (.unsure("x"), true),
        ]
        for (state, isSaid) in all {
            let one = ConversationModel.Outgoing(prompt: NewPrompt(text: Self.pal), state: state), other = ConversationModel.Outgoing(prompt: NewPrompt(text: "a"), state: state)
            #expect(talk.unseenNote(for: one) == (isSaid ? WrittenWords.messageHasUnseen : nil) && talk.unseenNote(for: other) == nil, "\(state)")
        }
        await stage.end()
    }

    // MARK: Files

    nonisolated private static let notes = "\u{201C}notes.txt\u{201D} has letters that cannot be seen. Open it to see where. It is sent as it is."

    /// Other bytes would be another file with the same name. So it is only said, and nothing waits for it.
    @Test func aFileWithThem() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), talk = stage.talk
        // The colours of a log are no such letters.
        let (words, log) = ("Ask \(Self.pal).\n", "\u{1B}[31merror\u{1B}[0m\n")
        await stage.choose(files: .text("notes.txt", words), .text("build.log", log))
        let (first, second) = (try #require(TextFile(Data(words.utf8))), try #require(TextFile(Data(log.utf8))))
        #expect(talk.fileLines == [Self.notes] && talk.lines(above: first.sha256, "notes.txt") == [Self.notes] && talk.lines(above: second.sha256, "build.log").isEmpty)
        #expect(talk.unseenWords == nil && !talk.isUnseenUnsaid && talk.canSendThis)
        await talk.send()
        try await stage.got("notes.txt build.log")
        let row = try #require(talk.items.last { $0.row.isPrompt })
        #expect(row.row.attachments.map(\.sha256) == [first.sha256, second.sha256] && talk.unseenNote(on: row) == nil)
        let bytes = await stage.host.bodies.map(\.body)
        #expect(bytes.contains(Data(words.utf8)) && bytes.contains(Data(log.utf8)))
        await stage.end()
    }

    /// The whole file had some, and the part that goes can have none.
    @Test(arguments: [(FileName.End.first, true), (.last, false)]) func aPartIsLookedAtAnew(end: FileName.End, isSaid: Bool) async throws {
        let field = FileField(), words = "\(Self.pal)\n" + (1000..<1600).map { "\($0)\n" }.joined()
        await field.tray.add(files: [.text("notes.txt", words)])
        #expect(field.fileLines == [Self.notes])
        field.keep(end, of: try #require(field.tray.items.first).id, FileText(try #require(TextFile(Data(words.utf8)))))
        #expect(field.names == [end == .first ? "First part of notes.txt" : "Last part of notes.txt"])
        #expect(field.tray.items.first?.file?.known?.note?.hasUnseen == (isSaid ? true : nil) && field.fileLines.count == (isSaid ? 1 : 0))
    }

    /// It is kept with the drafts.
    @Test func aNoteOfAnOlderAppIsRead() throws {
        let old = #"{"isGuessed":true,"broken":0,"pages":12,"emptyPages":3}"#, note = try JSONDecoder().decode(FileNote.self, from: Data(old.utf8))
        #expect(note.hasUnseen == nil && note.isGuessed && note.pages == 12 && FileWords.lines(note, "a.pdf").count == 2)
        let now = ReadFile(name: "a", file: try #require(TextFile(Data(Self.pal.utf8))), note: note).note
        #expect(now.hasUnseen == true && now.pages == 12)
        #expect(try JSONDecoder().decode(FileNote.self, from: JSONEncoder().encode(now)) == now)
    }

    @Test func aMessageSaysItOfItsFilesToo() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesFiles: true) }), talk = stage.talk
        for (words, isSaid) in [(Self.pal, true), ("paypal", false)] {
            await stage.line.before("POST prompt") { throw URLError(.cannotConnectToHost) }
            await stage.choose(files: .text("notes.txt", words))
            await stage.send("look")
            try await eventually("it did not go out") { talk.outbox.first?.why != nil }
            let one = try talk.firstBelow()
            #expect(talk.unseen(of: one) == nil && talk.unseenNote(for: one) == (isSaid ? WrittenWords.messageHasUnseen : nil))
            // The agent ends before it has it, so it can go out once more.
            await stage.host.endNext(.failed("The agent ended."))
            await talk.sendAgain(one.id)
            try await eventually("it can be sent once more") { talk.items.last { $0.row.isPrompt }.map { $0.row.promptId == one.id && talk.lost($0.id) == .again } == true }
            #expect(talk.unseenNote(on: try #require(talk.items.last { $0.row.isPrompt })) == (isSaid ? WrittenWords.messageHasUnseen : nil))
        }
        await stage.end()
    }

    // MARK: All of it on a screen

    @Test func allOfItStandsInBlocks() {
        #expect(WrittenWords.blocks(of: "a\r\n\(Self.pal)\u{1B}\n\u{5D0}") == ["a\n\(Self.palShown)\\u{1B}\n\u{5D0}"])
        // Without the ends, as it would be sent.
        #expect(WrittenWords.blocks(of: " a\u{200B}\n") == ["a"] && WrittenWords.blocks(of: "").isEmpty)
        // iOS draws nothing of a text that is too high, and every one of these goes on below.
        for end in ["\n", "\r\n", "\r", "\u{2028}", "\u{2029}"] {
            #expect(WrittenWords.blocks(of: (1...41).map(String.init).joined(separator: end)).map { $0.split(separator: "\n").count } == [20, 20, 1], "\(end.unicodeScalars.map(\.value))")
        }
    }

    // MARK: The words

    @Test func theSentences() {
        let all = [
            (WrittenWords.hasUnseen, "This text has letters that cannot be seen."), (WrittenWords.remove, "Remove them"), (WrittenWords.removed, "They are gone."),
            (WrittenWords.showsAll, "Shows all of it"), (WrittenWords.title, "Your message"), (WrittenWords.messageHasUnseen, "Has letters that cannot be seen."),
        ]
        // And how long it is.
        #expect(WrittenWords.showsSome(41, 8) == "41 lines, 8 are shown" && WrittenWords.showsSome(2, 1) == "2 lines, 1 is shown" && WrittenWords.showsSome(1204, 3) == "1,204 lines, 3 are shown")
        #expect(WrittenWords.showsSomeInShort(41, 2) == "2 of 41 lines" && WrittenWords.showsSomeInShort(1204, 2) == "2 of 1,204 lines")
        for (words, expected) in all { #expect(words == expected && !words.contains("\u{2013}") && !words.contains("\u{2014}")) }
    }
}
