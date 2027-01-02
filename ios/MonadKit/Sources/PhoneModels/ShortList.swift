/// How the engine chooses the next word. The names are those of llama.cpp.
public struct WordChoice: Sendable, Equatable {
    public var temperature: Double
    public var topP: Double
    public var topK: Int
    public var minP: Double
    public var presencePenalty: Double
    public var repeatPenalty: Double

    /// For every model whose maker says nothing: what llama.cpp v1.3.0 itself does, in `common_params_sampling` of common/common.h.
    public static let standard = WordChoice(temperature: 0.8, topP: 0.95, topK: 40, minP: 0.05, presencePenalty: 0, repeatPenalty: 1)
}

/// What the page of a model's maker says about choosing words. Nothing is what the page says nothing about.
public struct MakersChoice: Sendable, Equatable {
    /// The page that was read, on 2027-01-01.
    public let page: String
    public var temperature: Double?
    public var topP: Double?
    public var topK: Int?
    public var minP: Double?
    public var presencePenalty: Double?
    public var repeatPenalty: Double?

    /// What the engine gets: the maker's numbers, and the standard ones where there are none.
    public var choice: WordChoice {
        let standard = WordChoice.standard
        return WordChoice(
            temperature: temperature ?? standard.temperature, topP: topP ?? standard.topP, topK: topK ?? standard.topK,
            minP: minP ?? standard.minP, presencePenalty: presencePenalty ?? standard.presencePenalty,
            repeatPenalty: repeatPenalty ?? standard.repeatPenalty)
    }
}

/// A model that monad offers by itself.
public struct ListedModel: Sendable, Equatable {
    public let name: String
    /// On huggingface.co, where the file is fetched at this revision and no other.
    public let repository: String
    public let revision: String
    public let file: RepositoryFile
    /// As the maker names it.
    public let licence: String
    public let maker: String
    /// Who made the file from the maker's weights.
    public let copyBy: String
    public let words: MakersChoice
}

extension ListedModel {
    /// Small models that chat well on a phone, the one to offer first at the top, and the largest last. Revisions, sizes and sums are
    /// those that huggingface.co gave on 2027-01-01. Whether one fits is for the phone to say, and not for this list.
    public static let all = [
        ListedModel(
            name: "Qwen3.5 4B", repository: "unsloth/Qwen3.5-4B-GGUF", revision: "e87f176479d0855a907a41277aca2f8ee7a09523",
            file: .init(
                path: "Qwen3.5-4B-Q4_K_M.gguf", size: 2_740_937_888,
                sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"),
            licence: "Apache-2.0", maker: "Alibaba", copyBy: "Unsloth", words: qwen(page: "https://huggingface.co/Qwen/Qwen3.5-4B")),
        ListedModel(
            name: "MiniCPM5 2B", repository: "openbmb/MiniCPM5-2B-GGUF", revision: "8ad02b786ab81e33d465e1c80562640c55ab2877",
            file: .init(
                path: "MiniCPM5-2B-Q4_K_M.gguf", size: 1_561_318_368,
                sha256: "ec2d5801640099e97d8d7e8003ad4d81f336e757811f03a26173dddf386602fd"),
            licence: "Apache-2.0", maker: "OpenBMB", copyBy: "OpenBMB",
            // The page warns of the 0.05 that llama.cpp takes by itself: with it this model can repeat itself.
            words: MakersChoice(page: "https://huggingface.co/openbmb/MiniCPM5-2B-GGUF", temperature: 1, topP: 0.95, minP: 0)),
        ListedModel(
            name: "LFM3 1.7B", repository: "LiquidAI/LFM3-1.7B-GGUF", revision: "cd0c74c575b5c416f3011b5b4c298077f26ca8c2",
            file: .init(
                path: "LFM3-1.7B-Q4_K_M.gguf", size: 1_099_627_808,
                sha256: "3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4"),
            licence: "LFM Open License v1.0", maker: "Liquid AI", copyBy: "Liquid AI",
            words: MakersChoice(page: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF", temperature: 0.1, topK: 50, repeatPenalty: 1.1)),
        ListedModel(
            name: "Gemma 4 E2B", repository: "google/gemma-4-E2B-it-qat-q4_0-gguf", revision: "675cff42a74c774d6cb76f76d8eacb49b48c9b93",
            file: .init(
                path: "gemma-4-E2B_q4_0-it.gguf", size: 3_349_516_256,
                sha256: "fa401b55b07ee70a54c6dae3903c783a6e65064312529ea57175cb5f8dec6634"),
            licence: "Apache-2.0", maker: "Google", copyBy: "Google",
            words: gemma(page: "https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf")),
        ListedModel(
            name: "Granite 4.2 3B", repository: "ibm-granite/granite-4.2-3b-GGUF", revision: "c40945d71cd90f249a56985e8155551a9188dc30",
            file: .init(
                path: "granite-4.2-3b-Q4_K_M.gguf", size: 2_244_011_552,
                sha256: "e0406663965846ae22a403456eb826ccce5f450840491f71952f18a7cb78e7d5"),
            licence: "Apache-2.0", maker: "IBM", copyBy: "IBM",
            words: MakersChoice(page: "https://huggingface.co/ibm-granite/granite-4.2-3b", temperature: 1, topP: 0.95)),
        ListedModel(
            name: "Gemma 4 E4B", repository: "google/gemma-4-E4B-it-qat-q4_0-gguf", revision: "4b4a2c1d584be7264f87aac328a1bc739ce81b6c",
            file: .init(
                path: "gemma-4-E4B_q4_0-it.gguf", size: 5_154_941_280,
                sha256: "676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee"),
            licence: "Apache-2.0", maker: "Google", copyBy: "Google",
            words: gemma(page: "https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf")),
        ListedModel(
            name: "Qwen3.5 9B", repository: "unsloth/Qwen3.5-9B-GGUF", revision: "3885219b6810b007914f3a7950a8d1b469d598a5",
            file: .init(
                path: "Qwen3.5-9B-Q4_K_M.gguf", size: 5_680_522_464,
                sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"),
            licence: "Apache-2.0", maker: "Alibaba", copyBy: "Unsloth", words: qwen(page: "https://huggingface.co/Qwen/Qwen3.5-9B")),
    ]

    /// The numbers for general tasks without thinking first, which spares a phone all the words of the thinking. With it the page
    /// has 1.0 and 0.95 in the first two places.
    private static func qwen(page: String) -> MakersChoice {
        MakersChoice(page: page, temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5, repeatPenalty: 1)
    }

    private static func gemma(page: String) -> MakersChoice { MakersChoice(page: page, temperature: 1, topP: 0.95, topK: 64) }
}
