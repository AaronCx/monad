import Foundation

/// The keys of a head that decide about the memory of a chat. Each has the family of the model in front of it, as in
/// `llama.block_count`. The names are those of `src/llama-arch.cpp` in llama.cpp v1.3.0.
public enum HeadKey: String, CaseIterable, Sendable {
    case layers = "block_count"
    case context = "context_length"
    case embedding = "embedding_length"
    case forward = "feed_forward_length"
    case heads = "attention.head_count"
    /// The heads that keep memory. 0 is a layer that keeps none.
    case memoryHeads = "attention.head_count_kv"
    case keyLength = "attention.key_length"
    case valueLength = "attention.value_length"
    case windowKeyLength = "attention.key_length_swa"
    case windowValueLength = "attention.value_length_swa"
    case window = "attention.sliding_window"
    case windowPattern = "attention.sliding_window_pattern"
    case sharedLayers = "attention.shared_kv_layers"
    case fullInterval = "full_attention_interval"
    case stateLayers = "attention.recurrent_layers"
    /// The last layers of some models draft words for the others, and a chat does not run them.
    case draftLayers = "nextn_predict_layers"
    case convolution = "ssm.conv_kernel"
    case innerSize = "ssm.inner_size"
    case stateSize = "ssm.state_size"
    case stateGroups = "ssm.group_count"
    case shortConvolution = "shortconv.l_cache"
    case waveHead = "wkv.head_size"
    case tokenShift = "token_shift_count"
    case loops = "num_loops"
    case loopCount = "loop.count"
    case latent = "attention.kv_lora_rank"
    case indexer = "attention.indexer.key_length"
    case deltaHead = "kda.head_dim"
    case streams = "hyper_connection.count"
    case wordGroup = "ple.ngram_size"
    case wordKernel = "ple.conv_kernel"
    case experts = "expert_used_count"
    case expertForward = "expert_feed_forward_length"
    case causal = "attention.causal"
    case pooling = "pooling_type"
    /// These take no memory. The engine ends the whole app where they do not fit together.
    case expertCount = "expert_count"
    case expertGroups = "expert_group_count"
    case expertGroupsUsed = "expert_group_used_count"

    /// These may be a list, and then it has one value for each layer.
    var isPerLayer: Bool {
        switch self {
        case .forward, .heads, .memoryHeads, .windowPattern, .stateLayers, .experts, .expertForward: true
        default: false
        }
    }
}

/// One number, or one for each layer. Yes and no are 1 and 0.
enum HeadNumber: Sendable, Equatable {
    case one(UInt64)
    case each([UInt64])
}

/// What the head of a GGUF file says about its model, as far as the phone has to know it.
public struct ModelHead: Sendable, Equatable {
    /// The family that the engine looks for, `general.architecture`. Files that only help others may have none.
    public let family: String?
    /// What the file is, `general.type`: a model says `model`, and old files say nothing.
    public let type: String?
    /// Every key and every tensor was read and checked. Without that this is a beginning: what it says is true, and a key
    /// that it does not have may still come. So an answer from a beginning is a forecast, and the whole file decides.
    public let isComplete: Bool
    /// The list of words is there. A model that chats has to have one.
    let hasWords: Bool
    let numbers: [HeadKey: HeadNumber]
}

/// What the bytes are that somebody hands to the reader.
public enum HeadReading: Sendable, Equatable {
    /// Every key and every tensor is there, and the file is long enough for all of them.
    case head(ModelHead)
    /// The beginning is right and ends too early. With a head when the family and the keys so far are known: the memory of a
    /// chat can be counted from it when its keys are among them, and all other checks wait for the whole file.
    case more(ModelHead?)
    case refused(HeadFault)
}

