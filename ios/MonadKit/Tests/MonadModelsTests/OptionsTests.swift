import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What stands on the sheet where the model of a session is chosen, without the session.
@Suite struct SessionOfferTests {
    private static let claude = "claude-acp"
    private static let opus = ModelChoice(id: "opus", name: "Opus", description: "For hard work", efforts: ["default", "low", "high"])
    private static let sonnet = ModelChoice(id: "sonnet", name: "Sonnet", efforts: ["low", "medium"])
    private static let haiku = ModelChoice(id: "haiku", name: "Haiku", efforts: [])
    private static let new = ModelChoice(id: "new", name: "New")

    private func offer(_ models: [ModelChoice], _ model: String?, _ effort: String? = nil, on backend: String = claude) throws -> SessionOffer {
        let info = try machineInfo([Entry.claude("ready", [Entry.model("old", "Old one")]), Entry.loop("qwen")])
        return SessionOffer(SessionOptions(models: models, model: model, effort: effort), on: backend, info: info)
    }
    /// One line for each row, the marked one with a star, and one that cannot be chosen in brackets.
    private func rows(_ offer: SessionOffer) -> [String] {
        offer.groups.flatMap(\.items).map { one in
            let words = [one.name, one.note].compactMap(\.self).joined(separator: ": ")
            return (one.id == offer.markedModel ? "*" : "") + (one.isReady ? words : "(\(words))")
        }
    }

    @Test func theModelsInTheirOrderAndTheOneOfNow() throws {
        let offer = try offer([Self.opus, Self.sonnet], "sonnet", "medium")
        #expect(rows(offer) == ["Opus: For hard work", "*Sonnet"])
        #expect(offer.groups.count == 1 && offer.groups[0].title == nil && offer.groups[0].items.map(\.choice?.id) == ["opus", "sonnet"])
        #expect(offer.efforts == ["low", "medium"] && offer.markedEffort == "medium" && offer.effortsNote == nil && offer.showsEfforts)
    }

    /// One of the computer's own sessions often has none. Which one runs then nobody says, and the computer takes any effort that one of them has.
    @Test func noModelWasChosen() throws {
        let offer = try offer([Self.sonnet, Self.opus, Self.haiku, Self.new], nil)
        #expect(rows(offer) == ["*(Claude Code uses its own model.)", "Sonnet", "Opus: For hard work", "Haiku", "New"])
        #expect(offer.efforts == ["low", "medium", "high"] && offer.markedEffort == nil && offer.canChooseDefault && offer.effortsNote == nil)
    }

    /// The computer takes no effort for it either.
    @Test func theOneOfNowIsNotOffered() throws {
        let offer = try offer([Self.sonnet], "old", "high")
        #expect(rows(offer) == ["*(Old one: Not offered here now. Choose another one if a message is not accepted.)", "Sonnet"])
        #expect(offer.efforts.isEmpty && !offer.canChooseDefault && offer.effortsNote == nil && !offer.showsEfforts)
        // One that no list names has only its id.
        #expect(try rows(self.offer([], "gone")) == ["*(gone: Not offered here now. Choose another one if a message is not accepted.)"])
    }

    /// Nobody knows them before it ran. Which one it runs with is said with the model.
    @Test(arguments: [nil, "high"]) func theEffortsAreNotKnownYet(effort: String?) throws {
        let offer = try offer([Self.opus, Self.new], "new", effort)
        #expect(offer.effortsNote == "Its efforts are known once it answered here." && offer.showsEfforts)
        #expect(offer.efforts.isEmpty && offer.markedEffort == effort && !offer.canChooseDefault)
    }

    /// There none ever come, so nothing is said to come. Its id names the model, and the rows stay the same ones when that changes.
    @Test func theLoopHasNone() throws {
        let models = ["qwen", "gemma"].map { ModelChoice(id: $0, name: $0.capitalized) }
        let (qwen, gemma) = try (offer(models, "qwen", on: "native:openai-compatible/qwen"), offer(models, "gemma", on: "native:openai-compatible/gemma"))
        #expect(rows(qwen) == ["*Qwen", "Gemma"] && rows(gemma) == ["Qwen", "*Gemma"])
        #expect(qwen.groups == gemma.groups)
        #expect(!qwen.showsEfforts && qwen.effortsNote == nil)
    }

    /// The list of Claude Code begins with a value for the vendor's own, and an effort that nobody chose is that too.
    @Test(arguments: [nil, "default"]) func theVendorsOwnEffort(effort: String?) throws {
        let offer = try offer([Self.opus], "opus", effort)
        #expect(offer.efforts == ["low", "high"] && offer.markedEffort == nil && offer.canChooseDefault)
        // Without that value nobody can ask for it.
        #expect(try !self.offer([Self.sonnet], "sonnet", "low").canChooseDefault)
    }

    /// With one that the model lost, none is marked. "Default" alone is something to choose only then.
    @Test func whatTheModelHasNot() throws {
        let only = ModelChoice(id: "opus", name: "Opus", efforts: ["default"])
        #expect(try !offer([only], "opus").showsEfforts && !offer([only], "opus", "default").showsEfforts)
        let lost = try offer([only], "opus", "high")
        #expect(lost.showsEfforts && lost.efforts.isEmpty && lost.markedEffort == "high" && lost.canChooseDefault)
        #expect(try !offer([Self.haiku], "haiku").showsEfforts && !offer([Self.haiku], "haiku", "high").showsEfforts)
    }
}
