import Foundation
import Testing

@testable import PhoneModels

@Suite struct ChatMemoryTests {
    @Test(arguments: RealModel.all)
    func theBeginningOfARealFileIsEnoughToCountTheChat(model: RealModel) throws {
        let head = try #require(model.head)
        #expect(!head.isComplete)
        let memory = try ChatMemory(of: head)
        #expect(RealModel.rooms.map(memory.bytes(room:)) == model.memory)
        #expect(memory.isExact)
        #expect(memory.longest == (["Qwen3.5 4B", "Qwen3.5 9B", "LFM3 1.7B"].contains(model.name) ? 262_144 : 131_072))
    }

    // A made-up model for each way of keeping a chat: 8 layers, 4 heads of 16 + 16 numbers, so 256 bytes for a token in a layer.
    private func head(_ family: String, _ keys: [(String, HeadWriter.Value)] = []) -> ModelHead? {
        var writer = HeadWriter([
            ("general.architecture", .text(family)), ("block_count", .u32(8)), ("context_length", .u32(65_536)),
            ("embedding_length", .u32(64)), ("attention.head_count", .u32(4)),
        ])
        for (name, value) in keys { writer = writer.with(name, value) }
        writer.keys = writer.keys.map { $0.0 == "general.architecture" ? $0 : ("\(family).\($0.0)", $0.1) }
        writer.keys.append(("tokenizer.ggml.tokens", .words(["a"])))
        return writer.head
    }

