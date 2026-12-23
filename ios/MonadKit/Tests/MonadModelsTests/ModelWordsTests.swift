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
    private static let all = changes

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for text in Self.all {
            #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
            let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
            #expect(words.isDisjoint(with: ["backend", "option", "options", "refused", "queue", "held", "prompt", "vendor", "unsigned"]), "\(text)")
        }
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
}
