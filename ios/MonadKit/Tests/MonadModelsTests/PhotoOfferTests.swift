import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Whether photos can go with the next message, and what is said where they cannot.
@MainActor @Suite(.timeLimit(.minutes(1))) struct PhotoOfferTests {
    private static let blind = "Sonnet 5.5 cannot see photos. Choose another model"
    private static let twice = "That photo is there already."

    private static func models(_ sees: [String: Bool]) -> JSONValue {
        .array([("opus", "Opus 5.5"), ("sonnet", "Sonnet 5.5")].map { id, name in
            var one: [String: JSONValue] = ["id": .string(id), "name": .string(name)]
            one["seesPictures"] = sees[id].map(JSONValue.bool)
            return .object(one)
        })
    }
    /// Claude as the computer has it. `sees`: what it says of the backend, and nil where it says nothing.
    private static func claude(_ sees: Bool?, _ ofModels: [String: Bool]) -> JSONValue {
        var fields: [String: JSONValue] = ["id": "claude-acp", "name": "Claude", "state": "ready", "models": models(ofModels)]
        fields["seesPictures"] = sees.map(JSONValue.bool)
        return .object(fields)
    }
    private func open(_ sees: Bool?, _ ofModels: [String: Bool], on model: String = "opus") async throws -> PhotoStage {
        try await PhotoStage(model: model, set: { await $0.set(backends: [Self.claude(sees, ofModels)]) })
    }
    private func change(to model: String, in stage: PhotoStage) async throws {
        await stage.host.chooseAtTheComputer(model: model, in: stage.session)
        try await eventually("the news") { stage.talk.summary?.model == model }
    }

    // MARK: Who sees

    @Test(arguments: [
        (true, [:], .open), (false, [:], .off(.blind)), (nil, [:], .off(.notKnown)),
        (true, ["opus": false], .off(.blind)), (false, ["opus": true], .open), (nil, ["opus": true], .open),
        // What is known of another one says nothing.
        (nil, ["sonnet": true], .off(.notKnown)),
    ] as [(Bool?, [String: Bool], PhotoOffer)])
    func theModelCountsBeforeWhatRunsIt(sees: Bool?, ofModels: [String: Bool], offer: PhotoOffer) async throws {
        let stage = try await open(sees, ofModels, on: "sonnet")
        // From the list alone, while there is no answer about this session with its new model.
        await stage.line.before("GET options", times: .max) { throw URLError(.networkConnectionLost) }
        try await change(to: "opus", in: stage)
        #expect(stage.talk.photoOffer == offer)
        await stage.line.forget()
        await stage.talk.loadOptions()
        #expect(stage.talk.options?.model == "opus" && stage.talk.photoOffer == offer)
        await stage.end()
    }

    /// The list is from when the app began, and that answer is of now. One of the model of before says nothing any more.
    @Test func theAnswerOfTheSessionCountsFirst() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), gate = Gate()
        await stage.host.set(models: Self.models(["opus": true, "sonnet": true]), ofBackend: "claude-acp")
        await stage.line.before("GET options", times: .max) { await gate.wait() }
        try await change(to: "sonnet", in: stage)
        #expect(stage.talk.photoOffer == .off(.blind))
        await gate.open()
        try await eventually("its answer") { stage.talk.photoOffer == .open }
        await stage.end()
    }

    /// The news of a choice on this phone come after its answer. A model of which the computer knows nothing is not what the one of before was.
    @Test func theAnswerToAChoiceCountsBeforeItsNews() async throws {
        let stage = try await open(nil, ["opus": true]), talk = stage.talk
        await stage.choose(.tiny(1))
        #expect(talk.photoOffer == .open)
        await stage.host.withhold("event", "session")
        #expect(await talk.choose(model: "sonnet"))
        #expect(talk.summary?.model == "opus" && talk.photoOffer == .off(.notKnown))
        #expect(talk.photoNotice == "Studio does not know whether Sonnet 5.5 can see photos. Choose another model, or take the photos out.")
        await stage.end()
    }

    /// One that is away is not too old.
    @Test func aComputerThatHasSaidNothing() async throws {
        let host = FakeMachine(name: "Studio"), key = SoftwareKey(), app = AppModel(environment([host]))
        await host.set(takesPhotos: true)
        let session = await host.tell("a")
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let talk = app.machines[0].conversation(session)
        #expect(talk.photoOffer == .off(.notSaid) && talk.whyNoMore == "Studio has not said yet whether it takes photos." && talk.photoNotice == nil)
        // Another model would not help.
        #expect(!talk.wantsAnotherModel)
        // While it is still asked, nobody says that it is away.
        #expect(!talk.isAway)
        await host.set(isReachable: false)
        await app.becomeActive()
        try await eventually("it is away") { talk.isAway }
        #expect(talk.words(for: .missed) == "Studio is away. The photo comes when it is back.")
        await app.end()
    }

    /// There is no button for them then. They can be there from before, when somebody went back to an older monad.
    @Test func aComputerThatIsTooOld() async throws {
        let stage = try await PhotoStage(set: { await $0.set(takesPhotos: false) }), talk = stage.talk
        #expect(talk.photoOffer == .none && talk.whyNoMore == nil && talk.whyNotThese == nil && talk.photoNotice == nil)
        await stage.choose(.tiny(1))
        #expect(talk.photoNotice == "monad on Studio is too old for photos. Update it, or take the photos out.")
        #expect(talk.canChoose && !talk.wantsAnotherModel)
        await talk.send()
        #expect(talk.outbox.isEmpty && talk.tray.items.count == 1)
        await stage.end()
    }

    // MARK: What is said

    /// They stay, whatever the chat runs on. Somebody can choose another model, and does not want to look for them again.
    @Test func theyStayAndCannotBeSent() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), talk = stage.talk
        await stage.choose(.tiny(1), .tiny(1))
        talk.draft = "look"
        #expect(talk.whyNotThese == nil && talk.photoNotice == Self.twice)
        try await change(to: "sonnet", in: stage)
        // What keeps them from going comes first, and what became of the other one behind it: whoever takes this one out would never read that.
        #expect(talk.photoNotice == "\(Self.blind), or take the photos out. \(Self.twice)" && talk.tray.items.count == 1 && talk.hasSomething)
        await talk.send()
        #expect(talk.outbox.isEmpty && talk.draft == "look" && talk.tray.items.count == 1)
        #expect(await stage.requests().isEmpty)
        try await change(to: "opus", in: stage)
        #expect(talk.photoNotice == Self.twice)
        await talk.send()
        try await stage.got("look 1")
        #expect(talk.photoNotice == nil)
        await stage.end()
    }

    /// Only whoever tapped it reads why it does nothing, and only while that is so.
    @Test func whyTheButtonDoesNothing() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), talk = stage.talk
        try await change(to: "sonnet", in: stage)
        #expect(talk.whyNoMore == "\(Self.blind)." && talk.photoNotice == nil)
        talk.tray.asksWhy = true
        #expect(talk.photoNotice == talk.whyNoMore)
        try await change(to: "opus", in: stage)
        #expect(talk.whyNoMore == nil && talk.photoNotice == nil)
        await stage.choose(.tiny(1), .tiny(2), .tiny(3), .tiny(4), .tiny(5))
        #expect(!talk.tray.asksWhy && talk.photoNotice == nil && talk.whyNoMore == "A message has at most 5 photos.")
        talk.tray.asksWhy = true
        #expect(talk.photoNotice == talk.whyNoMore)
        talk.tray.remove(talk.tray.items[0].id)
        #expect(talk.whyNoMore == nil && talk.photoNotice == nil && !talk.tray.asksWhy)
        await stage.end()
    }

    /// A tap that brings no word looks like a broken button. So the reason stands also beside whatever is said there already.
    @Test func whyTheButtonDoesNothingIsSaidInAnyCase() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), talk = stage.talk
        let stay = "5 photos are on Studio already and stay there until their room is needed.", full = "A message has at most 5 photos."
        // As when a message was taken back.
        talk.tray.show((1...5).map { Attachment(sha256: Photo.tiny($0).sha256, name: "One.jpg") }, stay: stay)
        #expect(talk.whyNoMore == full && talk.photoNotice == stay)
        talk.tray.asksWhy = true
        #expect(talk.photoNotice == "\(stay) \(full)")
        // A tile found out that one of them is nowhere.
        let gone = "A photo is not on Studio any more. Take it out, or choose it again."
        talk.tray.lost(Photo.tiny(1).sha256)
        #expect(talk.photoNotice == "\(gone) \(full)")
        // Where they cannot go at all, that is the reason too, and it stands there once.
        try await change(to: "sonnet", in: stage)
        #expect(talk.photoNotice == "\(Self.blind), or take the photos out.")
        await stage.end()
    }

    /// It has one place below the field, so that what sends stays in sight above the keyboard, whatever is said.
    @Test func whatStandsUnderTheField() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), talk = stage.talk, loading = PhotoWords.loading
        #expect(talk.underTheField(isLoading: false) == nil && talk.underTheField(isLoading: true) == loading)
        try await change(to: "sonnet", in: stage)
        talk.tray.asksWhy = true
        #expect(talk.underTheField(isLoading: true) == "\(Self.blind).")
        await stage.host.set(isWritable: false, of: stage.session)
        try await eventually("the news") { talk.whyNotSend != nil }
        let why = try #require(talk.whyNotSend)
        #expect(talk.underTheField(isLoading: true) == "\(why) Sonnet 5.5 cannot see photos.")
        talk.tray.asksWhy = false
        #expect(talk.underTheField(isLoading: true) == why)
        await stage.end()
    }

    /// One that waits there would reach the agent with a sentence in the place of each photo, and one that is here would only be refused again.
    @Test func aMessageThatIsOutAlready() async throws {
        let stage = try await open(nil, ["opus": true, "sonnet": false]), talk = stage.talk
        await stage.send("first")
        try await stage.got("first")
        await stage.send("look", .tiny(1))
        await stage.send("thanks")
        let (look, thanks) = (talk.outbox[0], talk.outbox[1])
        #expect(stage.states == [.queued, .queued] && talk.note(for: look) == nil && talk.whyNotAgain(look.prompt) == nil)
        #expect(!talk.wantsAnotherModel && !talk.isAway && talk.words(for: .missed) == "This photo did not come through.")
        try await change(to: "sonnet", in: stage)
        #expect(talk.note(for: look) == "Sonnet 5.5 cannot see the photos of this message. Choose another model, or take it back.")
        #expect(talk.note(for: thanks) == nil && talk.offersChoice(for: look) && !talk.offersChoice(for: thanks))
        #expect(talk.whyNotAgain(look.prompt) == "\(Self.blind) first." && talk.whyNotAgain(thanks.prompt) == nil && talk.wantsAnotherModel)
        await stage.end()
    }

    // MARK: A chat that keeps its model

    /// A local model in Claude Code, and one of monad's own loop with an address of its own.
    nonisolated private static let (local, own) = ("claude-local:ollama/qwen3:8b", "native:anthropic/qwen@http://127.0.0.1:1234/v1")
    private static let elsewhere = "For photos start a new session with another model"
    private static func server(_ sees: Bool?, isRunning: Bool = true) -> FakeMachine.Provider {
        FakeMachine.Provider("ollama", ["qwen3:8b"], isRunning: isRunning, forClaude: ["qwen3:8b"], sees: sees.map { ["qwen3:8b": $0] } ?? [:])
    }

    /// Nobody is told to choose another one there, and no button leads to a list with that one alone.
    @Test(arguments: [
        (local, false, "qwen3:8b cannot see photos."), (local, nil, "Studio does not know whether qwen3:8b can see photos."),
        (own, nil, "Studio does not know whether qwen can see photos."),
    ] as [(String, Bool?, String)])
    func nobodyIsToldToChooseAnotherOneThere(backend: String, sees: Bool?, fact: String) async throws {
        let stage = try await PhotoStage(model: nil, backend: backend, set: { await $0.set(providers: [Self.server(sees)]) }), talk = stage.talk
        #expect(talk.canChoose && !talk.wantsAnotherModel && talk.modelsNote == "This session keeps its model.")
        #expect(talk.whyNoMore == "\(fact) \(Self.elsewhere).")
        #expect(talk.whyNotAgain(NewPrompt(text: "look", attachments: [Attachment(sha256: Photo.tiny(1).sha256, name: "One.jpg")])) == "\(fact) \(Self.elsewhere).")
        await stage.choose(.tiny(1))
        #expect(talk.photoNotice == "\(fact) \(Self.elsewhere), or take them out.")
        await stage.end()
    }

    /// The list has no entry for it then. That is no word on whether it sees photos, and it can come back.
    @Test func itsServerIsOff() async throws {
        let stage = try await PhotoStage(model: nil, backend: Self.local, set: { await $0.set(providers: [Self.server(true)]) }), talk = stage.talk
        #expect(talk.photoOffer == .open)
        await stage.choose(.tiny(1))
        await stage.host.set(providers: [Self.server(true, isRunning: false)])
        await stage.machine.refresh()
        await talk.loadOptions()
        let words = "qwen3:8b is not offered on Studio now. Its server may be off. For another model start a new session."
        #expect(talk.photoNotice == words && talk.whyNoMore == words && talk.canChoose && !talk.wantsAnotherModel && !talk.canSendThis)
        #expect(PhotoWords.fact(talk.photoOffer, "qwen3:8b", on: "Studio") == "qwen3:8b is not offered on Studio now. Its server may be off.")
        await stage.host.set(providers: [Self.server(true)])
        await stage.machine.refresh()
        await talk.loadOptions()
        #expect(talk.photoNotice == nil && talk.canSendThis)
        await stage.end()
    }

    /// The server has the same model without eyes by now, and the message waits there.
    @Test func aMessageThatWaitsThere() async throws {
        let stage = try await PhotoStage(model: nil, backend: Self.local, set: { await $0.set(providers: [Self.server(true)]) }), talk = stage.talk
        await stage.send("first")
        try await stage.got("first")
        await stage.send("look", .tiny(1))
        let look = try talk.firstBelow()
        #expect(stage.states == [.queued] && talk.note(for: look) == nil && !talk.offersChoice(for: look))
        await stage.host.set(providers: [Self.server(false)])
        await stage.machine.refresh()
        await talk.loadOptions()
        #expect(talk.note(for: look) == "qwen3:8b cannot see the photos of this message. Take it back. \(Self.elsewhere).")
        #expect(talk.canChoose && !talk.offersChoice(for: look))
        await stage.end()
    }
}
