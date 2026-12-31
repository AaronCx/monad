import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

@Suite struct ModelWordsTests {
    private static let info = MachineInfo(
        id: "m", name: "Studio", platform: "darwin", version: "0.4.0", capabilities: ["options-v1"],
        backends: [
            MachineInfo.Backend(id: "claude-acp", name: "Claude Code", state: .ready, models: [ModelChoice(id: "sonnet", name: "Sonnet 5.5")]),
            MachineInfo.Backend(id: "native:openai-compatible/qwen", name: "On this computer", state: .ready, models: [ModelChoice(id: "qwen", name: "Qwen 3")]),
        ])

    private static func change(_ backend: String, _ model: String?, _ effort: String? = nil, by: String? = "human", deviceId: String? = nil) -> String {
        ModelWords.changed(OptionsChanged(backend: backend, model: model, effort: effort, by: by, deviceId: deviceId), info, mine: "duo")
    }

    private static let changes = [
        change("claude-acp", "sonnet", "low"), change("claude-acp", "sonnet"), change("claude-acp", nil, "high"), change("claude-acp", "gone"),
        change("native:openai-compatible/qwen", "qwen"), ModelWords.changed,
    ]
    private static let refusals = ["model", "effort", "speed"].map { ModelWords.refused(.init(rawValue: $0)) }
    private static func waits(_ option: String, message: Bool = false) -> ConversationModel.WaitsFor {
        let refused = OptionRefused(refused: .init(rawValue: option), promptId: "p", waits: .choice)
        return message ? .choiceAndMessage(refused) : .choice(refused)
    }
    private static let notices = ["model", "effort", "speed"].flatMap { option in
        [false, true].flatMap { message in [1, 3].map { ModelWords.notice(waits(option, message: message), $0) } }
    }
    /// On the computer's own loop, where messages are not signed, and for what is no choice.
    private static let onHold = [false, true].flatMap { message in
        [1, 3].flatMap { count in [true, false].map { ModelWords.notice(waits("model", message: message), count, isMonad: true, isSigned: $0) } }
    } + [1, 3].flatMap { count in
        [HeldFor.asking, .switching, nil].map {
            HeldQueue(count: count, first: "p", heldFor: $0, saysWhy: true, refused: nil, needsSignature: false, isWritable: true, isMonad: false).notice
        }
    } + [1, 3].map(ModelWords.noticeOfMissing)
    private static let captions = ["model", "effort", "speed"].flatMap { option in
        [false, true].map { ModelWords.queued(.init(rawValue: option), canStartOthers: $0) }
    }
    private static let atAStart = [
        ModelWords.whatAHarnessIs, ModelWords.unchecked("Studio"), ModelWords.ownModel, ModelWords.ownModelOfSeveral, ModelWords.notAvailable("Studio"), ModelWords.noneWorks("Studio"),
        ModelWords.gone("Opus 5.5", "Studio"), ModelWords.off("Opus 5.5", "Studio"), ModelWords.effortGone("Opus 5.5"),
        ModelWords.changedBeforeTheStart("Studio"), ModelWords.tooLateToStart, ModelWords.noHit, ModelWords.fixLost,
    ]
    private static let inASession = [
        ModelWords.runsItsOwn("Claude Code"), ModelWords.notOffered, ModelWords.localNotOffered, ModelWords.effortsNotKnown, ModelWords.noOptions("Studio"),
        ModelWords.fromTheNextOn, ModelWords.effortLost, ModelWords.nothingChanged, ModelWords.unsure("Studio"), ModelWords.changing,
        ModelWords.didNotCount("Studio said no."), ModelWords.unsureChange, ModelWords.unsureChange(on: "qwen", "pc"),
    ]
    private static let anthropic = MachineInfo.Provider(id: "anthropic", name: "Anthropic", here: false, paid: true, ask: "", mark: "")
    private static let titles = [
        ModelWords.title(anthropic, on: "Studio", isAlone: true),
        ModelWords.title(.init(id: "pc", name: "pc", here: false, paid: false, ask: "", mark: ""), on: "Studio", isAlone: true),
        ModelWords.title(.init(id: "studio", name: "studio", here: true, paid: false, ask: "", mark: ""), on: "Studio", isAlone: true),
        ModelWords.title(.init(id: "studio", name: "studio", here: true, paid: true, ask: "", mark: ""), on: "Studio", isAlone: false),
    ]
    private static let whereAProviderIsChosen = [
        ModelWords.keepsItsModel, ModelWords.runsOnlyThese("Claude Code"), ModelWords.nextUsesTheNewOne, ModelWords.notOfferedNow("Studio"),
        ModelWords.unsureAgain, ModelWords.noKey, ModelWords.nobodyNamed("Studio"), ModelWords.settingsChanged("Studio"), ModelWords.tooLate, ModelWords.unsureYes("Studio"),
        ModelWords.overtaken(by: "qwen", "pc"), ModelWords.unsure(on: "qwen", "pc"),
    ]
    /// What is no sentence.
    private static let parts = titles + [
        ModelWords.messageHeld, ModelWords.refusedAsSaid, ModelWords.all(30), ModelWords.search, ModelWords.models(1), ModelWords.models(2), ModelWords.onlyHere, ModelWords.agree, ModelWords.readOn, ModelWords.notNow, ModelWords.paid,
        ModelWords.spokenModel("claude-x", effort: nil, isPaid: true),
        ModelWords.chosen("claude-x", under: "Anthropic, paid by use"), agreed(by: "Duo", deviceId: "duo"),
        ModelWords.spoken(ModelItem(ModelChoice(id: "claude-x", name: "claude-x"), on: "native:anthropic/claude-x"), under: "Anthropic, paid by use", isMarked: true),
    ]
    private static let all = changes + refusals + notices + Array(Set(onHold)) + captions + [ModelWords.didNotArrive, ModelWords.tooLong] + atAStart
        + inASession + whereAProviderIsChosen + [switched("native:pc/qwen", by: "Duo", deviceId: "duo")]

