import Foundation
import Testing

@testable import PhoneModels

/// A model of the short list with the keys that stand at the beginning of its file, read there by a range request of the first
/// 128 KiB on 2027-01-01. Only the values that count are here, in the order and in the kinds that the files write them in.
struct RealModel: CustomTestStringConvertible {
    let name: String
    /// Bytes of the whole file.
    let file: UInt64
    let keys: [(String, HeadWriter.Value)]
    let words: Int
    /// Bytes of a chat with room for 32,768, 16,384, 8,192 and 4,096 tokens.
    let memory: [UInt64]

    var testDescription: String { name }

    /// The file as the range request brings it: the word list is longer than that, so everything behind it is missing.
    var beginning: Data { HeadWriter(keys + [("tokenizer.ggml.tokens", .cutWords(words))]).top }

    /// The head of the beginning.
    var head: ModelHead? {
        if case .more(let head) = ModelHead.read(beginning, fileSize: file) { head } else { nil }
    }

    static let rooms = [32_768, 16_384, 8_192, 4_096]

    static let all = [qwen4B, qwen9B, miniCPM, lfm3, gemmaE2B, gemmaE4B, granite]

    // By hand. 32 layers, and every fourth has attention: 8. 4 heads with 256 + 256 numbers of 2 bytes are 4,096 bytes in each, so
    // 8 x 4,096 = 32,768 bytes for a token. The other 24 layers carry a state: 3 x (4,096 + 2 x 16 x 128) = 24,576 numbers of the
    // convolution and 128 x 4,096 = 524,288 of the state are 548,864 numbers of 4 bytes, in 24 layers 52,690,944 bytes, and twice
    // that is 105,381,888. With 32,768 tokens: 1,073,741,824 + 105,381,888 = 1,179,123,712.
    static let qwen4B = qwen("Qwen3.5 4B", embedding: 2_560, file: 2_740_937_888)
    /// The wider embedding of the 9B is not in the memory of a chat, so the numbers are those of the 4B.
    static let qwen9B = qwen("Qwen3.5 9B", embedding: 4_096, file: 5_680_522_464)

    private static func qwen(_ name: String, embedding: UInt32, file: UInt64) -> RealModel {
        RealModel(
            name: name, file: file,
            keys: [
                ("general.architecture", .text("qwen35")), ("general.type", .text("model")), ("general.name", .text(name)),
                ("qwen35.block_count", .u32(32)), ("qwen35.context_length", .u32(262_144)), ("qwen35.embedding_length", .u32(embedding)),
                ("qwen35.attention.head_count", .u32(16)), ("qwen35.attention.head_count_kv", .u32(4)),
                ("qwen35.attention.key_length", .u32(256)), ("qwen35.attention.value_length", .u32(256)),
                ("qwen35.ssm.conv_kernel", .u32(4)), ("qwen35.ssm.state_size", .u32(128)), ("qwen35.ssm.group_count", .u32(16)),
                ("qwen35.ssm.time_step_rank", .u32(32)), ("qwen35.ssm.inner_size", .u32(4_096)),
                ("qwen35.full_attention_interval", .u32(4)),
            ],
            words: 248_320, memory: [1_179_123_712, 642_252_800, 373_817_344, 239_599_616])
    }

    // By hand. 42 layers with 2 heads of 128 + 128 numbers of 2 bytes: 42 x 1,024 = 43,008 bytes for a token.
    // With 8,192 tokens: 352,321,536.
    static let miniCPM = RealModel(
        name: "MiniCPM5 2B", file: 1_561_318_368,
        keys: [
            ("general.architecture", .text("llama")), ("general.type", .text("model")), ("llama.block_count", .u32(42)),
            ("llama.context_length", .u32(131_072)), ("llama.embedding_length", .u32(2_048)), ("llama.attention.head_count", .u32(16)),
            ("llama.attention.head_count_kv", .u32(2)), ("llama.attention.key_length", .u32(128)),
            ("llama.attention.value_length", .u32(128)),
        ],
        words: 130_560, memory: [1_409_286_144, 704_643_072, 352_321_536, 176_160_768])

