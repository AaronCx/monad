/// Why the memory of a chat cannot be counted from a head.
public enum ModelFault: Error, Sendable, Hashable {
    /// The engine does not know the family, or the file names none.
    case unknownFamily
    /// The file helps other models, or makes something else than a chat.
    case helper
    /// The number is not there. In a beginning it may still come.
    case missing(HeadKey)
    /// The number cannot be: the engine would not load such a file, or would take something else for it.
    case value(HeadKey)
    /// The whole file has no list of words, so nobody could read or write a chat with it. The engine does not load it.
    case noWords
}

/// What a chat takes in the memory of the phone, next to the weights.
///
/// It is counted the way the engine does it, layer by layer, for one chat at a time and with these settings, which the app has to
/// give it: numbers of two bytes (`type_k` and `type_v` F16, as they are by default), flash attention, `swa_full = false`, a step of
/// at most 512 tokens (`n_ubatch`), and `n_outputs_max = 1`. With `swa_full` left at true every layer with a window would take the
/// whole room. Without the last one the engine keeps room to rate every word behind each token of a step, hundreds of MB that
/// nothing here counts.
public struct ChatMemory: Sendable, Equatable {
    /// Bytes for each token of the room.
    let wholePerToken: UInt64
    /// Bytes for each token of the window, of all layers that have one.
    let windowPerToken: UInt64
    /// Bytes for each token of the window that are there once more, saved together with the states.
    let savedPerToken: UInt64
    /// Tokens that a layer with a window remembers. 0 where no layer has one.
    let window: UInt64
    /// Bytes of the small states that do not grow with the chat.
    let states: UInt64
    /// The longest room that the model was made for, in tokens.
    public let longest: Int
    /// False where the number is from above: too much at worst, and never too little.
    public let isExact: Bool

    public init(of head: ModelHead) throws(ModelFault) {
        guard head.type == nil || head.type == "model" else { throw .helper }
        guard let family = head.family else { throw .unknownFamily }
        guard let recipe = ModelFamily.recipes[family] else { throw ModelFamily(family) == .helper ? .helper : .unknownFamily }
        // A family that chats also has members that make one number list out of a text: they look both ways, or say how they pool.
        guard head.one(.causal) != 0, (head.one(.pooling) ?? 0) == 0 else { throw .helper }
        guard head.hasWords || !head.isComplete else { throw .noWords }
        let context = try head.positive(.context)
        let sums = if let above = recipe.above { try LayerSums(above: above, head) } else { try LayerSums(recipe, head) }
        (wholePerToken, windowPerToken, savedPerToken) = (sums.whole, sums.windowed, sums.saved)
        (window, states) = (sums.window, sums.states)
        (longest, isExact) = (Int(context), recipe.above == nil)
    }

    /// Bytes for a room of so many tokens.
    ///
    /// The engine rounds the room up to 256 (src/llama-context.cpp). A layer with a window keeps the window and one step, rounded
    /// in the same way, and never more than the room (src/llama-kv-cache-iswa.cpp). The states are there twice: the one at work
    /// and the one that was saved to go back to, because a state cannot be cut shorter as the other memory can. With a state the
    /// engine also saves the tokens that lie in the window, without the step (`state_write` in src/llama-kv-cache.cpp).
    public func bytes(room: Int) -> UInt64 {
        let room = UInt64(max(room, 0)).paddedCells
        return wholePerToken.capped(times: room)
            .capped(plus: windowPerToken.capped(times: min(room, window.capped(plus: Self.step)).paddedCells))
            .capped(plus: savedPerToken.capped(times: min(room, window)))
            .capped(plus: states.capped(times: 2))
    }

    /// The most tokens that the engine reads at once.
    static let step: UInt64 = 512
}

/// The sums over all layers. A product that leaves 64 bits stays at the largest number, which fits no phone.
private struct LayerSums {
    var whole: UInt64 = 0
    var windowed: UInt64 = 0
    var saved: UInt64 = 0
    var window: UInt64 = 0
    var states: UInt64 = 0