    /// On a computer that says who gets a chat.
    private static let provider = MachineInfo(id: "m", name: "Studio", platform: "darwin", version: "0.4.0", capabilities: ["options-v1", "providers-v1"], backends: [])
    private static func switched(_ backend: String, by: String?, deviceId: String?, agreed: String? = nil, info: MachineInfo? = provider) -> String {
        let model = LoopModel(backend)?.model
        return ModelWords.changed(OptionsChanged(backend: backend, model: model, by: by, deviceId: deviceId, agreed: agreed), info, mine: "duo")
    }
    private static func agreed(by: String?, deviceId: String?) -> String { switched("native:anthropic/claude-x", by: by, deviceId: deviceId, agreed: "Anthropic gets this whole chat.") }

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for text in Self.all + Self.parts {
            #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
            let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
            #expect(words.isDisjoint(with: ["backend", "option", "options", "refused", "queue", "held", "prompt", "vendor", "unsigned", "native", "mark"]) || text == ModelWords.unsure("Studio"), "\(text)")
            // That nothing is paid means only that no price is known.
            #expect(words.isDisjoint(with: ["free", "costs"]), "\(text)")
        }
    }

    /// Two that need different things never sound the same.
    @Test func everyStateHasWordsOfItsOwn() {
        #expect(Set(Self.all + Self.parts).count == Self.all.count + Self.parts.count)
        for text in Self.all { #expect(text.first.map { $0.isUppercase || $0.isNumber } == true && text.hasSuffix("."), "\(text)") }
    }

    @Test func whatHoldsFromTheNextMessageOnAndWhoChoseIt() {
        #expect(Self.change("claude-acp", "sonnet", "low", by: "Duo", deviceId: "duo") == "From the next message on: Sonnet 5.5, effort Low. Chosen by you.")
        #expect(Self.change("claude-acp", "sonnet", "low", by: "Air", deviceId: "air") == "From the next message on: Sonnet 5.5, effort Low. Chosen by Air.")
        #expect(Self.change("claude-acp", "sonnet", "low") == "From the next message on: Sonnet 5.5, effort Low. Chosen on the computer.")
    }

    /// Not from the next message on: one whose answer had not begun can have gone along. The provider is the name in the id, because nobody knows today
    /// what it was called then.
    @Test func whoHasTheChatNowAndWhoChoseIt() {
        #expect(Self.switched("native:anthropic/claude-x", by: "Duo", deviceId: "duo") == "Changed to claude-x (anthropic). Chosen by you.")
        #expect(Self.switched("native:pc/qwen", by: "Air", deviceId: "air") == "Changed to qwen (pc). Chosen by Air.")
        #expect(Self.switched("native:pc/qwen", by: "human", deviceId: nil) == "Changed to qwen (pc). Chosen on the computer.")
        // Before the computer has said what it can do, this is true all the same.
        #expect(Self.switched("native:pc/qwen", by: "human", deviceId: nil, info: nil) == "Changed to qwen (pc). Chosen on the computer.")
    }

    @Test func whoAgreed() {
        #expect(Self.agreed(by: "Duo", deviceId: "duo") == "claude-x (anthropic). Agreed by you, for this chat:")
        #expect(Self.agreed(by: "Tablet", deviceId: "air") == "claude-x (anthropic). Agreed by Tablet, for this chat:")
    }

    @Test func whatIsHeardOfAModel() {
        #expect(
            Self.parts.suffix(4) == [
                "Model, claude-x, paid by use", "claude-x is chosen, Anthropic, paid by use", "claude-x (anthropic). Agreed by you, for this chat:",
                "claude-x, Anthropic, paid by use, selected",
            ])
        let qwen = ModelItem(ModelChoice(id: "qwen", name: "qwen", description: "Only in this chat"), on: "native:pc/qwen")
        #expect(ModelWords.spoken(qwen, under: nil, isMarked: false) == "qwen, Only in this chat")
        #expect(ModelWords.spokenModel("a\u{202E}b", effort: "High", isPaid: false).hasSuffix("b, effort High") && ModelWords.paid == ", paid")
        #expect(!ModelWords.spokenModel("a\u{202E}b", effort: nil, isPaid: false).contains("\u{202E}"))
    }

    /// "Xhigh" is no word.
    @Test func howAnEffortIsCalled() {
        #expect(["low", "xhigh", "max", "ultracode"].map(ModelWords.name(ofEffort:)) == ["Low", "Extra high", "Max", "Ultracode"])
        #expect(!ModelWords.name(ofEffort: "a\u{202E}b").contains("\u{202E}"))
    }

    @Test func whatIsSaidWhereAProviderIsChosen() {
        #expect(
            Self.whereAProviderIsChosen == [
                "This session keeps its model.", "Claude Code runs only these. For another agent start a new session.",
                "The answer under way can still come from the model of before. The next message uses the new one.", "Not offered on Studio now. Nothing changed.",
                "Not sure whether that counted. Choose it again.", "This phone has no key any more. Pair it again to agree.",
                "Studio did not say who would get this chat. Nothing changed.",
                "The settings on Studio changed, perhaps only the address. Nothing changed for this chat.", "That did not count: it came too late. Agree once more.",
                "Not sure whether Studio got your yes. Choose the model again. If it asks once more, the yes did not count.",
                "Somebody chose another model meanwhile: qwen (pc).", "Not sure whether that counted. By the last news the chat is on qwen (pc).",
            ])
        #expect([ModelWords.onlyHere, ModelWords.agree, ModelWords.readOn, ModelWords.notNow] == ["Only in this chat", "Agree for this chat", "Read on", "Not now"])
    }

    /// Without it, a change of the effort alone would read like one of the model.
    @Test(arguments: [nil, "default"]) func theVendorsOwnEffortIsNamed(effort: String?) {
        #expect(Self.change("claude-acp", "sonnet", effort) == "From the next message on: Sonnet 5.5, effort Default. Chosen on the computer.")
    }

    /// monad's own loop has none, and the same id can be another model at another harness.
    @Test func theLoopHasNoEffort() {
        #expect(Self.change("native:openai-compatible/qwen", "qwen") == "From the next message on: Qwen 3. Chosen on the computer.")
        #expect(Self.change("claude-acp", "qwen") == "From the next message on: qwen, effort Default. Chosen on the computer.")
    }

    @Test func whereNobodyChoseAModelItIsTheAgentsOwn() {
        #expect(Self.change("claude-acp", nil, "high") == "From the next message on: the agent's own model, effort High. Chosen on the computer.")
    }

    /// The name of a model comes from a computer, and can have anything in it.
    @Test func aNameCannotAddWordsOfTheApp() {
        #expect(!Self.change("claude-acp", "a\u{202E}b").contains("\u{202E}"))
    }

    /// It stands there for good, so it does not say that the message waits. What this version does not know is not called a model.
    @Test func aRefusalSaysWhatWasNotAccepted() {
        #expect(
            Self.refusals == [
                "The agent did not get a message: the model was not accepted.", "The agent did not get a message: the effort was not accepted.",
                "The agent did not get a message: something chosen for it was not accepted.",
            ])
    }

    /// After a stop or a restart of the computer the choice alone sends nothing, and the phone cannot tell. So nothing is promised.
    @Test func aChoiceLetsItGoOutAndNothingIsPromised() {
        func words(_ option: String, _ count: Int) -> String { ModelWords.notice(Self.waits(option), count) }
        #expect(words("model", 1) == "1 message waits here. The model was not accepted. Choose another one, then it can go out.")
        #expect(words("effort", 1) == "1 message waits here. The effort was not accepted. Choose another one or a model, then it can go out.")
        #expect(words("model", 3) == "3 messages wait here. The model was not accepted. Choose another one, then they can go out.")
        #expect(words("speed", 3) == "3 messages wait here. Something chosen for them was not accepted. Choose another model or effort, then they can go out.")
    }

    /// One that was sent before the switch to fix mode is not signed, and never starts there.
    @Test func whereMessagesAreSignedItIsNotSaidThatThisOneWas() {
        func words(_ count: Int) -> String { ModelWords.notice(Self.waits("model", message: true), count) }
        #expect(
            words(1) == "1 message waits here. The model was not accepted. Choose another one, then send a message. If this one was signed, that can start it first.")
        #expect(
            words(3) == "3 messages wait here. The model was not accepted. Choose another one, then send a message. If they were signed, that can start them first.")
    }

    @Test func whatIsSaidAtAStart() {
        #expect(
            [ModelWords.harness, ModelWords.model, ModelWords.effort, ModelWords.defaultEffort, ModelWords.asking("Studio")]
                == ["Harness", "Model", "Effort", "Default", "Asking Studio"])
        #expect(
            Self.atAStart == [
                "The program that runs the session.", "Studio cannot say whether this works. You can start all the same.", "Its own model. The others are listed after a chat without a project ran here.",
                "Its own model.", "Not available on Studio.", "Nothing on Studio can start a session now.",
                "Opus 5.5 is not offered on Studio now. Choose another one.", "Opus 5.5 cannot start on Studio now. Choose another one.",
                "Opus 5.5 does not have this effort now. Choose another one or Default.",
                "The settings on Studio changed. Read this once more.", "That did not count: it came too late. Start once more.", "No model with these words.",
                "The app went back to \u{201C}Ask me\u{201D}.",
            ])
    }

    @Test func whatIsSaidWhereTheModelOfASessionIsChosen() {
        #expect(
            Self.inASession == [
                "Claude Code uses its own model.", "Not offered here now. Choose another one if a message is not accepted.",
                "Not offered here now. Its server may be off. For another model start a new session.",
                "Its efforts are known once it answered here.", "Studio did not say what can be chosen.", "This counts from the next message on.",
                "Effort is Default again.", "That holds already, so nothing changed. Choose another one.",
                "Not sure whether that counted. The mark shows what Studio said last.", "The model or effort is being changed.",
                "Your change of the model or effort did not count. Studio said no.", "Not sure whether your change of the model or effort counted.",
                "Not sure whether your change of the model or effort counted. By the last news the chat is on qwen (pc).",
            ])
    }

    @Test func whatTakingItBackDoesIsSaid() {
        #expect(ModelWords.queued(.model, canStartOthers: false) == "Queued. The model was not accepted.")
        #expect(ModelWords.queued(.effort, canStartOthers: true) == "Queued. The effort was not accepted. Taking it back can start the others.")
    }
}
