/// What monad knows about the family of a model, by the name in `general.architecture`.
public enum ModelFamily: Sendable, Equatable {
    /// It has chatted on a real iPhone.
    case tried
    /// The engine knows it, and nobody has tried it on a phone yet.
    case untried
    /// It helps other models, or it does something else than write an answer word by word.
    case helper
    /// The engine does not know it, so it cannot run here.
    case unknown

    public init(_ name: String) {
        self =
            if Self.recipes[name] != nil {
                Self.triedFamilies.contains(name) ? .tried : .untried
            } else {
                Self.helpers.contains(name) ? .helper : .unknown
            }
    }

    /// The trial on the phone names them.
    private static let triedFamilies: Set<String> = []

    static var known: Set<String> { helpers.union(recipes.keys) }

    /// Draft models, the parts for pictures and sound, embeddings and judges, models that read a page or speak, and those that
    /// fill in a whole text at once: the engine knows all of them, and none of them writes a chat.
    private static let helpers: Set<String> = [
        "gemma4-assistant", "dflash", "eagle3", "hy_v4_next_dfly",
        "clip", "wavtokenizer-dec", "cohere_asr_v2", "qwen3tts", "pockettts", "moshi", "zonos3", "kokoro", "tiny-voca",
        "bert", "modern-bert", "nomic-bert", "nomic-bert-moe", "neo-bert", "jina-bert-v2", "jina-bert-v3", "eurobert", "gemma-embedding",
        "gemma-embedding2", "llama-embed", "t5", "t5encoder",
        "clef", "clef-omni", "clef2", "vllm-decision2",
        "paddleocr", "deepseek2-ocr",
        "dream", "llada", "llada-moe", "rnd1",
    ]

    /// How the engine keeps the chat of each family in memory. Read in `load_arch_hparams` and `get_memory_layers` of the files in
    /// src/models of llama.cpp v1.3.0, one for each family, and in `create_memory` of src/llama-model.cpp.
    static let recipes: [String: MemoryRecipe] = {
        var recipes: [String: MemoryRecipe] = [:]
        func add(_ names: String..., recipe: MemoryRecipe) { names.forEach { recipes[$0] = recipe } }

        // Every layer remembers the whole room. phi3 has a window in its files, and src/models/phi3.cpp switches it off.
        add(
            "llama", "deci", "falcon", "gpt2", "gptneox", "mpt", "baichuan", "starcoder", "refact", "bloom", "stablelm",
            "qwen", "qwen2", "qwen2moe", "qwen2vl", "sensenova_u1", "qwen3", "qwen3moe", "qwen3vl", "qwen3vlmoe", "phi2", "phi3",
            "phimoe", "plamo", "codeshell", "orion", "internlm2", "minicpm", "minicpm3", "minicpm5_moe", "gemma", "starcoder2",
            "xverse", "command-r", "dbrx", "olmo", "olmoe", "openelm", "arctic", "deepseek", "chatglm", "glm4", "glm4moe",
            "bitnet", "jais", "jais2", "nemotron", "exaone", "granite", "granitemoe", "chameleon", "plm", "bailingmoe",
            "bailingmoe2", "dots1", "arcee", "ernie4_5", "ernie4_5-moe", "hunyuan-moe", "hunyuan-dense", "hunyuan_vl", "hy_v3",
            "smollm3", "seed_oss", "grovemoe", "apertus", "hrm_text", "minimax-m2", "cogvlm", "pangu-embedded", "mistral3",
            "maincoder", "talkie", "k2-horizon",
            recipe: MemoryRecipe())
        // src/models/nanbeige.cpp runs its layers more than once, each time with a memory of their own.
        add("nanbeige", recipe: MemoryRecipe(isLooped: true))
        // src/models/granite_switch.cpp puts one layer with one head behind the others.
        add("graniteswitch", recipe: MemoryRecipe(hasRouter: true))

        // Some layers remember a window only. The file says which, by a list or by a number: of so many layers one sees everything.
        // Without either the family's own number holds. Where a family may have no window, a file without one has none.
        add("afmoe", "olmo2", "mellum", recipe: MemoryRecipe(window: .optional, pattern: .lastOf(4)))
        add("exaone4", recipe: MemoryRecipe(window: .optional, pattern: .lastOf(4), mayBeWhole: true))
        add("gemma3", recipe: MemoryRecipe(window: .optional, pattern: .lastOf(6)))
        add("plamo3", recipe: MemoryRecipe(window: .optional, pattern: .lastOf(8)))
        add("laguna", recipe: MemoryRecipe(window: .optional, pattern: .firstOf(4)))
        add("cohere2", "ergo", "exaone-moe", "limite", "muse-glimmer", recipe: MemoryRecipe(window: .required, pattern: .lastOf(4)))
        add("cohere2moe", recipe: MemoryRecipe(window: .required, pattern: .firstOf(4)))
        add("gpt-oss", recipe: MemoryRecipe(window: .required, pattern: .lastOf(2)))
        add("ricursive", recipe: MemoryRecipe(window: .required, pattern: .lastOf(5)))
        add("aion", recipe: MemoryRecipe(window: .required, pattern: .listed, mayBeWhole: true))
        add(
            "beam", "bienenelfe1", "kolibri1", "domynedge", "flint", "granite_swa", "maion-coder", "maple", "mimo2",
            "muse-spark", "spark2_5", "step35",
            recipe: MemoryRecipe(window: .required, pattern: .listed))
        add("gemma2", recipe: MemoryRecipe(window: .or(4_096), pattern: .lastOf(2)))
        // These two take the length from their code. The file can only switch the window off, and smallthinker needs it to have one.
        add("llama4", recipe: MemoryRecipe(window: .always(8_192), pattern: .lastOf(4)))
        add("smallthinker", recipe: MemoryRecipe(window: .ifAny(4_096), pattern: .firstOf(4)))
        // The last layers read the memory of the last ones that keep their own, as src/models/gemma3n.cpp and gemma4.cpp say.
        add("gemma3n", recipe: MemoryRecipe(window: .required, pattern: .lastOf(5), sharing: .after(20)))
        add("gemma4", recipe: MemoryRecipe(window: .required, pattern: .listed, sharing: .named))

        // Most layers carry a small state along in place of a memory that grows: `llm_arch_is_hybrid` in src/llama-arch.cpp.
        add("qwen35", "qwen35moe", "qwen3next", recipe: MemoryRecipe(states: .byInterval))
        add("jamba", "granitehybrid", "plamo2", recipe: MemoryRecipe(states: .withoutHeads))
        add("nemotron_h", "nemotron_h_moe", recipe: MemoryRecipe(states: .withoutHeadsAndForward))
        add("falcon-h1", recipe: MemoryRecipe(states: .besideAttention))
        // In src/models/lfm2.cpp a window holds for every layer with attention, and lfm3 has a list for them.
        add("lfm2", recipe: MemoryRecipe(window: .optional, pattern: .lastOf(0), states: .withoutHeads, state: .convolution))
        add("lfm2moe", recipe: MemoryRecipe(states: .withoutHeads, state: .convolution))
        add("lfm3", recipe: MemoryRecipe(window: .required, pattern: .listed, states: .withoutHeads, state: .convolution))
        add("quark", recipe: MemoryRecipe(window: .required, pattern: .lastOf(4), states: .besideWindow, state: .convolution))
        // `llm_arch_is_recurrent`: a state in every layer and nothing that grows.
        add("mamba", "mamba2", recipe: MemoryRecipe(states: .everywhere))
        add("rwkv6", "rwkv6qwen2", "rwkv7", "arwkv7", recipe: MemoryRecipe(states: .everywhere, state: .wave))

        // These squeeze their memory, keep a second one to look things up in, or both, and each does it in its own way. Most of them
        // are far too large for a phone, so they are counted from above and not each by a rule of its own.
        add(
            "deepseek2", "deepseek32", "deepseek4", "deepseek41", "mistral4", "mistral-large4", "xing4_0", "glm-dsa",
            "glm5-next", "dots3note", "hy_v4", "hy_v4_flash", "minimax-m3", "kimi-linear", "kimi-k3", "kimi-k31", "bailingmoe3",
            "raon1", "qwen4exp", "nemochonk", "clover_moe", "metis16", "zaya1", "inkling2",
            recipe: MemoryRecipe(above: .once))
        // The engine switches flash attention off for this one (src/llama-context.cpp), and then the values of every layer are stored
        // as wide as those of the widest: `n_embd_v_gqa_max` in src/llama-kv-cache.cpp.
        add("grok", recipe: MemoryRecipe(above: .once))
        add("minimax-01", recipe: MemoryRecipe(above: .linear))
        add("glm-loop", recipe: MemoryRecipe(above: .twice))
        add("inkling2_loop", recipe: MemoryRecipe(above: .looped))
        return recipes
    }()
}