    init(_ recipe: MemoryRecipe, _ head: ModelHead) throws(ModelFault) {
        let layers = Int(try head.positive(.layers))
        let drafts = head.one(.draftLayers) ?? 0
        guard drafts < layers else { throw .value(.draftLayers) }
        let trunk = layers - Int(drafts)

        let pattern = try WindowPattern(recipe, head, trunk: trunk)
        window = pattern.window
        let heads = try HeadLengths(recipe, head)
        let stateful = try StateLayers(recipe.states, head, trunk: trunk)
        let state = recipe.states == .none ? 0 : try head.state(recipe.state).capped(times: 4)
        let own = try recipe.sharing.own(head, layers: layers)

        for layer in 0..<layers {
            let hasWindow = pattern.holds(layer)
            let hasState = stateful.holds(layer, heads: heads.count(layer), hasWindow: hasWindow)
            if hasState { states = states.capped(plus: state) }
            guard layer < own, stateful.leavesAttention(layer, hasState: hasState) else { continue }
            if hasWindow {
                windowed = windowed.capped(plus: heads.count(layer).capped(times: heads.windowed))
            } else {
                whole = whole.capped(plus: heads.count(layer).capped(times: heads.whole))
            }
        }
        if recipe.hasRouter { whole = whole.capped(plus: heads.whole) }
        if recipe.isLooped, let loops = head.one(.loops) {
            guard loops > 0, UInt64(layers).capped(times: loops) <= 512 else { throw .value(.loops) }
            (whole, windowed, states) = (whole.capped(times: loops), windowed.capped(times: loops), states.capped(times: loops))
        }
        if recipe.states != .none { saved = windowed }
    }

    /// Every layer counts as one that remembers the whole room with the most heads and the longest numbers of any layer, and as
    /// one with every kind of state whose numbers the file has. One layer more stands for a layer of its own that some add.
    ///
    /// The caches for looking things up keep up to three rows of `indexer.key_length` for each token, and minimax-m3 one more
    /// value: src/llama-kv-cache-dsa.cpp, -dsv4.cpp, -msa.cpp and src/llama-memory-hybrid-idx.cpp. What is squeezed is stored
    /// with the length of `kv_lora_rank` in some families, whatever `value_length` says (src/models/kimi_k3.cpp).
    init(above how: MemoryRecipe.Above, _ head: ModelHead) throws(ModelFault) {
        let layers = try head.positive(.layers)
        let heads = try HeadLengths(MemoryRecipe(), head)
        let value = max(heads.value, heads.windowValue, head.one(.latent) ?? 0)
        let key = max(heads.key, heads.windowKey)
        var row = heads.most.capped(times: key.capped(plus: value))
        if let indexer = head.one(.indexer) {
            row = row.capped(plus: indexer.capped(times: 3)).capped(plus: heads.most.capped(times: value))
        }

        var rows = layers + 1
        switch how {
        case .once, .linear: break
        case .twice: rows = layers * 2 + 1
        case .looped: rows = layers.capped(times: try head.positive(.loopCount)) + 1
        }
        whole = row.capped(times: 2).capped(times: rows)
        // Some of them have a window next to their states.
        if let length = head.one(.window), length > 0 { (window, saved) = (length, whole) }
        let state = head.stateFromAbove(isLinear: how == .linear, key: key, value: value, memoryHeads: heads.most)
        states = state.capped(times: 4).capped(times: rows)
    }
}

/// The heads of every layer, and the numbers that one head keeps of a token.
private struct HeadLengths {
    private let counts: HeadNumber
    let key: UInt64
    let value: UInt64
    let windowKey: UInt64
    let windowValue: UInt64

    init(_ recipe: MemoryRecipe, _ head: ModelHead) throws(ModelFault) {
        // A model that only carries states has no heads.
        if recipe.states == .everywhere {
            (counts, key, value, windowKey, windowValue) = (.one(0), 0, 0, 0, 0)
            return
        }
        guard let counts = head.numbers[.memoryHeads] ?? head.numbers[.heads] else { throw .missing(.heads) }
        self.counts = counts
        // Without lengths of their own the heads share the embedding. Granite is such a family.
        func length(_ name: HeadKey) throws(ModelFault) -> UInt64 {
            if let length = head.one(name) { return length }
            guard let heads = head.one(.heads), heads > 0 else { throw .missing(name) }
            return try head.positive(.embedding) / heads
        }
        key = try length(.keyLength)
        value = try length(.valueLength)
        // Gemma 4 has shorter heads where it has a window, and the engine does not load it without their lengths.
        if case .named = recipe.sharing {
            (windowKey, windowValue) = (try head.positive(.windowKeyLength), try head.positive(.windowValueLength))
        } else {
            (windowKey, windowValue) = (head.one(.windowKeyLength) ?? key, head.one(.windowValueLength) ?? value)
        }
    }

    func count(_ layer: Int) -> UInt64 { counts[layer] }