/// Why a file is not one for the engine. A case never carries a word of the file: it was written by a stranger.
public enum HeadFault: Error, Sendable, Hashable {
    /// It does not begin with `GGUF`.
    case magic
    /// Another version than 3, or the order of bytes of another kind of computer.
    case version
    /// There are more bytes than the file is said to have.
    case size
    /// A length reaches beyond the end of the file.
    case length
    case keyCount, keyName, keyTwice
    case valueKind, listInList
    /// A number that the engine cannot hold, or something else in its place.
    case value(HeadKey)
    /// A list with a value for each layer has more or fewer of them than there are layers.
    case list(HeadKey)
    case layers, alignment
    /// The list of words, or the numbers that belong to it.
    case words
    /// The engine would end the whole app at the same word a second time.
    case wordTwice
    /// A way to stretch the positions, or to end a classifier, that the engine does not know. It would end the whole app there too.
    case ropeScaling, classifier
    case template
    case tensorCount, tensorName, tensorTwice, tensorShape, tensorKind
    /// A tensor does not lie where the one before it ends, or not within the file.
    case tensorPlace
    /// It is one of several parts of a model and says so itself. Its size is not that of the model.
    case part
}

extension ModelHead {
    /// Reads the head of a GGUF file from bytes that begin at the start of it: the first part of the file or all of it, mapped.
    ///
    /// This is the guard in front of an engine in C++, so every byte counts as a stranger's. Nothing is copied but short names
    /// and single numbers, no count is believed before its bytes are there, and every sum is checked for overflow. The size of
    /// the whole file is known before a download, from the list of the repository.
    public static func read(_ bytes: Data, fileSize: UInt64) -> HeadReading {
        guard UInt64(bytes.count) <= fileSize else { return .refused(.size) }
        return bytes.withUnsafeBytes { raw in
            var reader = HeadReader(bytes: raw, size: fileSize)
            return reader.reading()
        }
    }
}

/// What a file may announce. A limit is well above everything that real files have, and far below what hurts a phone.
private enum HeadLimit {
    static let keys: UInt64 = 4_096
    static let tensors: UInt64 = 100_000
    static let keyName: UInt64 = 256
    /// `GGML_MAX_NAME` in ggml.h is 64, with the zero at the end.
    static let tensorName: UInt64 = 63
    /// Of the family and the type.
    static let word: UInt64 = 64
    /// The engine hands the weights over where they lie in the mapped file, and it ends the whole app when that is not a multiple of
    /// 32: `ggml_backend_cpu_buffer_from_ptr` in ggml/src/ggml-backend.cpp. So this has a lower limit too.
    static let alignment: ClosedRange<UInt64> = 32...65_536
    /// `LLAMA_MAX_LAYERS` in src/llama-hparams.h.
    static let layers: UInt64 = 512
    /// The longest word list of a real model that we met has 262,144 words.
    static let words: UInt64 = 1_048_576
    /// Of all lists of words together, which also has the pairs that words are joined from. Each one costs a step.
    static let allWords: UInt64 = 8_388_608
    /// The longest template that we met has 18,922 characters.
    static let template: UInt64 = 65_536
}

private struct HeadReader {
    private enum Stop: Error {
        case more
        case refused(HeadFault)
    }

    /// The kinds of values in `gguf_type` of ggml/include/gguf.h.
    private enum Kind: UInt32 {
        case u8 = 0, i8, u16, i16, u32, i32, f32, flag, text, list, u64, i64, f64

        /// Bytes of one value, and nothing where they are written in front of each.
        var width: UInt64? {
            switch self {
            case .u8, .i8, .flag: 1
            case .u16, .i16: 2
            case .u32, .i32, .f32: 4
            case .u64, .i64, .f64: 8
            case .text, .list: nil
            }
        }
    }

    /// Where the value of a key lies. Its bytes are there.
    private struct Place {
        var kind: Kind
        var isList = false
        var start: Int
        /// Values of a list, and bytes of a text.
        var count: UInt64
    }

    private let bytes: UnsafeRawBufferPointer
    private let size: UInt64
    private var at = 0
    private var places: [String: Place] = [:]
    private var words: UInt64 = 0

    init(bytes: UnsafeRawBufferPointer, size: UInt64) { (self.bytes, self.size) = (bytes, size) }

