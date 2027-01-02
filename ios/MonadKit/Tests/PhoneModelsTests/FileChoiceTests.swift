import Foundation
import Testing

@testable import PhoneModels

@Suite struct FileChoiceTests {
    private func names(_ files: [RepositoryFile]) -> [String] { files.map(\.path) }

    @Test func fourBitsInTheMiddleSizeGoBeforeAllOthers() {
        #expect(FileChoice(of: RealRepositories.qwen4B).offered?.path == "Qwen3.5-4B-Q4_K_M.gguf")
        #expect(FileChoice(of: RealRepositories.lfm3).offered?.path == "LFM3-1.7B-Q4_K_M.gguf")
        #expect(FileChoice(of: RealRepositories.granite).offered?.path == "granite-4.2-3b-Q4_K_M.gguf")
        #expect(FileChoice(of: RealRepositories.bartowski).offered?.path == "Qwen_Qwen3.5-4B-Q4_K_M.gguf")
    }

    @Test func theKindMayStandInTheMiddleOfTheNameAndInSmallLetters() {
        let choice = FileChoice(of: RealRepositories.gemmaE4B)
        #expect(choice.offered?.path == "gemma-4-E4B_q4_0-it.gguf" && choice.others.isEmpty)
    }

    // The first file of this repository has 49 tensors and drafts words for the model. It lies there twice.
    @Test func aHelperIsNotOfferedEvenWhereItIsTheFirst() {
        let choice = FileChoice(of: RealRepositories.artemis)
        #expect(choice.offered?.path == "gemma-4-E4B-it-Artemis-Q4_0.gguf")
        #expect(names(choice.others) == ["gemma-4-E4B-it-Artemis-Q3_K_M.gguf", "gemma-4-E4B-it-Artemis-IQ3_M.gguf"])
    }

    // Trained for three values in place of numbers, so no kind has four bits. One name has a kind that the engine does not know, and
    // one file is the model with the layers that draft words.
    @Test func aRepositoryWithoutFourBitsOffersItsNextKind() {
        let choice = FileChoice(of: RealRepositories.bonsai)
        #expect(choice.offered?.path == "Ternary-Bonsai-2-9B-Q2_0.gguf")
        #expect(names(choice.others) == ["Ternary-Bonsai-2-9B-PTQ1_0.gguf", "Ternary-Bonsai-2-9B-PQ2_0.gguf"])
    }

    // Everything of four bits and more comes in parts there.
    @Test func aModelInPartsIsNotOffered() {
        let choice = FileChoice(of: RealRepositories.qwen122B)
        #expect(choice.offered?.path == "Qwen3.5-122B-A10B-UD-IQ3_S.gguf")
        #expect(choice.others.count == 5 && names(choice.others).allSatisfy { $0.hasPrefix("Qwen3.5-122B-A10B-UD-") })
    }