    var most: UInt64 {
        switch counts {
        case .one(let count): count
        case .each(let list): list.max() ?? 0
        }
    }

    /// Bytes that one head keeps of a token: a key and a value, each number in two bytes.
    var whole: UInt64 { key.capped(plus: value).capped(times: 2) }
    var windowed: UInt64 { windowKey.capped(plus: windowValue).capped(times: 2) }
}

/// Which layers have a window, `load_swa_pattern` in src/llama-model.cpp and `set_swa_pattern` in src/llama-hparams.cpp.
private struct WindowPattern {
    /// How long it is, and 0 where there is none.
    let window: UInt64
    private var layers: [Bool] = []

    init(_ recipe: MemoryRecipe, _ head: ModelHead, trunk: Int) throws(ModelFault) {
        let written = head.one(.window)
        window =
            switch recipe.window {
            case .none: 0
            case .required: try head.need(.window)
            case .optional: written ?? 0
            case .or(let length): written ?? length
            case .always(let length): written == 0 ? 0 : length
            case .ifAny(let length): (written ?? 0) == 0 ? 0 : length
            }
        // Without a window every layer remembers the whole room, which is also the most it can be.
        guard window > 0 else { return }
        switch (head.numbers[.windowPattern], recipe.pattern) {
        case (.each(let list), _): layers = list.map { $0 != 0 }
        case (nil, .listed): throw .missing(.windowPattern)
        case (.one, .listed): throw .value(.windowPattern)
        case (let number, .lastOf(let count)):
            let count = number?[0] ?? count
            layers = (0..<UInt64(trunk)).map { count == 0 || $0 % count < count - 1 }
        case (let number, .firstOf(let count)):
            let count = number?[0] ?? count
            layers = (0..<UInt64(trunk)).map { count == 0 || $0 % count != 0 }
        }
        // The engine gives up in the middle of its work when a family with a window has no layer for it.
        guard recipe.mayBeWhole || layers.contains(true) else { throw .value(.windowPattern) }
    }

    func holds(_ layer: Int) -> Bool { layer < layers.count && layers[layer] }
}

/// Which layers carry a state, and whether they keep attention next to it.
private struct StateLayers {
    private let states: MemoryRecipe.States
    private let trunk: Int
    /// Of the families where the file says it by a list or by a number.
    private var listed: HeadNumber?
    private var interval: UInt64 = 1
    private var forward: HeadNumber

    init(_ states: MemoryRecipe.States, _ head: ModelHead, trunk: Int) throws(ModelFault) {
        (self.states, self.trunk) = (states, trunk)
        forward = head.numbers[.forward] ?? .one(0)
        if states == .byInterval {
            listed = head.numbers[.stateLayers]
            // src/models/qwen35.cpp takes 4 where the file says nothing.
            interval = head.one(.fullInterval) ?? 4
            guard interval > 0 else { throw .value(.fullInterval) }
        }
    }

    func holds(_ layer: Int, heads: UInt64, hasWindow: Bool) -> Bool {
        switch states {
        case .none: false
        case .byInterval: layer < trunk && (listed.map { $0[layer] != 0 } ?? !UInt64(layer + 1).isMultiple(of: interval))
        case .withoutHeads: heads == 0
        case .withoutHeadsAndForward: layer < trunk && heads == 0 && forward[layer] == 0
        case .besideAttention, .everywhere: true
        case .besideWindow: hasWindow
        }
    }

    /// The layers that draft words keep no memory in a chat: `get_memory_layers_trunk` in src/models/models.h. Where a family has states
    /// in the layers without heads, the engine asks only for the heads and not where a layer stands.
    func leavesAttention(_ layer: Int, hasState: Bool) -> Bool {
        switch states {
        case .none: layer < trunk
        case .byInterval: layer < trunk && !hasState
        case .withoutHeads: !hasState
        case .withoutHeadsAndForward: !hasState && forward[layer] == 0
        case .besideAttention, .besideWindow: true
        case .everywhere: false
        }
    }
}

extension MemoryRecipe.Sharing {
    /// How many layers from the first on keep a memory of their own.
    fileprivate func own(_ head: ModelHead, layers: Int) throws(ModelFault) -> Int {
        switch self {
        case .none: return layers
        case .after(let count): return count
        case .named:
            let own = layers - Int(head.one(.sharedLayers) ?? 0)
            // One that sees everything and one with a window have to be left for the others to read.
            guard own >= 2 else { throw .value(.sharedLayers) }
            return own
        }
    }
}

