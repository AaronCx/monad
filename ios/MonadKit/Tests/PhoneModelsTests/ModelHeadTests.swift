import Foundation
import Testing

@testable import PhoneModels

@Suite struct ModelHeadTests {
    private let small = HeadWriter()

    @Test func aWholeFileIsReadByTheNamesOfItsKeys() throws {
        let head = try #require(small.head)
        #expect(head.family == "llama" && head.type == "model" && head.isComplete)
        #expect(head.numbers[.layers] == .one(2) && head.numbers[.context] == .one(32_768))
        #expect(head.numbers[.memoryHeads] == .each([2, 2]))
        #expect(head.numbers[.window] == nil)
    }

    @Test func theKeysComeInAnyOrder() {
        var turned = small
        turned.keys.reverse()
        #expect(turned.head != nil && turned.head == small.head)
    }

    @Test func aKeyOfAnotherFamilyIsNotTheModelsOwn() {
        #expect(small.with("gemma4.attention.sliding_window", .u32(512)).head?.numbers[.window] == nil)
    }

    // The range request before a download brings the first 128 KiB, and the word list alone is longer.
    @Test func aBeginningSaysWhatItHasUntilTheWordListCutsIt() throws {
        let tokens = "tokenizer.ggml.tokens"
        // The list comes last here, because nothing can stand behind the place where the bytes end.
        let cut = small.without(tokens).with(tokens, .cutWords(248_320)).top
        guard case .more(let found) = ModelHead.read(cut, fileSize: 2_740_937_888) else { return #expect(Bool(false)) }
        let head = try #require(found)
        #expect(head.family == "llama" && !head.isComplete)
        #expect(head.numbers[.context] == .one(32_768))
        #expect(head.numbers[.memoryHeads] == .each([2, 2]))
    }

    @Test func everyBeginningOfARightFileAsksForMore() {
        let file = small.file
        let end = small.top.count + 8 + "token_embd.weight".utf8.count + 4 + 2 * 8 + 4 + 8
        for count in 0..<end {
            guard case .more = ModelHead.read(file.prefix(count), fileSize: UInt64(file.count)) else {
                Issue.record("\(count) bytes are a beginning of a right file")
                return
            }
        }
        // From here on every key and every tensor is known. That the weights are still to come changes nothing about them.
        for count in end...file.count {
            #expect(ModelHead.read(file.prefix(count), fileSize: UInt64(file.count)) == small.reading)
        }
    }

    @Test func aPieceOfLargerBytesIsReadFromItsOwnStart() {
        let file = small.file
        let piece = (Data("before".utf8) + file).dropFirst(6)
        #expect(piece.startIndex == 6)
        #expect(ModelHead.read(piece, fileSize: UInt64(file.count)) == small.reading)
    }

    // A file that ends too early is no beginning any more: nothing comes after it.
    @Test func aWholeFileThatEndsTooEarlyIsRefused() {
        let file = small.file
        for count in [0, 3, 4, 23, 24, 60, small.top.count - 1, small.top.count, file.count - 32] {
            let fault: HeadFault = count == file.count - 32 ? .tensorPlace : .length
            #expect(ModelHead.read(file.prefix(count), fileSize: UInt64(count)) == .refused(fault))
        }
        #expect(ModelHead.read(file, fileSize: UInt64(file.count - 1)) == .refused(.size))
    }

    @Test func whatIsNoGGUFOfVersionThreeIsRefused() {
        var other = small
        other.magic = Array("GGML".utf8)
        #expect(other.fault == .magic)
        for version: UInt32 in [0, 1, 2, 4, 0x0300_0000] {
            other = small
            other.version = version
            #expect(other.fault == .version)
        }
        #expect(ModelHead.read(Data("<!doctype html><html><head>".utf8), fileSize: 27) == .refused(.magic))
    }

    @Test func tooManyKeysOrTensorsAreRefusedBeforeTheyAreRead() {
        var other = small
        for count: UInt64 in [0, 4_097, .max] {
            other.keyCount = count
            #expect(other.fault == .keyCount)
        }
        other = small
        for count: UInt64 in [0, 100_001, .max] {
            other.tensorCount = count
            #expect(other.fault == .tensorCount)
        }
    }

    @Test func aKeyHasANameAndHasItOnce() {
        #expect(small.with("", .u32(1)).fault == .keyName)
        #expect(small.with("general.näme", .u32(1)).fault == .keyName)
        #expect(small.with("general.na\u{0}me", .u32(1)).fault == .keyName)
        #expect(small.with(String(repeating: "a", count: 257), .u32(1)).fault == .keyName)
        #expect(small.with(String(repeating: "a", count: 256), .u32(1)).head != nil)
        var other = small
        other.keys.append(("llama.block_count", .u32(2)))
        #expect(other.fault == .keyTwice)
    }

    @Test func onlyKnownKindsOfValuesAreRead() {
        for kind: UInt32 in [13, 14, 255, .max] {
            #expect(small.with("general.odd", .raw(kind, [0, 0, 0, 0])).fault == .valueKind)
            #expect(small.with("general.odd", .raw(9, bytes(kind) + bytes(UInt64(1)) + [0, 0, 0, 0])).fault == .valueKind)
        }
        #expect(small.with("general.odd", .raw(9, bytes(UInt32(9)) + bytes(UInt64(1)) + [0, 0, 0, 0])).fault == .listInList)
        // Every kind that there is, one by one and in a list.
        for (kind, width) in [(0, 1), (1, 1), (2, 2), (3, 2), (4, 4), (5, 4), (6, 4), (7, 1), (10, 8), (11, 8), (12, 8)] {
            let value = [UInt8](repeating: 0, count: width)
            #expect(small.with("general.odd", .raw(UInt32(kind), value)).head != nil)
            #expect(small.with("general.odd", .raw(9, bytes(UInt32(kind)) + bytes(UInt64(3)) + value + value + value)).head != nil)
        }
    }

    @Test func aLengthThatLeavesTheFileIsRefused() {
        for count: UInt64 in [1_000_000, 1 << 32, 1 << 61, 1 << 62, .max] {
            #expect(small.with("general.odd", .raw(8, bytes(count))).fault == .length)
            for kind: UInt32 in [0, 2, 5, 12] {
                #expect(small.with("general.odd", .raw(9, bytes(kind) + bytes(count))).fault == .length)
            }
        }
        // A list of words costs time for each, so it is counted before it is read.
        #expect(small.with("general.odd", .raw(9, bytes(UInt32(8)) + bytes(UInt64(8_388_609)))).fault == .words)
        #expect(small.with("general.odd", .raw(9, bytes(UInt32(8)) + bytes(UInt64(1_000)))).fault == .length)
    }

    // The same lengths in a beginning: what still fits the file may come, and what does not will never come.
    @Test func aBeginningKnowsTheSizeOfItsFile() {
        let longer = small.with("general.odd", .raw(8, bytes(UInt64(1_000_000)))).top
        guard case .more = ModelHead.read(longer, fileSize: 2_000_000) else { return #expect(Bool(false)) }
        #expect(ModelHead.read(longer, fileSize: 1_000_000) == .refused(.length))
    }

    // Below 32 the engine ends the whole app: it wants the weights in memory at a multiple of that.
    @Test func theDistanceOfTheWeightsIsAPowerOfTwoBetweenTwoLimits() {
        for alignment: UInt32 in [0, 1, 2, 4, 8, 16, 33, 48, 131_072, .max] {
            #expect(small.with("general.alignment", .u32(alignment)).fault == .alignment, "\(alignment)")
        }
        #expect(small.with("general.alignment", .u64(32)).fault == .alignment)
        for alignment: UInt32 in [32, 64, 65_536] {
            var other = small.with("general.alignment", .u32(alignment))
            other.alignment = Int(alignment)
            #expect(other.head != nil)
        }
    }

    @Test func aModelHasOneTo512Layers() {
        for count: UInt32 in [0, 513, .max] {
            #expect(small.with("llama.block_count", .u32(count)).without("llama.attention.head_count_kv").fault == .layers)
        }
        for count: UInt32 in [1, 512] {
            #expect(small.with("llama.block_count", .u32(count)).without("llama.attention.head_count_kv").head != nil)
        }
    }

    @Test(arguments: [HeadKey.heads, .memoryHeads, .forward, .windowPattern, .stateLayers, .experts, .expertForward])
    func aListWithAValueForEachLayerHasOneForEachLayer(key: HeadKey) {
        let name = "llama.\(key.rawValue)"
        #expect(small.with(name, .i32s([1, 2])).head?.numbers[key] == .each([1, 2]))
        #expect(small.with(name, .u32s([1, 2])).head?.numbers[key] == .each([1, 2]))
        #expect(small.with(name, .flags([true, false])).head?.numbers[key] == .each([1, 0]))
        // Whatever stands in a yes is a yes.
        #expect(small.with(name, .raw(9, bytes(UInt32(7)) + bytes(UInt64(2)) + [7, 0])).head?.numbers[key] == .each([1, 0]))
        for list: [Int32] in [[], [1], [1, 2, 3], Array(repeating: 1, count: 1_000)] {
            #expect(small.with(name, .i32s(list)).fault == .list(key))
        }
        for list: HeadWriter.Value in [.words(["a", "b"]), .f32s([1, 2]), .i32s([1, -1])] {
            #expect(small.with(name, list).fault == .value(key))
        }
        // The right numbers in the wrong kind: u8, i8, u16, i16, u64 and i64.
        for (kind, width) in [(0, 1), (1, 1), (2, 2), (3, 2), (10, 8), (11, 8)] {
            let one = [1] + [UInt8](repeating: 0, count: width - 1)
            #expect(small.with(name, .raw(9, bytes(UInt32(kind)) + bytes(UInt64(2)) + one + one)).fault == .value(key), "kind \(kind)")
        }
    }

    // The engine does not load a file with the right number in another kind, and somebody would have fetched it for nothing.
    @Test func aNumberComesInTheOneKindThatTheEngineTakes() {
        let context = "llama.context_length"
        #expect(small.with(context, .u32(4_096)).head?.numbers[.context] == .one(4_096))
        for value: HeadWriter.Value in [
            .u8(64), .raw(1, [64]), .u16(4_096), .raw(3, [0, 16]), .i32(4_096), .u64(4_096), .raw(11, bytes(Int64(4_096))), .flag(true),
            .f32(4_096), .text("4096"), .u32s([4_096, 4_096]),
        ] {
            #expect(small.with(context, value).fault == .value(.context))
        }
        // One number for all layers is a number like any other.
        #expect(small.with("llama.attention.head_count_kv", .u32(2)).head?.numbers[.memoryHeads] == .one(2))
        for value: HeadWriter.Value in [.i32(2), .u64(2), .flag(true)] {
            #expect(small.with("llama.attention.head_count_kv", value).fault == .value(.memoryHeads))
        }
        #expect(small.with("llama.attention.causal", .flag(false)).head?.numbers[.causal] == .one(0))
        #expect(small.with("llama.attention.causal", .u32(0)).fault == .value(.causal))
        #expect(small.with("general.architecture", .u32(1)).fault == .valueKind)
        #expect(small.with("general.type", .u32(1)).fault == .valueKind)
    }

    @Test func theWordListHasASaneSize() {
        let tokens = "tokenizer.ggml.tokens"
        #expect(small.with(tokens, .words([])).fault == .words)
        #expect(small.with(tokens, .u32s([1, 2])).fault == .words)
        #expect(small.with(tokens, .cutWords(1_048_577)).fault == .words)
        // The engine takes a number for each word, so a list of numbers that is shorter is one it would read past.
        #expect(small.with("tokenizer.ggml.scores", .f32s([0])).fault == .words)
        #expect(small.with("tokenizer.ggml.token_type", .i32s([1])).fault == .words)
        #expect(small.with("tokenizer.ggml.token_type", .i32s([1, 1])).head != nil)
        // And it takes them in these kinds alone.
        #expect(small.with("tokenizer.ggml.scores", .i32s([0, 0])).head != nil)
        for scores: HeadWriter.Value in [.u32s([0, 0]), .flags([true, true]), .f32(0), .words(["0", "0"])] {
            #expect(small.with("tokenizer.ggml.scores", scores).fault == .words)
        }
        for types: HeadWriter.Value in [.u32s([1, 1]), .f32s([1, 1]), .i32(1)] {
            #expect(small.with("tokenizer.ggml.token_type", types).fault == .words)
        }
    }

    // A word that stands for one byte has a 6 as its type. Where texts are split as for bert the engine cannot say which byte that is,
    // and ends the whole app.
    @Test func bertHasNoWordsForSingleBytes() {
        func reading(_ split: String, _ types: [Int32]) -> HeadWriter {
            small.with("tokenizer.ggml.model", .text(split)).with("tokenizer.ggml.token_type", .i32s(types))
        }
        #expect(reading("bert", [1, 6]).fault == .words)
        #expect(reading("bert", [6, 1]).fault == .words)
        #expect(reading("bert", [1, 3]).head != nil)
        #expect(reading("llama", [1, 6]).head != nil)
        // Of a type without a word the engine never hears.
        #expect(reading("bert", [1, 1, 6]).head != nil)
    }

    // The size of a part is not that of the model, and the engine would look for the other parts next to it. The later ones have no
    // family at all.
    @Test func onePartOfSeveralIsRefusedByWhatItSaysItself() {
        for count: UInt16 in [2, 3, .max] {
            #expect(small.with("split.count", .u16(count)).fault == .part)
            #expect(small.with("split.count", .u16(count)).without("general.architecture").fault == .part)
        }
        // A file that was joined again has a 0 there.
        for count: UInt16 in [0, 1] { #expect(small.with("split.count", .u16(count)).head != nil) }
        #expect(small.with("split.count", .u32(1)).fault == .valueKind)
    }

    // The engine counts its words by number and by name, and ends the whole app when that is not the same.
    @Test func aWordIsInTheListOnce() {
        func reading(_ words: [String]) -> HeadWriter {
            small.with("tokenizer.ggml.tokens", .words(words)).without("tokenizer.ggml.scores")
        }
        #expect(reading(["a", "b", "a"]).fault == .wordTwice)
        // It takes them as texts of C, which end at a zero, and it calls an empty one by its number.
        #expect(reading(["a", "b", "a\u{0}c"]).fault == .wordTwice)
        #expect(reading(["a", "", "[EMPTY_1]"]).fault == .wordTwice)
        #expect(reading(["[EMPTY_1]", "\u{0}a"]).fault == .wordTwice)
        #expect(reading(["a", "b", "ab", "A", " a", "\u{e4}", "a\u{308}"]).head != nil)
        #expect(reading(["", "", "[EMPTY_2]"]).head != nil)
        // One text or one number in place of the list is nothing to walk through.
        for value: HeadWriter.Value in [.text("a b"), .text(""), .u32(2), .u64(.max)] {
            #expect(small.with("tokenizer.ggml.tokens", value).fault == .words)
        }
    }

    @Test(arguments: [
        ("rope.scaling.type", HeadFault.ropeScaling, ["none", "linear", "yarn", "longrope"]),
        ("classifier.activation", .classifier, ["gelu", "relu", "silu", "tanh"]),
    ])
    func aWordThatWouldEndTheEngineIsRefused(name: String, fault: HeadFault, known: [String]) {
        for word in known { #expect(small.with("llama.\(name)", .text(word)).head != nil) }
        for word in ["", "magic", known[1].uppercased()] { #expect(small.with("llama.\(name)", .text(word)).fault == fault) }
        #expect(small.with("llama.\(name)", .u32(1)).fault == .valueKind)
        // Of another family it is never read.
        #expect(small.with("gemma4.\(name)", .text("magic")).head != nil)
    }

    @Test func noMoreLayersDraftWordsThanThereAre() {
        for count: UInt32 in [3, .max] {
            #expect(small.with("llama.nextn_predict_layers", .u32(count)).fault == .value(.draftLayers))
        }
        for count: UInt32 in [0, 1, 2] { #expect(small.with("llama.nextn_predict_layers", .u32(count)).head != nil) }
    }

    private func experts(_ count: UInt32?, groups: UInt32?, used: UInt32?) -> HeadWriter {
        [("expert_count", count), ("expert_group_count", groups), ("expert_group_used_count", used)].reduce(small) { writer, key in
            key.1.map { writer.with("llama.\(key.0)", .u32($0)) } ?? writer
        }
    }

    @Test func groupsOfExpertsHaveToWorkOut() {
        let wrong: [(UInt32?, UInt32, UInt32?)] = [
            (nil, 1, nil), (0, 1, 1), (4, 4, 1), (4, 5, 1), (4, 3, 1), (4, 2, nil), (4, 2, 0), (4, 2, 2),
        ]
        for (count, groups, used) in wrong {
            #expect(experts(count, groups: groups, used: used).fault == .value(.expertGroups), "\(groups) groups")
        }
        let right: [(UInt32?, UInt32?, UInt32?)] = [
            (nil, 0, nil), (nil, nil, 3), (4, nil, nil), (4, 0, 0), (4, 1, nil), (4, 2, 1),
        ]
        for (count, groups, used) in right {
            #expect(experts(count, groups: groups, used: used).head != nil)
        }
        // In a beginning the number of experts may still come.
        let tokens = "tokenizer.ggml.tokens"
        let cut = experts(nil, groups: 2, used: nil).without(tokens).with(tokens, .cutWords(1_000)).top
        guard case .more(.some) = ModelHead.read(cut, fileSize: 1_000_000) else { return #expect(Bool(false)) }
    }

    @Test func aTemplateHasAtMost64KB() {
        for name in ["tokenizer.chat_template", "tokenizer.chat_template.tool_use"] {
            #expect(small.with(name, .text(String(repeating: "a", count: 65_536))).head != nil)
            #expect(small.with(name, .text(String(repeating: "a", count: 65_537))).fault == .template)
        }
        // Another text may be longer: it is never copied.
        #expect(small.with("general.description", .text(String(repeating: "a", count: 100_000))).head != nil)
    }

    @Test func aTensorHasANameAndOneToFourDimensions() {
        func one(_ shape: [UInt64], name: String = "a", kind: UInt32 = 0, size: Int = 0) -> HeadWriter {
            var other = small
            other.tensors = [.init(name: name, shape: shape, kind: kind, size: size)]
            return other
        }
        #expect(one([1, 1, 1, 1], size: 4).head != nil)
        #expect(one([]).fault == .tensorShape)
        #expect(one([1, 1, 1, 1, 1]).fault == .tensorShape)
        #expect(one([0, 4]).fault == .tensorShape)
        #expect(one([.max]).fault == .tensorShape)
        #expect(one([1 << 32, 1 << 32]).fault == .tensorShape)
        #expect(one([1 << 31, 1 << 31, 2]).fault == .tensorShape)
        #expect(one([1 << 62]).fault == .tensorShape)
        #expect(one([1 << 60]).fault == .tensorPlace)
        #expect(one([4], name: "").fault == .tensorName)
        #expect(one([4], name: String(repeating: "a", count: 64)).fault == .tensorName)
        #expect(one([4], name: String(repeating: "a", count: 63), size: 16).head != nil)
        // Kinds that the engine gave up, one that never was, and a row that is no whole number of blocks.
        for kind: UInt32 in [4, 5, 31, 32, 33, 36, 37, 38, 44, 142, 144, .max] {
            #expect(one([256], kind: kind).fault == .tensorKind)
        }
        #expect(one([33], kind: 2).fault == .tensorShape)
        #expect(one([32, 3], kind: 2, size: 54).head != nil)
    }

    // Bytes of one row, by hand from the blocks in ggml-common.h of llama.cpp v1.3.0.
    @Test(arguments: [
        (0, 1_024), (1, 512), (2, 144), (3, 160), (6, 176), (7, 192), (8, 272), (9, 288), (10, 84), (11, 110), (12, 144), (13, 176),
        (14, 210), (15, 292), (16, 66), (17, 74), (18, 98), (19, 50), (20, 144), (21, 110), (22, 82), (23, 136), (24, 256), (25, 512),
        (26, 1_024), (27, 2_048), (28, 2_048), (29, 56), (30, 512), (34, 54), (35, 66), (39, 136), (40, 144), (41, 36), (42, 72),
        (43, 256), (143, 56),
    ])
    func aRowOf256NumbersHasItsBytes(kind: UInt32, size: Int) {
        var other = small
        other.tensors = [.init(name: "a", shape: [256], kind: kind, size: size), .init(name: "b", shape: [256], kind: kind, size: size)]
        #expect(other.head != nil)
        // A file may end with the last byte of its last tensor, and not one byte before it.
        let file = other.file.dropLast((32 - size % 32) % 32)
        #expect(ModelHead.read(file, fileSize: UInt64(file.count)) == other.reading)
        #expect(ModelHead.read(file.dropLast(), fileSize: UInt64(file.count - 1)) == .refused(.tensorPlace))
    }

    @Test func everyTensorLiesWhereTheOneBeforeEnds() {
        var other = small
        let first = HeadWriter.Tensor(name: "a", shape: [3], size: 12)
        other.tensors = [first, .init(name: "b", shape: [3], size: 12)]
        #expect(other.head != nil)
        for place: UInt64 in [0, 12, 31, 64, .max, .max - 31] {
            other.tensors = [first, .init(name: "b", shape: [3], place: place, size: 12)]
            #expect(other.fault == .tensorPlace)
        }
        other.tensors = [first, first]
        #expect(other.fault == .tensorTwice)
    }

    private func bytes(_ number: some FixedWidthInteger) -> [UInt8] {
        withUnsafeBytes(of: number.littleEndian) { Array($0) }
    }
}