    private func bytes(_ family: String, _ keys: [(String, HeadWriter.Value)] = [], room: Int = 8_192) throws -> UInt64 {
        try ChatMemory(of: try #require(head(family, keys))).bytes(room: room)
    }

    private func fault(_ family: String, _ keys: [(String, HeadWriter.Value)] = []) -> ModelFault? {
        guard let head = head(family, keys) else { return nil }
        do throws(ModelFault) { _ = try ChatMemory(of: head) } catch { return error }
        return nil
    }

    @Test func aRoomIsRoundedUpTo256() throws {
        #expect(try bytes("llama", room: 256) == 8 * 256 * 256)
        #expect(try bytes("llama", room: 1) == 8 * 256 * 256)
        #expect(try bytes("llama", room: 257) == 8 * 256 * 512)
        #expect(try bytes("llama", room: 0) == 0 && bytes("llama", room: -1) == 0)
    }

    @Test func aLayerCountsWithItsOwnHeads() throws {
        let heads: HeadWriter.Value = .u32s([4, 4, 2, 2, 1, 1, 0, 0])
        #expect(try bytes("deci", [("attention.head_count_kv", heads)]) == 14 * 64 * 8_192)
        // Without heads that keep memory all of them do.
        #expect(try bytes("llama") == 8 * 4 * 64 * 8_192)
        #expect(try bytes("llama", [("attention.key_length", .u32(32))]) == 8 * 4 * 96 * 8_192)
    }

    @Test func theLayersThatDraftWordsKeepNothing() throws {
        #expect(try bytes("glm4moe", [("nextn_predict_layers", .u32(1))]) == 7 * 256 * 8_192)
        #expect(fault("glm4moe", [("nextn_predict_layers", .u32(8))]) == .value(.draftLayers))
    }

    // 512 tokens and a step of 512 are 1,024 in a layer with a window.
    @Test func aWindowIsCountedWithOneStepAndRounded() throws {
        let window: (String, HeadWriter.Value) = ("attention.sliding_window", .u32(512))
        #expect(try bytes("gpt-oss", [window]) == 4 * 256 * 8_192 + 4 * 256 * 1_024)
        #expect(try bytes("gpt-oss", [("attention.sliding_window", .u32(513))]) == 4 * 256 * 8_192 + 4 * 256 * 1_280)
        // Never more than the room.
        #expect(try bytes("gpt-oss", [window], room: 768) == 8 * 256 * 768)
        #expect(try bytes("gpt-oss", [("attention.sliding_window", .u32(.max))]) == 8 * 256 * 8_192)
    }

    @Test func thePatternOfTheFileGoesBeforeThatOfTheFamily() throws {
        let window: (String, HeadWriter.Value) = ("attention.sliding_window", .u32(256))
        func whole(_ count: UInt64) -> UInt64 { count * 256 * 8_192 + (8 - count) * 256 * 768 }
        #expect(try bytes("cohere2", [window]) == whole(2))
        #expect(try bytes("cohere2moe", [window]) == whole(2))
        #expect(try bytes("gemma3", [window]) == whole(1))
        // Of 8 layers the last of 8 has no window, and with the first ones it is layers 0, 3 and 6.
        #expect(try bytes("plamo3", [window]) == whole(1))
        #expect(try bytes("cohere2moe", [window, ("attention.sliding_window_pattern", .u32(3))]) == whole(3))
        #expect(try bytes("cohere2", [window, ("attention.sliding_window_pattern", .u32(3))]) == whole(2))
        #expect(try bytes("cohere2", [window, ("attention.sliding_window_pattern", .u32(0))]) == whole(0))
        // With 1 no layer has the window. Two families take that, and with the others the engine would stop the whole app.
        #expect(try bytes("exaone4", [window, ("attention.sliding_window_pattern", .u32(1))]) == whole(8))
        #expect(fault("cohere2", [window, ("attention.sliding_window_pattern", .u32(1))]) == .value(.windowPattern))
        let list: HeadWriter.Value = .flags([true, false, false, false, false, false, false, true])
        #expect(try bytes("cohere2", [window, ("attention.sliding_window_pattern", list)]) == whole(6))
        #expect(try bytes("aion", [window, ("attention.sliding_window_pattern", list)]) == whole(6))
        #expect(fault("aion", [window]) == .missing(.windowPattern))
        #expect(fault("aion", [window, ("attention.sliding_window_pattern", .u32(3))]) == .value(.windowPattern))
    }

    @Test func aFamilyKnowsWhatAMissingWindowMeans() throws {
        let whole: UInt64 = 8 * 256 * 8_192
        #expect(fault("cohere2") == .missing(.window))
        for family in ["gemma3", "olmo2", "laguna", "smallthinker"] { #expect(try bytes(family) == whole) }
        for family in ["gemma3", "cohere2", "llama4", "smallthinker"] {
            #expect(try bytes(family, [("attention.sliding_window", .u32(0))]) == whole)
        }
        // phi3 writes a window that the engine switches off.
        #expect(try bytes("phi3", [("attention.sliding_window", .u32(2_048))]) == whole)
        // gemma2 has 4,096 tokens where the file says nothing, with a step 4,608. llama4 has 8,192 and smallthinker 4,096, always.
        #expect(try bytes("gemma2", room: 32_768) == 4 * 256 * 32_768 + 4 * 256 * 4_608)
        #expect(try bytes("llama4", room: 32_768) == 2 * 256 * 32_768 + 6 * 256 * 8_704)
        #expect(try bytes("smallthinker", [("attention.sliding_window", .u32(1))], room: 32_768) == 2 * 256 * 32_768 + 6 * 256 * 4_608)
    }

    @Test func layersThatReadTheMemoryOfOthersKeepNone() throws {
        let keys: [(String, HeadWriter.Value)] = [
            ("attention.sliding_window", .u32(256)), ("attention.key_length_swa", .u32(8)), ("attention.value_length_swa", .u32(8)),
            ("attention.sliding_window_pattern", .flags([true, false, true, false, true, false, true, false])),
        ]
        #expect(try bytes("gemma4", keys) == 4 * 256 * 8_192 + 4 * 128 * 768)
        #expect(try bytes("gemma4", keys + [("attention.shared_kv_layers", .u32(6))]) == 256 * 8_192 + 128 * 768)
        #expect(fault("gemma4", keys + [("attention.shared_kv_layers", .u32(7))]) == .value(.sharedLayers))
        #expect(fault("gemma4", keys + [("attention.shared_kv_layers", .u32(.max))]) == .value(.sharedLayers))
        #expect(fault("gemma4", [keys[0], keys[3]]) == .missing(.windowKeyLength))
        // The layers of gemma3n from the 20th on read the memory of two others. Of 20 every fifth sees everything.
        #expect(try bytes("gemma3n", [("block_count", .u32(30)), keys[0]]) == 4 * 256 * 8_192 + 16 * 256 * 768)
    }

    private let mamba: [(String, HeadWriter.Value)] = [
        ("ssm.conv_kernel", .u32(4)), ("ssm.inner_size", .u32(128)), ("ssm.state_size", .u32(16)),
    ]

    // A state has 3 x 128 + 16 x 128 = 2,432 numbers of 4 bytes, and it is there twice: 19,456 bytes. With 2 groups the convolution
    // has 3 x (128 + 2 x 2 x 16) = 576 in place of 384.
    @Test func aLayerWithAStateTakesTheSameInEveryRoom() throws {
        #expect(try bytes("mamba", mamba) == 8 * 19_456)
        #expect(try bytes("mamba", mamba, room: 32_768) == 8 * 19_456)
        #expect(try bytes("mamba2", mamba + [("ssm.group_count", .u32(2))]) == 8 * 2 * 4 * (576 + 2_048))
        #expect(try bytes("qwen35", mamba) == 2 * 256 * 8_192 + 6 * 19_456)
        #expect(try bytes("qwen35", mamba + [("full_attention_interval", .u32(8))]) == 256 * 8_192 + 7 * 19_456)
        #expect(fault("qwen35", mamba + [("full_attention_interval", .u32(0))]) == .value(.fullInterval))
        #expect(fault("qwen35") == .missing(.convolution))
        let list: HeadWriter.Value = .u32s([1, 1, 1, 1, 1, 1, 1, 0])
        #expect(try bytes("qwen35", mamba + [("attention.recurrent_layers", list)]) == 256 * 8_192 + 7 * 19_456)
        let heads: (String, HeadWriter.Value) = ("attention.head_count_kv", .u32s([0, 0, 0, 4, 0, 0, 0, 4]))
        #expect(try bytes("jamba", mamba + [heads]) == 2 * 256 * 8_192 + 6 * 19_456)
        #expect(try bytes("falcon-h1", mamba) == 8 * 256 * 8_192 + 8 * 19_456)
        // Of the six layers without heads two are feed forward parts, which remember nothing.
        let forward: (String, HeadWriter.Value) = ("feed_forward_length", .u32s([0, 256, 0, 0, 0, 256, 0, 0]))
        #expect(try bytes("nemotron_h", mamba + [heads, forward]) == 2 * 256 * 8_192 + 4 * 19_456)
    }

    // The last of the 8 layers drafts words. The engine gives it neither attention nor a state in these three families, whether the
    // file says by a number or by a list which layers have a state. With the real numbers of Qwen3.5 4B and a 33rd layer it made
    // 1,024 MiB of attention in 8 layers and 50.25 MiB of states, just as without that layer.
    @Test(arguments: ["qwen35", "qwen35moe", "qwen3next"])
    func aLayerThatDraftsWordsKeepsNothingNextToStates(family: String) throws {
        let draft: (String, HeadWriter.Value) = ("nextn_predict_layers", .u32(1))
        #expect(try bytes(family, mamba + [draft, ("full_attention_interval", .u32(7))]) == 256 * 8_192 + 6 * 19_456)
        for last: UInt32 in [0, 1] {
            let list: HeadWriter.Value = .u32s([1, 1, 1, 1, 1, 1, 0, last])
            #expect(try bytes(family, mamba + [draft, ("attention.recurrent_layers", list)]) == 256 * 8_192 + 6 * 19_456)
        }
    }

    // src/models/nemotron-h.cpp has a rule of its own, and there such a layer gets attention memory when it has heads.
    @Test func nemotronGivesALayerThatDraftsWordsItsAttention() throws {
        let heads: (String, HeadWriter.Value) = ("attention.head_count_kv", .u32s([0, 0, 0, 4, 0, 0, 0, 4]))
        #expect(try bytes("nemotron_h", mamba + [heads, ("nextn_predict_layers", .u32(1))]) == 2 * 256 * 8_192 + 6 * 19_456)
    }

    // src/llama-context.cpp switches flash attention off for this family, and then the values of every layer are stored as wide as
    // those of the widest one. By hand, for a token: 127 heads with keys of 64 x 2 bytes, and 64 layers with values of 64 x 64 x 2
    // bytes, 540,544 in all. The engine said 16,892 MiB with 32,768 tokens, which is the same.
    @Test func grokIsCountedFromAbove() throws {
        let keys: [(String, HeadWriter.Value)] = [
            ("block_count", .u32(64)), ("attention.head_count", .u32(64)), ("attention.key_length", .u32(64)),
            ("attention.value_length", .u32(64)), ("attention.head_count_kv", .i32s(Array(repeating: 1, count: 63) + [64])),
        ]
        #expect(try bytes("grok", keys, room: 32_768) >= 540_544 * 32_768)
        #expect(try !ChatMemory(of: #require(head("grok"))).isExact)
    }

    // 64 x (3 - 1) numbers of 4 bytes, twice: 1,024 bytes.
    @Test func aShortConvolutionAndRWKVHaveStatesOfTheirOwn() throws {
        let short: (String, HeadWriter.Value) = ("shortconv.l_cache", .u32(3))
        let heads: (String, HeadWriter.Value) = ("attention.head_count_kv", .u32s([0, 0, 4, 4, 0, 0, 4, 4]))
        #expect(try bytes("lfm2", [short, heads]) == 4 * 256 * 8_192 + 4 * 1_024)
        let states: UInt64 = 4 * 1_024
        // What lies in the window is saved together with the states: 768 tokens at work and 256 that were saved.
        #expect(try bytes("lfm2", [short, heads, ("attention.sliding_window", .u32(256))]) == 4 * 256 * (768 + 256) + states)
        #expect(
            try bytes("quark", [short, ("attention.sliding_window", .u32(256))])
                == 2 * 256 * 8_192 + 6 * 256 * (768 + 256) + 6 * 1_024)
        // Never more than the room, which is rounded up to 256.
        #expect(try bytes("lfm2", [short, heads, ("attention.sliding_window", .u32(8_192))], room: 200) == 4 * 256 * (256 + 256) + states)
        // 64 x (2 + 16) numbers of 4 bytes, twice.
        #expect(try bytes("rwkv7", [("wkv.head_size", .u32(16))]) == 8 * 9_216)
        #expect(fault("lfm2", [heads]) == .missing(.shortConvolution))
    }

    @Test func layersThatRunAgainCountAgain() throws {
        #expect(try bytes("nanbeige", [("num_loops", .u32(2))]) == 16 * 256 * 8_192)
        #expect(try bytes("nanbeige") == 8 * 256 * 8_192)
        for loops: UInt32 in [0, 65, .max] { #expect(fault("nanbeige", [("num_loops", .u32(loops))]) == .value(.loops)) }
        // One layer more, with one head.
        #expect(try bytes("graniteswitch") == 8 * 256 * 8_192 + 64 * 8_192)
    }

    // What the engine takes for these, by hand from its caches, is never more than what the count from above says.
    @Test func fromAboveIsNeverTooLittle() throws {
        // src/models/deepseek2.cpp: with both lengths of the squeezed heads there are keys alone, one head of 48 + 16.
        let squeezed: [(String, HeadWriter.Value)] = [
            ("attention.head_count_kv", .u32(1)), ("attention.key_length", .u32(64)), ("attention.value_length", .u32(48)),
            ("attention.key_length_mla", .u32(16)), ("attention.value_length_mla", .u32(16)), ("attention.kv_lora_rank", .u32(48)),
        ]
        #expect(try bytes("deepseek2", squeezed) >= 8 * 64 * 2 * 8_192)
        // src/llama-kv-cache-dsa.cpp: a row of the indexer next to it, and with pools two.
        #expect(try bytes("deepseek32", squeezed + [("attention.indexer.key_length", .u32(128))]) >= 8 * (64 + 2 * 128) * 2 * 8_192)
        // src/models/kimi_k3.cpp stores values of `kv_lora_rank`, and its delta layers 3 x 3 x 4 x 32 and 32 x 32 x 4 numbers.
        let delta = squeezed + [("attention.value_length", .u32(1)), ("kda.head_dim", .u32(32)), ("ssm.conv_kernel", .u32(4))]
        #expect(try bytes("kimi-k3", delta) >= 4 * (64 + 48) * 2 * 8_192 + 4 * 2 * 4 * (1_152 + 4_096))
        // src/models/minimax_01.cpp: 16 x 16 x 4 numbers in each linear layer.
        #expect(try bytes("minimax-01") >= 256 * 8_192 + 7 * 2 * 4 * 1_024)
        // src/models/inkling2_loop.cpp: the layers of the loop again in each pass.
        #expect(try bytes("inkling2_loop", [("loop.count", .u32(3))]) >= (8 + 2 * 7) * 256 * 8_192)
        #expect(try bytes("glm-loop") >= (8 + 7) * 256 * 8_192)
        #expect(fault("inkling2_loop") == .missing(.loopCount))
        // src/models/inkling2.cpp: a window next to the states, and what lies in it is saved too. Here that is the whole room again.
        let window: [(String, HeadWriter.Value)] = [("attention.sliding_window", .u32(8_192)), ("shortconv.l_cache", .u32(3))]
        #expect(try bytes("inkling2", window) >= 2 * 8 * 256 * 8_192)
        #expect(try !ChatMemory(of: #require(head("deepseek2"))).isExact)
    }

    @Test func whatIsNoChatIsRefused() {
        #expect(fault("gemma4-assistant") == .helper && fault("dflash") == .helper && fault("gemma-embedding") == .helper)
        #expect(fault("gptj") == .unknownFamily && fault("llama5") == .unknownFamily)
        for type in ["adapter", "mmproj", "imatrix", ""] {
            guard let head = HeadWriter().with("general.type", .text(type)).head else { return #expect(Bool(false)) }
            #expect(throws: ModelFault.helper) { try ChatMemory(of: head) }
        }
        // An embedding that was made from a model for chats says how it pools, or that it looks both ways.
        #expect(fault("qwen3", [("pooling_type", .u32(3))]) == .helper)
        #expect(fault("gemma3", [("attention.causal", .flag(false))]) == .helper)
        #expect(fault("qwen3", [("pooling_type", .u32(0)), ("attention.causal", .flag(true))]) == nil)
    }

    @Test func aWholeFileWithoutWordsIsNoChat() {
        let silent = HeadWriter().without("tokenizer.ggml.tokens")
        guard let head = silent.head, let part = silent.with("general.type", .text("mmproj")).head else { return #expect(Bool(false)) }
        #expect(throws: ModelFault.noWords) { try ChatMemory(of: head) }
        // What was made to help others has none, and that it is a helper says more.
        #expect(throws: ModelFault.helper) { try ChatMemory(of: part) }
    }

    @Test(arguments: [
        ("llama.block_count", HeadKey.layers), ("llama.context_length", .context), ("llama.attention.head_count", .keyLength),
        ("llama.embedding_length", .embedding),
    ])
    func aNumberThatIsMissingIsNamed(name: String, key: HeadKey) {
        guard let head = HeadWriter().without(name).head else { return #expect(Bool(false)) }
        #expect(throws: ModelFault.missing(key)) { try ChatMemory(of: head) }
    }

    @Test func aFileWithoutAFamilyIsUnknown() {
        guard let head = HeadWriter().without("general.architecture").head else { return #expect(Bool(false)) }
        #expect(throws: ModelFault.unknownFamily) { try ChatMemory(of: head) }
    }

    @Test func numbersThatNoPhoneHoldsStayAtTheLargest() throws {
        let huge: HeadWriter.Value = .u32(.max)
        #expect(try bytes("llama", [("attention.key_length", huge), ("attention.head_count", huge)], room: .max) == .max)
        #expect(fault("llama", [("context_length", .u32(0))]) == .value(.context))
    }
}