extension HeadNumber {
    /// The number of a layer. A list is never empty, and it has one for each layer: the reader has checked it.
    fileprivate subscript(_ layer: Int) -> UInt64 {
        switch self {
        case .one(let number): number
        case .each(let list): list[layer]
        }
    }
}

extension ModelHead {
    /// A number for the whole model. Of a list it is that of the first layer, as the engine takes it.
    fileprivate func one(_ key: HeadKey) -> UInt64? { numbers[key]?[0] }

    fileprivate func need(_ key: HeadKey) throws(ModelFault) -> UInt64 {
        guard let number = one(key) else { throw .missing(key) }
        return number
    }

    fileprivate func positive(_ key: HeadKey) throws(ModelFault) -> UInt64 {
        let number = try need(key)
        guard number > 0 else { throw .value(key) }
        return number
    }

    /// The numbers that one layer carries along, each of four bytes: `n_embd_r` and `n_embd_s` in src/llama-hparams.cpp.
    fileprivate func state(_ state: MemoryRecipe.State) throws(ModelFault) -> UInt64 {
        switch state {
        case .mamba:
            let (kernel, inner, size) = (try need(.convolution), try need(.innerSize), try need(.stateSize))
            let groups = one(.stateGroups) ?? 0
            let history = inner.capped(plus: groups.capped(times: size).capped(times: 2))
            return (max(kernel, 1) - 1).capped(times: history).capped(plus: size.capped(times: inner))
        case .convolution:
            return try positive(.embedding).capped(times: try positive(.shortConvolution) - 1)
        case .wave:
            let embedding = try positive(.embedding)
            return embedding.capped(times: (one(.tokenShift) ?? 2).capped(plus: try positive(.waveHead)))
        }
    }

    /// Every kind of state that the numbers in the file allow, one on top of the other.
    fileprivate func stateFromAbove(isLinear: Bool, key: UInt64, value: UInt64, memoryHeads: UInt64) -> UInt64 {
        let heads = max(numbers[.heads]?.most ?? 0, memoryHeads)
        let embedding = one(.embedding) ?? 0
        let written = one(.convolution) ?? 0
        let kernel = written > 0 ? written - 1 : 3
        var all: UInt64 = 0
        func add(_ numbers: UInt64) { all = all.capped(plus: numbers) }

        // Mamba, and the one of nemochonk that turns its state three times in every step.
        let (inner, size) = (one(.innerSize) ?? 0, one(.stateSize) ?? 0)
        let group = (one(.stateGroups) ?? 0).capped(times: size)
        add(kernel.capped(times: group.capped(times: 4).capped(plus: inner.capped(times: 3))))
        add(size.capped(times: inner.capped(plus: group)))
        // A short convolution over the embedding, in inkling2 over the heads as well.
        let channels = memoryHeads.capped(times: key).capped(plus: embedding).capped(times: 2)
        add(channels.capped(times: max(one(.shortConvolution) ?? 1, 1) - 1))
        // Delta attention, which keeps a square for each head.
        let delta = one(.deltaHead) ?? 0
        add(heads.capped(times: delta).capped(times: kernel.capped(times: 3).capped(plus: delta)))
        // zaya1 keeps the last keys of its heads and half a value.
        if family == "zaya1" {
            add(kernel.capped(times: 2).capped(times: heads.capped(plus: memoryHeads)).capped(times: key))
            add(memoryHeads.capped(times: value))
        }
        // minimax-01 keeps a square for each head, as long as a key.
        if isLinear { add(heads.capped(times: key).capped(times: key)) }
        // qwen4exp carries the last groups of words along.
        let groups = (one(.wordGroup) ?? 0).capped(times: max(one(.wordKernel) ?? 1, 1) - 1)
        add(groups.capped(times: max(one(.streams) ?? 1, 1)).capped(times: embedding))
        return all
    }
}

extension HeadNumber {
    fileprivate var most: UInt64 {
        switch self {
        case .one(let number): number
        case .each(let list): list.max() ?? 0
        }
    }
}

extension UInt64 {
    func capped(plus other: UInt64) -> UInt64 {
        let (sum, isTooLarge) = addingReportingOverflow(other)
        return isTooLarge ? .max : sum
    }

    func capped(times other: UInt64) -> UInt64 {
        let (product, isTooLarge) = multipliedReportingOverflow(by: other)
        return isTooLarge ? .max : product
    }

    /// Rounded up to 256, as the engine does it with every room.
    fileprivate var paddedCells: UInt64 { capped(plus: 255) & ~255 }
}