    mutating func reading() -> HeadReading {
        do throws(Stop) {
            let tensors = try keys()
            let head = try head(isComplete: true)
            try self.tensors(tensors)
            return .head(head)
        } catch .refused(let fault) {
            return .refused(fault)
        } catch {
            do throws(Stop) {
                let head = try head(isComplete: false)
                return .more(head.family == nil ? nil : head)
            } catch .refused(let fault) {
                return .refused(fault)
            } catch {
                return .more(nil)
            }
        }
    }

    // MARK: Bytes

    /// Steps over so many bytes and says where they begin.
    private mutating func take(_ count: UInt64) throws(Stop) -> Int {
        guard count <= size - UInt64(at) else { throw .refused(.length) }
        guard count <= UInt64(bytes.count - at) else { throw .more }
        defer { at += Int(count) }
        return at
    }

    private mutating func number<Number: FixedWidthInteger & BitwiseCopyable>(_: Number.Type) throws(Stop) -> Number {
        value(Number.self, at: try take(UInt64(MemoryLayout<Number>.size)))
    }

    /// A number whose bytes were taken before.
    private func value<Number: FixedWidthInteger & BitwiseCopyable>(_: Number.Type, at start: Int) -> Number {
        Number(littleEndian: bytes.loadUnaligned(fromByteOffset: start, as: Number.self))
    }

    private mutating func name(upTo limit: UInt64, or fault: HeadFault) throws(Stop) -> String {
        let count = try number(UInt64.self)
        guard (1...limit).contains(count) else { throw .refused(fault) }
        let start = try take(count)
        // The names in these files are plain: a key has to be ASCII, and a tensor with another name is one that no family has.
        let text = bytes[start..<at]
        guard text.allSatisfy({ (0x21...0x7e).contains($0) }) else { throw .refused(fault) }
        return String(decoding: text, as: UTF8.self)
    }

    // MARK: Keys

    /// Reads all keys and answers how many tensors come behind them.
    private mutating func keys() throws(Stop) -> UInt64 {
        let magic = try take(4)
        guard bytes[magic..<at].elementsEqual("GGUF".utf8) else { throw .refused(.magic) }
        guard try number(UInt32.self) == 3 else { throw .refused(.version) }
        let tensors = try number(UInt64.self)
        guard (1...HeadLimit.tensors).contains(tensors) else { throw .refused(.tensorCount) }
        let count = try number(UInt64.self)
        guard (1...HeadLimit.keys).contains(count) else { throw .refused(.keyCount) }
        for _ in 0..<count {
            let name = try name(upTo: HeadLimit.keyName, or: .keyName)
            guard places[name] == nil else { throw .refused(.keyTwice) }
            places[name] = try value(of: name)
        }
        return tensors
    }

    private mutating func value(of name: String) throws(Stop) -> Place {
        let kind = try kind()
        if let width = kind.width { return Place(kind: kind, start: try take(width), count: 1) }
        if kind == .text {
            let count = try number(UInt64.self)
            let isTemplate = name == "tokenizer.chat_template" || name.hasPrefix("tokenizer.chat_template.")
            guard !isTemplate || count <= HeadLimit.template else { throw .refused(.template) }
            return Place(kind: kind, start: try take(count), count: count)
        }
        let element = try self.kind()
        guard element != .list else { throw .refused(.listInList) }
        let count = try number(UInt64.self)
        if name == "tokenizer.ggml.tokens" {
            guard element == .text, (1...HeadLimit.words).contains(count) else { throw .refused(.words) }
        }
        let start = at
        if let width = element.width {
            let (length, isTooLong) = count.multipliedReportingOverflow(by: width)
            guard !isTooLong else { throw .refused(.length) }
            _ = try take(length)
        } else {
            guard count <= HeadLimit.allWords - words else { throw .refused(.words) }
            words += count
            for _ in 0..<count { _ = try take(try number(UInt64.self)) }
        }
        return Place(kind: element, isList: true, start: start, count: count)
    }