    // By hand. 11 of 24 layers have 4 heads of 128 + 128 numbers, 2,048 bytes for a token in each. 5 of them have a window of 256
    // tokens: with one step of 512 that is 768, already a multiple of 256, so 5 x 2,048 x 768 = 7,864,320 bytes in every room. The
    // other 6 take 12,288 bytes for a token. 13 layers without heads carry 2,048 x (7 - 1) numbers of 4 bytes, 638,976 bytes, and
    // twice that is 1,277,952. The 256 tokens of the window are saved with the states, 5 x 2,048 x 256 = 2,621,440 bytes.
    // With 32,768 tokens: 402,653,184 + 7,864,320 + 1,277,952 + 2,621,440 = 414,416,896.
    static let lfm3 = RealModel(
        name: "LFM3 1.7B", file: 1_099_627_808,
        keys: [
            ("general.architecture", .text("lfm3")), ("general.type", .text("model")), ("lfm3.block_count", .u32(24)),
            ("lfm3.context_length", .u32(262_144)), ("lfm3.embedding_length", .u32(2_048)), ("lfm3.attention.head_count", .u32(16)),
            ("lfm3.attention.head_count_kv", .i32s((0..<24).map { $0 > 0 && $0.isMultiple(of: 2) ? 4 : 0 })),
            ("lfm3.attention.key_length", .u32(128)), ("lfm3.attention.value_length", .u32(128)),
            ("lfm3.attention.sliding_window_pattern", .flags((0..<24).map { [4, 8, 12, 16, 20].contains($0) })),
            ("lfm3.attention.sliding_window", .u32(256)), ("lfm3.shortconv.l_cache", .u32(7)),
        ],
        words: 128_000, memory: [414_416_896, 213_090_304, 112_427_008, 62_095_360])

    // By hand. The last 20 of 35 layers read the memory of others, so 15 count. Every fifth of them sees everything: 3 layers with
    // 1 head of 512 + 512 numbers are 6,144 bytes for a token. 12 have a window of 512 tokens, with one step 1,024, and shorter
    // heads of 256 + 256: 12 x 1,024 x 1,024 = 12,582,912 bytes. With 32,768 tokens: 201,326,592 + 12,582,912 = 213,909,504.
    static let gemmaE2B = gemma("Gemma 4 E2B", layers: 35, every: 5, shared: 20, embedding: 1_536, heads: 1, file: 3_349_516_256,
        memory: [213_909_504, 113_246_208, 62_914_560, 37_748_736])

    // By hand. 24 of 42 layers keep their own, and every sixth sees everything: 4 layers with 2 heads are 16,384 bytes for a token,
    // and 20 with the window 20 x 2,048 x 1,024 = 41,943,040 bytes. With 8,192 tokens: 134,217,728 + 41,943,040 = 176,160,768.
    static let gemmaE4B = gemma("Gemma 4 E4B", layers: 42, every: 6, shared: 18, embedding: 2_560, heads: 2, file: 5_154_941_280,
        memory: [578_813_952, 310_378_496, 176_160_768, 109_051_904])

    private static func gemma(
        _ name: String, layers: Int, every: Int, shared: UInt32, embedding: UInt32, heads: UInt32, file: UInt64, memory: [UInt64]
    ) -> RealModel {
        RealModel(
            name: name, file: file,
            keys: [
                ("general.architecture", .text("gemma4")), ("general.type", .text("model")), ("gemma4.block_count", .u32(UInt32(layers))),
                ("gemma4.context_length", .u32(131_072)), ("gemma4.embedding_length", .u32(embedding)),
                ("gemma4.attention.head_count", .u32(8)), ("gemma4.attention.head_count_kv", .u32(heads)),
                ("gemma4.attention.key_length", .u32(512)), ("gemma4.attention.value_length", .u32(512)),
                ("gemma4.attention.sliding_window", .u32(512)),
                ("gemma4.attention.shared_kv_layers", .u32(shared)),
                ("gemma4.attention.sliding_window_pattern", .flags((1...layers).map { !$0.isMultiple(of: every) })),
                ("gemma4.attention.key_length_swa", .u32(256)), ("gemma4.attention.value_length_swa", .u32(256)),
            ],
            words: 262_144, memory: memory)
    }

    // By hand. It says no length for its heads: 2,560 / 40 = 64. 40 layers with 8 heads of 64 + 64 numbers of 2 bytes are
    // 40 x 2,048 = 81,920 bytes for a token. With 8,192 tokens: 671,088,640.
    static let granite = RealModel(
        name: "Granite 4.2 3B", file: 2_244_011_552,
        keys: [
            ("general.architecture", .text("granite")), ("general.type", .text("model")), ("granite.block_count", .u32(40)),
            ("granite.context_length", .u32(131_072)), ("granite.embedding_length", .u32(2_560)),
            ("granite.attention.head_count", .u32(40)), ("granite.attention.head_count_kv", .u32(8)),
        ],
        words: 100_352, memory: [2_684_354_560, 1_342_177_280, 671_088_640, 335_544_320])
}
