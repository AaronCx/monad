import Foundation

@testable import PhoneModels

/// Writes the beginning of a GGUF file, right or wrong in any place: what a test does not name is as a real file has it.
struct HeadWriter {
    enum Value {
        case u8(UInt8), u16(UInt16), u32(UInt32), i32(Int32), u64(UInt64), f32(Float), flag(Bool), text(String)
        case u32s([UInt32]), i32s([Int32]), f32s([Float]), flags([Bool]), words([String])
        /// A list that says how many it has, and then the file ends after a few of them.
        case cutWords(Int)
        /// Whatever bytes a test wants behind a kind of its own.
        case raw(UInt32, [UInt8])
    }

    struct Tensor {
        var name: String
        var shape: [UInt64]
        var kind: UInt32 = 0
        /// Where it says that it lies. Without one it lies behind the one before, as it has to.
        var place: UInt64?
        /// How many bytes it has, which the test knows better than the code it tests.
        var size = 0
    }

    var magic = Array("GGUF".utf8)
    var version: UInt32 = 3
    var keys: [(String, Value)] = []
    var tensors: [Tensor] = [Tensor(name: "token_embd.weight", shape: [4, 2], size: 32)]
    /// The numbers that the file announces. Without them it tells the truth.
    var keyCount: UInt64?
    var tensorCount: UInt64?
    var alignment = 32

    init(_ keys: [(String, Value)] = HeadWriter.small) { self.keys = keys }

    /// A model so small that nobody would want it, and right in everything.
    static let small: [(String, Value)] = [
        ("general.architecture", .text("llama")), ("general.type", .text("model")), ("llama.block_count", .u32(2)),
        ("llama.context_length", .u32(32_768)), ("llama.embedding_length", .u32(64)), ("llama.attention.head_count", .u32(4)),
        ("llama.attention.head_count_kv", .u32s([2, 2])), ("tokenizer.ggml.tokens", .words(["a", "b"])),
        ("tokenizer.ggml.scores", .f32s([0, 0])), ("tokenizer.chat_template", .text("{{ messages }}")),
    ]

    /// The same keys, one of them with another value, or one more.
    func with(_ name: String, _ value: Value) -> HeadWriter {
        var other = self
        if let at = keys.firstIndex(where: { $0.0 == name }) { other.keys[at].1 = value } else { other.keys.append((name, value)) }
        return other
    }

    func without(_ name: String) -> HeadWriter {
        var other = self
        other.keys.removeAll { $0.0 == name }
        return other
    }

    /// The keys alone.
    var top: Data {
        var bytes = Data(magic)
        bytes.add(version)
        bytes.add(tensorCount ?? UInt64(tensors.count))
        bytes.add(keyCount ?? UInt64(keys.count))
        for (name, value) in keys {
            bytes.add(name)
            bytes.add(value)
        }
        return bytes
    }

    /// The whole file, with zeros for the weights.
    var file: Data {
        var bytes = top
        var next = 0
        for tensor in tensors {
            bytes.add(tensor.name)
            bytes.add(UInt32(tensor.shape.count))
            tensor.shape.forEach { bytes.add($0) }
            bytes.add(tensor.kind)
            bytes.add(tensor.place ?? UInt64(next))
            next += padded(tensor.size)
        }
        return bytes + Data(count: padded(bytes.count) - bytes.count + next)
    }

    var reading: HeadReading {
        let file = file
        return ModelHead.read(file, fileSize: UInt64(file.count))
    }

    /// The head of this file, where it has to have one.
    var head: ModelHead? {
        if case .head(let head) = reading { head } else { nil }
    }

    var fault: HeadFault? {
        if case .refused(let fault) = reading { fault } else { nil }
    }

    private func padded(_ size: Int) -> Int { (size + alignment - 1) / alignment * alignment }
}

extension Data {
    mutating func add(_ number: some FixedWidthInteger) {
        Swift.withUnsafeBytes(of: number.littleEndian) { append(contentsOf: $0) }
    }

    mutating func add(_ text: String) {
        add(UInt64(text.utf8.count))
        append(contentsOf: text.utf8)
    }

    fileprivate mutating func add(_ value: HeadWriter.Value) {
        func list<T>(_ kind: UInt32, _ all: [T], _ one: (T) -> Void) {
            add(UInt32(9))
            add(kind)
            add(UInt64(all.count))
            all.forEach(one)
        }
        switch value {
        case .u8(let number): add(UInt32(0)); add(number)
        case .u16(let number): add(UInt32(2)); add(number)
        case .u32(let number): add(UInt32(4)); add(number)
        case .i32(let number): add(UInt32(5)); add(number)
        case .f32(let number): add(UInt32(6)); add(number.bitPattern)
        case .flag(let isOn): add(UInt32(7)); add(UInt8(isOn ? 1 : 0))
        case .text(let text): add(UInt32(8)); add(text)
        case .u64(let number): add(UInt32(10)); add(number)
        case .u32s(let all): list(4, all) { add($0) }
        case .i32s(let all): list(5, all) { add($0) }
        case .f32s(let all): list(6, all) { add($0.bitPattern) }
        case .flags(let all): list(7, all) { add(UInt8($0 ? 1 : 0)) }
        case .words(let all): list(8, all) { add($0) }
        case .cutWords(let count):
            add(UInt32(9))
            add(UInt32(8))
            add(UInt64(count))
            (0..<20).forEach { add("word \($0)") }
        case .raw(let kind, let bytes):
            add(kind)
            append(contentsOf: bytes)
        }
    }
}
