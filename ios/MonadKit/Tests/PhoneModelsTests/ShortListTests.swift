import Foundation
import Testing

@testable import PhoneModels

@Suite struct ShortListTests {
    @Test func theListHasTheSevenModelsWhoseHeadsAreHere() throws {
        #expect(Set(ListedModel.all.map(\.name)) == Set(RealModel.all.map(\.name)) && ListedModel.all.count == 7)
        for model in ListedModel.all {
            #expect(model.file.size == RealModel.all.first { $0.name == model.name }?.file)
        }
    }

    // A short revision could become another one some day, and a download without the sum cannot be checked.
    @Test(arguments: ListedModel.all)
    func everyFileIsNamedToTheLastByte(model: ListedModel) throws {
        #expect(model.revision.wholeMatch(of: /[0-9a-f]{40}/) != nil)
        #expect(try #require(model.file.sha256).wholeMatch(of: /[0-9a-f]{64}/) != nil)
        #expect(model.repository.split(separator: "/").count == 2)
        // It is a file that the choice would offer too.
        #expect(FileChoice(of: [model.file]).offered == model.file)
    }

    @Test func noFileIsThereTwice() {
        #expect(Set(ListedModel.all.map(\.file.sha256)).count == 7 && Set(ListedModel.all.map(\.repository)).count == 7)
    }

    @Test(arguments: [
        ("Qwen3.5 4B", RealRepositories.qwen4B), ("LFM3 1.7B", RealRepositories.lfm3), ("Granite 4.2 3B", RealRepositories.granite),
        ("Gemma 4 E4B", RealRepositories.gemmaE4B),
    ])
    func theChoiceFindsTheSameFileInTheWholeList(name: String, files: [RepositoryFile]) throws {
        let model = try #require(ListedModel.all.first { $0.name == name })
        let offered = try #require(FileChoice(of: files).offered)
        #expect(offered.path == model.file.path && offered.size == model.file.size)
    }

    private func words(_ name: String) throws -> MakersChoice { try #require(ListedModel.all.first { $0.name == name }).words }

    @Test func theMakersNumbersGoBeforeTheStandardOnes() throws {
        #expect(try words("Qwen3.5 4B").choice == WordChoice(
            temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5, repeatPenalty: 1))
        #expect(try words("Qwen3.5 9B").choice == words("Qwen3.5 4B").choice)
        // With the standard 0.05 in place of this 0 the model can repeat itself, its page says.
        #expect(try words("MiniCPM5 2B").choice.minP == 0 && words("MiniCPM5 2B").choice.temperature == 1)
        #expect(try words("LFM3 1.7B").choice == WordChoice(
            temperature: 0.1, topP: 0.95, topK: 50, minP: 0.05, presencePenalty: 0, repeatPenalty: 1.1))
        #expect(try words("Gemma 4 E2B").choice.topK == 64 && words("Gemma 4 E4B").choice == words("Gemma 4 E2B").choice)
    }

    @Test func whatAPageDoesNotSayIsMissingAndNotMadeUp() throws {
        let granite = try words("Granite 4.2 3B")
        #expect(granite.topK == nil && granite.minP == nil && granite.presencePenalty == nil && granite.repeatPenalty == nil)
        #expect(granite.choice == WordChoice(temperature: 1, topP: 0.95, topK: 40, minP: 0.05, presencePenalty: 0, repeatPenalty: 1))
        #expect(MakersChoice(page: "").choice == .standard)
        for model in ListedModel.all { #expect(model.words.page.hasPrefix("https://huggingface.co/")) }
    }
}
