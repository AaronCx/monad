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
        for (words, expected) in all { #expect(words == expected && !words.contains("\u{2013}") && !words.contains("\u{2014}")) }
    }
}