    private mutating func kind() throws(Stop) -> Kind {
        guard let kind = Kind(rawValue: try number(UInt32.self)) else { throw .refused(.valueKind) }
        return kind
    }

    // MARK: What the keys say

    private func head(isComplete: Bool) throws(Stop) -> ModelHead {
        if let place = places["split.count"] {
            guard place.kind == .u16, !place.isList else { throw .refused(.valueKind) }
            guard value(UInt16.self, at: place.start) <= 1 else { throw .refused(.part) }
        }
        let family = try word("general.architecture")
        let type = try word("general.type")
        var numbers: [HeadKey: HeadNumber] = [:]
        if let family {
            for key in HeadKey.allCases {
                if let place = places["\(family).\(key.rawValue)"] { numbers[key] = try number(of: key, place) }
            }
            try check("\(family).rope.scaling.type", isOneOf: ["none", "linear", "yarn", "longrope"], or: .ropeScaling)
            try check("\(family).classifier.activation", isOneOf: ["gelu", "relu", "silu", "tanh"], or: .classifier)
        }
        if isComplete { try checkExpertGroups(numbers) }
        if let layers = numbers[.layers] {
            guard case .one(let count) = layers, (1...HeadLimit.layers).contains(count) else { throw .refused(.layers) }
            for (key, number) in numbers {
                if case .each(let list) = number, UInt64(list.count) != count { throw .refused(.list(key)) }
            }
            // One of the asserts that are named further down.
            if case .one(let drafts) = numbers[.draftLayers], drafts > count { throw .refused(.value(.draftLayers)) }
        }
        try checkWordList()
        _ = try alignment()
        let hasWords = places["tokenizer.ggml.tokens"] != nil
        return ModelHead(family: family, type: type, isComplete: isComplete, hasWords: hasWords, numbers: numbers)
    }

    private func word(_ name: String) throws(Stop) -> String? {
        guard let place = places[name] else { return nil }
        guard place.kind == .text, !place.isList, place.count <= HeadLimit.word else { throw .refused(.valueKind) }
        return String(decoding: bytes[place.start..<place.start + Int(place.count)], as: UTF8.self)
    }

    private func number(of key: HeadKey, _ place: Place) throws(Stop) -> HeadNumber {
        guard place.isList else { return .one(try number(of: key, place, 0)) }
        guard key.isPerLayer, place.kind != .text else { throw .refused(.value(key)) }
        guard (1...HeadLimit.layers).contains(place.count) else { throw .refused(.list(key)) }
        var list: [UInt64] = []
        for index in 0..<Int(place.count) { list.append(try number(of: key, place, index)) }
        return .each(list)
    }

    /// The engine does not load a file that has the right number in another kind than it asks for (`get_key` and `get_key_or_arr` in
    /// src/llama-model-loader.cpp): 32 bits without a sign for one number, and a yes or a no for `attention.causal`. A list for the
    /// layers may have signs too, or be made of yes and no.
    private func number(of key: HeadKey, _ place: Place, _ index: Int) throws(Stop) -> UInt64 {
        let start = place.start + index * Int(place.kind.width ?? 0)
        let number: UInt64? =
            switch place.kind {
            case .u32 where key != .causal: UInt64(value(UInt32.self, at: start))
            case .i32 where place.isList: UInt64(exactly: value(Int32.self, at: start))
            case .flag where place.isList || key == .causal: value(UInt8.self, at: start) == 0 ? 0 : 1
            default: nil
            }
        guard let number else { throw .refused(.value(key)) }
        return number
    }

    // The engine asserts some things about every model in `load_hparams` of src/llama-model.cpp and in the load of its words in
    // src/llama-vocab.cpp. An assert does not refuse the file, it ends the whole app, so such a file must not get that far. Many
    // families assert more in code of their own, and that is not checked here.

    private func check(_ name: String, isOneOf known: Set<String>, or fault: HeadFault) throws(Stop) {
        if let word = try word(name), !known.contains(word) { throw .refused(fault) }
    }

