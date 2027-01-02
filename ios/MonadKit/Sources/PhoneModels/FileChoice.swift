/// A file of a repository on Hugging Face, as its list names it.
public struct RepositoryFile: Sendable, Equatable {
    /// From the top of the repository on, with its folders.
    public let path: String
    /// In bytes.
    public let size: UInt64
    /// The sum over the whole file, which large files have there. Without one nobody can tell whether the right file arrived.
    public let sha256: String?

    public init(path: String, size: UInt64, sha256: String?) { (self.path, self.size, self.sha256) = (path, size, sha256) }
}

/// Which file of a repository is the one to offer, and which others a person can take instead.
///
/// It goes by names, as people who publish models write them, and a name proves nothing: the head of the file decides afterwards.
/// Where that says no to the file that was offered, the next one of the others is the one to look at.
public struct FileChoice: Sendable, Equatable {
    public let offered: RepositoryFile?
    /// All others that can be chosen by hand, in the same order of preference.
    public let others: [RepositoryFile]

    public init(of files: [RepositoryFile]) {
        // Of two files of the same kind the one that lies further up and has the shorter name has no extras in it.
        let ranked = files.filter(\.isModel).map { (file: $0, order: (Self.rank($0.path), $0.folders, $0.path.count, $0.path)) }
            .sorted { $0.order < $1.order }.map(\.file)
        (offered, others) = (ranked.first, Array(ranked.dropFirst()))
    }

    /// The kinds of numbers that weights are kept in, the best for a phone first.
    ///
    /// Four bits is where a model is small and still answers nearly as well as before. The table in tools/quantize/quantize.cpp of
    /// llama.cpp v1.3.0 has for one model with 8 billion numbers how much worse it guesses the next word: 0.18 with Q4_K_M (4.58 GB),
    /// 0.27 with Q4_K_S, 0.47 with Q4_0. So Q4_K_M goes first, then its relatives by size, then the other kinds of about four bits.
    ///
    /// A step up costs 0.75 GB and brings 0.12 (Q5_K_M), and a step down saves 0.84 GB and costs 0.48 (Q3_K_M). So five bits come
    /// next, then three. After them six and eight bits, which answer hardly better and take a third to three quarters more. Two bits
    /// (3.52 worse) and less come last of the small kinds: they are only good where a model was trained for them. Then files that
    /// do not name their kind, and at the end the whole numbers, which nobody needs in order to chat.
    private static let kinds = [
        "Q4_K_M", "Q4_K", "Q4_K_S", "Q4_K_L", "Q4_K_XL", "IQ4_NL", "IQ4_XS", "Q4_0", "Q4_1", "MXFP4", "MXFP4_MOE", "NVFP4",
        "Q5_K_M", "Q5_K", "Q5_K_S", "Q5_K_L", "Q5_K_XL", "Q5_1", "Q5_0",
        "Q3_K_XL", "Q3_K_L", "Q3_K_M", "Q3_K", "IQ3_M", "IQ3_S", "Q3_K_S", "IQ3_XS", "IQ3_XXS",
        "Q6_K", "Q6_K_L", "Q6_K_XL", "Q8_0", "Q8_K_XL",
        "Q2_K_XL", "Q2_K_L", "Q2_K", "Q2_K_S", "IQ2_M", "IQ2_S", "IQ2_XS", "IQ2_XXS", "Q2_0", "TQ2_0",
        "IQ1_M", "PTQ1_0", "TQ1_0", "IQ1_S", "Q1_0",
    ]
    private static let wholeNumbers = ["BF16", "F16", "F32"]

    private static let ranks = Dictionary(
        uniqueKeysWithValues: kinds.enumerated().map { ($1, $0) } + wholeNumbers.enumerated().map { ($1, kinds.count + 1 + $0) })

    /// The place of the kind that a path names last, as `Q4_K_M` in `Q4_K_M/model-F16-Q4_K_M.gguf`.
    private static func rank(_ path: String) -> Int {
        let words = path.uppercased().split { !($0.isLetter || $0.isNumber || $0 == "_") }
        for word in words.reversed() {
            // An underscore also joins a kind to what stands around it, as in `gemma-4-E2B_q4_0-it`.
            let parts = word.split(separator: "_").map(String.init)
            for start in parts.indices.reversed() {
                for end in (start..<parts.count).reversed() {
                    if let rank = ranks[parts[start...end].joined(separator: "_")] { return rank }
                }
            }
        }
        return kinds.count
    }
}

extension RepositoryFile {
    /// A whole model that can be checked after its download.
    fileprivate var isModel: Bool {
        guard path.lowercased().hasSuffix(".gguf"), size > 0 else { return false }
        guard let sha256, sha256.utf8.count == 64, sha256.allSatisfy({ $0.isHexDigit && $0.isASCII }) else { return false }
        return !isHelper && !isPart && !isOfAKindThatIsGone
    }

    fileprivate var folders: Int { path.split(separator: "/").count }

    private var words: [Substring] { path.lowercased().split { !($0.isLetter || $0.isNumber) } }

    /// Parts for pictures and sound, models that draft words for another one, and lists of which numbers matter. They lie next to a
    /// model and have its name in theirs, and sometimes the first one in the list is such a file.
    private var isHelper: Bool {
        let helpers = ["mmproj", "mtp", "dflash", "dspark", "draft", "imatrix"]
        let words = words
        // Google calls the model that drafts words for Gemma 4 `gemma-4-E2B-it-assistant`. Many models for chats are called an assistant
        // too, and none that we met right behind the `it` of a model that was taught to answer.
        let isAssistant = words.indices.dropFirst().contains { words[$0] == "assistant" && words[$0 - 1] == "it" }
        return isAssistant || words.contains { word in helpers.contains { word.hasPrefix($0) } }
    }

    /// One of several parts, as in `-00001-of-00003`. The engine could join them, and the first one often has no weights at all.
    private var isPart: Bool {
        let words = words
        return words.indices.dropFirst().dropLast().contains {
            words[$0] == "of" && [words[$0 - 1], words[$0 + 1]].allSatisfy { $0.count == 5 && $0.allSatisfy(\.isNumber) }
        }
    }

    /// The engine gave them up (ggml/include/ggml.h).
    private var isOfAKindThatIsGone: Bool {
        let name = path.lowercased()
        return ["q4_0_4_4", "q4_0_4_8", "q4_0_8_8"].contains { name.contains($0) }
    }
}