/// How the engine lays out the memory of a chat.
struct MemoryRecipe: Sendable {
    /// How long the window is.
    enum Window: Sendable {
        case none
        /// The engine does not load a file without it.
        case required
        case optional
        /// This long where the file says nothing.
        case or(UInt64)
        /// This long whatever the file says, unless it says 0.
        case always(UInt64)
        /// This long when the file has one at all.
        case ifAny(UInt64)
    }

    /// Which layers have the window: of so many layers the last or the first one sees everything. With 0 each one has it.
    enum Pattern: Sendable {
        case lastOf(UInt64)
        case firstOf(UInt64)
        /// Only a list in the file says it.
        case listed
    }

    /// Layers at the end that keep no memory of their own.
    enum Sharing: Sendable {
        case none
        case after(Int)
        /// The file says how many.
        case named
    }

    /// Which layers carry a state. Where nothing else is said they have no memory that grows.
    enum States: Sendable {
        case none
        /// All but every n-th, or by a list.
        case byInterval
        case withoutHeads
        /// Without heads and without a feed forward part. A layer with that part has nothing to remember.
        case withoutHeadsAndForward
        /// Each layer, which has attention too.
        case besideAttention
        /// The layers with a window, which keep both.
        case besideWindow
        case everywhere
    }

    /// What the state consists of, in `n_embd_r` and `n_embd_s` of src/llama-hparams.cpp.
    enum State: Sendable {
        case mamba, convolution, wave
    }

    /// How often the layers count when the memory is taken from above.
    enum Above: Sendable {
        case once
        /// A loop runs at most all layers but one a second time.
        case twice
        /// As often as the file says.
        case looped
        /// Once, with the state of linear attention.
        case linear
    }

    var window: Window = .none
    var pattern: Pattern = .listed
    /// The engine also takes a file whose pattern gives the window to no layer.
    var mayBeWhole = false
    var sharing: Sharing = .none
    var states: States = .none
    var state: State = .mamba
    var isLooped = false
    var hasRouter = false
    /// Nothing where the memory is counted exactly.
    var above: Above?
}