    /// Experts may stand in groups of the same size, and then some of the groups answer and not all.
    private func checkExpertGroups(_ numbers: [HeadKey: HeadNumber]) throws(Stop) {
        func one(_ key: HeadKey) -> UInt64 { if case .one(let number) = numbers[key] { number } else { 0 } }
        let (experts, groups) = (one(.expertCount), one(.expertGroups))
        guard groups > 0 else { return }
        guard groups < experts, groups == 1 || (experts.isMultiple(of: groups) && (1..<groups).contains(one(.expertGroupsUsed))) else {
            throw .refused(.value(.expertGroups))
        }
    }

    /// The engine takes a word as a text of C, which ends at the first zero, and calls an empty one by its number. The set has two
    /// addresses for each word and no copy of it: 8 MB for the longest list that we met, and 32 MB for the longest that may come.
    private func checkThatNoWordIsTwice(_ list: Place) throws(Stop) {
        var seen = Set<Word>(minimumCapacity: Int(list.count))
        var empty: [Int] = []
        var next = list.start
        for index in 0..<Int(list.count) {
            let start = next + 8
            next = start + Int(value(UInt64.self, at: next))
            let word = UnsafeRawBufferPointer(rebasing: bytes[start..<next].prefix { $0 != 0 })
            if word.isEmpty {
                empty.append(index)
            } else if !seen.insert(Word(bytes: word)).inserted {
                throw .refused(.wordTwice)
            }
        }
        for index in empty {
            let isThere = Array("[EMPTY_\(index)]".utf8).withUnsafeBytes { seen.contains(Word(bytes: $0)) }
            if isThere { throw .refused(.wordTwice) }
        }
    }

    private func checkWordList() throws(Stop) {
        guard let words = places["tokenizer.ggml.tokens"] else { return }
        guard words.isList else { throw .refused(.words) }
        try checkThatNoWordIsTwice(words)
        // The engine takes one number of each of these lists for every word, and only in these kinds.
        for (name, kinds) in [("tokenizer.ggml.scores", [Kind.f32, .i32]), ("tokenizer.ggml.token_type", [.i32])] {
            guard let list = places[name] else { continue }
            guard list.isList, kinds.contains(list.kind), (words.count...HeadLimit.words).contains(list.count) else {
                throw .refused(.words)
            }
        }
        // This is one of the asserts too: a word with the type 6 stands for one byte, and here the engine cannot say which.
        if try word("tokenizer.ggml.model") == "bert", let types = places["tokenizer.ggml.token_type"] {
            for index in 0..<Int(words.count) where value(Int32.self, at: types.start + index * 4) == 6 { throw .refused(.words) }
        }
    }

    private func alignment() throws(Stop) -> UInt64 {
        guard let place = places["general.alignment"] else { return 32 }
        guard place.kind == .u32, !place.isList else { throw .refused(.alignment) }
        let alignment = UInt64(value(UInt32.self, at: place.start))
        guard HeadLimit.alignment.contains(alignment), alignment.nonzeroBitCount == 1 else { throw .refused(.alignment) }
        return alignment
    }

    // MARK: Tensors

    /// Each lies where the one before it ends, rounded up, as `ggml/src/gguf.cpp` wants it: so none of them lies on another one
    /// or beyond the file. That needs the size of the file and not its weights.
    private mutating func tensors(_ count: UInt64) throws(Stop) {
        let alignment = try alignment()
        var names = Set<String>()
        var next: UInt64 = 0
        var end: UInt64 = 0
        for _ in 0..<count {
            guard names.insert(try name(upTo: HeadLimit.tensorName, or: .tensorName)).inserted else { throw .refused(.tensorTwice) }
            let length = try tensor()
            guard try number(UInt64.self) == next else { throw .refused(.tensorPlace) }
            guard let last = next.plus(length), let padded = last.rounded(upTo: alignment) else { throw .refused(.tensorPlace) }
            (end, next) = (last, padded)
        }
        guard let first = UInt64(at).rounded(upTo: alignment), let last = first.plus(end), last <= size else {
            throw .refused(.tensorPlace)
        }
    }

