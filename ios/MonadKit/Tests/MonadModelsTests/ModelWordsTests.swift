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
    private static let captions = ["model", "effort", "speed"].flatMap { option in
        [false, true].map { ModelWords.queued(.init(rawValue: option), canStartOthers: $0) }
    }
    private static let atAStart = [
        ModelWords.unchecked("Studio"), ModelWords.ownModel, ModelWords.ownModelOfSeveral, ModelWords.notAvailable("Studio"), ModelWords.noneWorks("Studio"),
        ModelWords.gone("Opus 5.5", "Studio"), ModelWords.off("Opus 5.5", "Studio"), ModelWords.effortGone("Opus 5.5"),
    ]
    private static let inASession = [
        ModelWords.runsItsOwn("Claude Code"), ModelWords.notOffered, ModelWords.effortsNotKnown, ModelWords.noOptions("Studio"), ModelWords.fromTheNextOn,
        ModelWords.effortLost, ModelWords.nothingChanged, ModelWords.unsure("Studio"),
    ]
    private static let all = changes + refusals + notices + captions + [ModelWords.didNotArrive] + atAStart + inASession

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for text in Self.all {
            #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
            let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
            #expect(words.isDisjoint(with: ["backend", "option", "options", "refused", "queue", "held", "prompt", "vendor", "unsigned"]), "\(text)")
        }
    }

    /// Two that need different things never sound the same.
    @Test func everyStateHasWordsOfItsOwn() {
        #expect(Set(Self.all).count == Self.all.count)
        for text in Self.all { #expect(text.first.map { $0.isUppercase || $0.isNumber } == true && text.hasSuffix("."), "\(text)") }
    }

    @Test func whatHoldsFromTheNextMessageOnAndWhoChoseIt() {
        #expect(Self.change("claude-acp", "sonnet", "low", by: "Duo", deviceId: "duo") == "From the next message on: Sonnet 5.5, effort Low. Chosen by you.")
        #expect(Self.change("claude-acp", "sonnet", "low", by: "Air", deviceId: "air") == "From the next message on: Sonnet 5.5, effort Low. Chosen by Air.")
        #expect(Self.change("claude-acp", "sonnet", "low") == "From the next message on: Sonnet 5.5, effort Low. Chosen on the computer.")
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
                "Studio cannot say whether this works. You can start all the same.", "Its own model. The others are listed after a chat without a project ran here.",
                "Its own model.", "Not available on Studio.", "Nothing on Studio can start a session now.",
                "Opus 5.5 is not offered on Studio now. Choose another one.", "Opus 5.5 cannot start on Studio now. Choose another one.",
                "Opus 5.5 does not have this effort now. Choose another one or Default.",
            ])
    }

    @Test func whatIsSaidWhereTheModelOfASessionIsChosen() {
        #expect(
            Self.inASession == [
                "Claude Code uses its own model.", "Not offered here now. Choose another one if a message is not accepted.",
                "Its efforts are known once it answered here.", "Studio did not say what can be chosen.", "This counts from the next message on.",
                "Effort is Default again.", "That holds already, so nothing changed. Choose another one.",
                "Not sure whether that counted. The mark shows what Studio said last.",
            ])
    }

    @Test func whatTakingItBackDoesIsSaid() {
        #expect(ModelWords.queued(.model, canStartOthers: false) == "Queued. The model was not accepted.")
        #expect(ModelWords.queued(.effort, canStartOthers: true) == "Queued. The effort was not accepted. Taking it back can start the others.")
    }
}