    @Test func whatElseCanBeChosenByHandComesInOneOrder() {
        #expect(names(FileChoice(of: RealRepositories.qwen4B).others) == [
            "Q4_K_S", "UD-Q4_K_XL", "IQ4_NL", "IQ4_XS", "Q4_0", "Q4_1", "Q5_K_M", "Q5_K_S", "UD-Q5_K_XL", "UD-Q3_K_XL", "Q3_K_M", "Q3_K_S",
            "UD-IQ3_XXS", "Q6_K", "UD-Q6_K_XL", "Q8_0", "UD-Q8_K_XL", "UD-Q2_K_XL", "UD-IQ2_M", "UD-IQ2_XXS", "BF16",
        ].map { "Qwen3.5-4B-\($0).gguf" })
        #expect(FileChoice(of: RealRepositories.bartowski).others.count == 23)
    }

    @Test func theOrderOfTheListDoesNotMatter() {
        for files in [RealRepositories.qwen4B, RealRepositories.bartowski, RealRepositories.qwen122B, RealRepositories.artemis] {
            #expect(FileChoice(of: files.reversed()) == FileChoice(of: files))
        }
    }

    @Test func aFileWithoutARightSumCannotBeChosen() {
        let name = "a-Q4_K_M.gguf"
        let wrong = [nil, "", "0a"] + [("x", 64), ("0", 63), ("0", 65), ("٣", 32)].map { String(repeating: $0, count: $1) }
        for sum in wrong { #expect(FileChoice(of: [RepositoryFile(path: name, size: 1, sha256: sum)]).offered == nil) }
        #expect(FileChoice(of: [RepositoryFile(path: name, size: 0, sha256: String(repeating: "0", count: 64))]).offered == nil)
        #expect(FileChoice(of: [RepositoryFile(path: name, size: 1, sha256: String(repeating: "A", count: 64))]).offered != nil)
    }

    private func offered(_ paths: String...) -> String? {
        FileChoice(of: RealRepositories.files(paths.map { ($0, 1) })).offered?.path
    }

    @Test func namesAreReadAsPeopleWriteThem() {
        #expect(offered() == nil && offered("README.md", "model.safetensors", "Q4_K_M") == nil)
        #expect(offered("model.Q5_K_M.gguf", "model.Q4_K_M.gguf") == "model.Q4_K_M.gguf")
        #expect(offered("model-q8_0.GGUF") == "model-q8_0.GGUF")
        // The folder names the kind, and the last name counts.
        #expect(offered("Q8_0/model.gguf", "Q4_K_S/model.gguf") == "Q4_K_S/model.gguf")
        #expect(offered("Q4_K_M/model-F16.gguf", "other-Q8_0.gguf") == "other-Q8_0.gguf")
        // A name without a kind goes before one that says that it has whole numbers.
        #expect(offered("model-F16.gguf", "model.gguf") == "model.gguf")
        #expect(offered("model-F16.gguf") == "model-F16.gguf")
        // Of two of the same kind the one without extras.
        #expect(offered("extra/model-Q4_K_M.gguf", "model-long-Q4_K_M.gguf", "model-Q4_K_M.gguf") == "model-Q4_K_M.gguf")
        // Kinds that the engine gave up.
        #expect(offered("model-Q4_0_4_4.gguf", "model-Q4_0_8_8.gguf") == nil)
    }

    @Test func helpersAndPartsAreKnownByTheirNames() {
        for name in [
            "mmproj-model-Q4_K_M.gguf", "model-mmproj-F16.gguf", "MTP/model-Q4_K_M.gguf", "model-DFlash2-Q8_0.gguf",
            "model-dspark-Q4_K_M.gguf", "model-draft-Q4_K_M.gguf", "drafter-Q4_K_M.gguf", "model.imatrix.gguf", "imatrix_unsloth.gguf",
            "model-Q4_K_M-00001-of-00003.gguf", "model-Q4_K_M-00003-of-00003.gguf",
        ] { #expect(offered(name) == nil, "\(name)") }
        for name in ["best-of-two-Q4_K_M.gguf", "model-2-of-3-Q4_K_M.gguf", "lorablated-Q4_K_M.gguf", "redraft-Q4_K_M.gguf"] {
            #expect(offered(name) == name)
        }
    }

    // All of these are names on huggingface.co on 2027-01-01. Those above draft words for Gemma 4, and those below are models for chats
    // whose makers call them an assistant.
    @Test func theAssistantOfGemma4IsAHelperAndOtherAssistantsAreNot() {
        for name in [
            "gemma-4-E2B-it-assistant.Q4_K_M.gguf", "gemma-4-12B-it-assistant.i1-IQ4_NL.gguf", "gemma4-31B-it-assistant-Q4_K_M.gguf",
            "Gemma-4-26B-A4B-IT-Assistant-BE-IQ4_XS.gguf",
        ] { #expect(offered(name, "gemma-4-E2B-it-Q8_K_XL.gguf") == "gemma-4-E2B-it-Q8_K_XL.gguf", "\(name)") }
        for name in [
            "flipper-one-assistant-gemma-4-e2b.Q4_K_M.gguf", "gemma-4-E2B-home-assistant.i1-Q4_K_M.gguf", "Assistant_Pepe_8B-Q4_K_M.gguf",
            "gemma-4-e2b-yemeni-arabic-assistant.Q4_K_M.gguf", "zia-ai-assistant-e4b.Q4_K_M.gguf",
        ] { #expect(offered(name) == name, "\(name)") }
    }
}