    /// How many bytes the weights of the next tensor have.
    private mutating func tensor() throws(Stop) -> UInt64 {
        let dimensions = try number(UInt32.self)
        guard (1...4).contains(dimensions) else { throw .refused(.tensorShape) }
        let row = try number(UInt64.self)
        var all = row
        for _ in 1..<dimensions {
            guard let more = all.times(try number(UInt64.self)) else { throw .refused(.tensorShape) }
            all = more
        }
        guard let block = TensorBlock.kinds[try number(UInt32.self)] else { throw .refused(.tensorKind) }
        // The engine counts the numbers of a tensor with a sign.
        guard all > 0, all <= UInt64(Int64.max), row.isMultiple(of: block.numbers), let length = (all / block.numbers).times(block.bytes)
        else { throw .refused(.tensorShape) }
        return length
    }
}

/// A word where it lies in the file.
private struct Word: Hashable {
    let bytes: UnsafeRawBufferPointer

    static func == (one: Word, other: Word) -> Bool {
        one.bytes.count == other.bytes.count && memcmp(one.bytes.baseAddress, other.bytes.baseAddress, one.bytes.count) == 0
    }

    func hash(into hasher: inout Hasher) { hasher.combine(bytes: bytes) }
}

/// The weights are kept in blocks: so many numbers in so many bytes.
private struct TensorBlock {
    let numbers: UInt64
    let bytes: UInt64

    init(_ numbers: UInt64, _ bytes: UInt64) { (self.numbers, self.bytes) = (numbers, bytes) }

    /// By the number in the file: `ggml_type` in ggml/include/ggml.h, with the blocks of ggml/src/ggml-common.h. The numbers that
    /// are missing are those that the engine gave up.
    static let kinds: [UInt32: TensorBlock] = [
        // F32, F16, BF16, F8_E4M3, F64, and the whole numbers I8 to I64.
        0: .init(1, 4), 1: .init(1, 2), 30: .init(1, 2), 43: .init(1, 1), 28: .init(1, 8),
        24: .init(1, 1), 25: .init(1, 2), 26: .init(1, 4), 27: .init(1, 8),
        // Q4_0, Q4_1, Q5_0, Q5_1, Q8_0, Q8_1.
        2: .init(32, 18), 3: .init(32, 20), 6: .init(32, 22), 7: .init(32, 24), 8: .init(32, 34), 9: .init(32, 36),
        // Q2_K to Q6_K, and Q8_K.
        10: .init(256, 84), 11: .init(256, 110), 12: .init(256, 144), 13: .init(256, 176), 14: .init(256, 210), 15: .init(256, 292),
        // IQ1_S, IQ1_M, IQ2_XXS, IQ2_XS, IQ2_S, IQ3_XXS, IQ3_S, IQ4_NL, IQ4_XS.
        19: .init(256, 50), 29: .init(256, 56), 16: .init(256, 66), 17: .init(256, 74), 22: .init(256, 82),
        18: .init(256, 98), 21: .init(256, 110), 20: .init(32, 18), 23: .init(256, 136),
        // TQ1_0, TQ2_0, PTQ1_0, Q1_0, Q2_0, MXFP4, NVFP4.
        34: .init(256, 54), 35: .init(256, 66), 143: .init(128, 28), 41: .init(128, 18), 42: .init(64, 18),
        39: .init(32, 17), 40: .init(64, 36),
    ]
}

extension UInt64 {
    fileprivate func plus(_ other: UInt64) -> UInt64? {
        let (sum, isTooLarge) = addingReportingOverflow(other)
        return isTooLarge ? nil : sum
    }

    fileprivate func times(_ other: UInt64) -> UInt64? {
        let (product, isTooLarge) = multipliedReportingOverflow(by: other)
        return isTooLarge ? nil : product
    }

    /// Up to the next multiple of a power of two.
    fileprivate func rounded(upTo step: UInt64) -> UInt64? { plus(step - 1).map { $0 & ~(step - 1) } }
}
