import Foundation

/// Reading JSON that Foundation refuses as a whole because of one place in it. A log holds what vendors wrote: half of an
/// emoji, which JavaScript makes whenever it cuts a string, or objects nested without end.
enum JSONText {
    /// Deeper than this nothing is kept. Foundation gives up at 512, and reading a value uses the stack for every level.
    static let deepest = 64
    /// What stands where something was left out.
    static let left = "[...]"

    /// A decoder can silently discard repeated keys, even when one uses a Unicode escape.
    /// In already decoded UTF-8 JSON each colon outside a string introduces exactly one member.
    /// No such member may disappear from a message that someone is asked to sign.
    static func keptAllFields(_ data: Data, decoded: JSONValue) -> Bool {
        func count(_ value: JSONValue) -> Int {
            switch value {
            case .object(let fields): fields.values.reduce(fields.count) { $0 + count($1) }
            case .array(let items): items.reduce(0) { $0 + count($1) }
            default: 0
            }
        }
        var quoted = false
        var escaped = false
        var fields = 0
        for byte in data {
            if byte == 0 { return false }
            if escaped { escaped = false; continue }
            switch byte {
            case UInt8(ascii: "\""): quoted.toggle()
            case UInt8(ascii: "\\") where quoted: escaped = true
            case UInt8(ascii: ":") where !quoted: fields += 1
            default: break
            }
        }
        return !quoted && fields == count(decoded)
    }

    static func read<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        // JavaScript writes whole pairs as they are, and only a half as an escape. A list would lose the item with it.
        let data = ["\\ud", "\\uD"].contains { data.range(of: Data($0.utf8)) != nil } ? mended(data) : data
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            let mended = mended(data)
            guard mended != data else { throw error }
            return try JSONDecoder().decode(type, from: mended)
        }
    }

    /// The same JSON with U+FFFD for each half of a pair, and without what is nested too deep.
    static func mended(_ data: Data) -> Data {
        var out = Data(capacity: data.count)
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            func unit(at index: Int) -> UInt16? {
                guard index + 6 <= bytes.count, bytes[index] == UInt8(ascii: "\\"), bytes[index + 1] == UInt8(ascii: "u") else { return nil }
                return UInt16(String(decoding: bytes[(index + 2)..<(index + 6)], as: UTF8.self), radix: 16)
            }
            var (at, kept, depth, isText) = (0, 0, 0, false)
            func keep(upTo end: Int) {
                if depth <= deepest, kept < end { out.append(contentsOf: bytes[kept..<end]) }
                kept = end
            }
            while at < bytes.count {
                switch bytes[at] {
                case UInt8(ascii: "\""):
                    isText.toggle()
                    at += 1
                case UInt8(ascii: "\\") where isText:
                    let first = unit(at: at)
                    if let first, UTF16.isLeadSurrogate(first), let second = unit(at: at + 6), UTF16.isTrailSurrogate(second) {
                        at += 12
                    } else if let first, UTF16.isSurrogate(first) {
                        keep(upTo: at)
                        if depth <= deepest { out.append(contentsOf: "\\uFFFD".utf8) }
                        at += 6
                        kept = at
                    } else {
                        at += 2
                    }
                case UInt8(ascii: "[") where !isText, UInt8(ascii: "{") where !isText:
                    if depth == deepest {
                        keep(upTo: at)
                        out.append(contentsOf: "\"\(left)\"".utf8)
                    }
                    depth += 1
                    at += 1
                case UInt8(ascii: "]") where !isText, UInt8(ascii: "}") where !isText:
                    if depth == deepest + 1 { kept = at + 1 }
                    depth -= 1
                    at += 1
                default:
                    at += 1
                }
            }
            keep(upTo: min(at, bytes.count))
        }
        return out
    }
}

/// A list of which each item is read by itself, so that one that cannot be read takes no other with it.
struct Lenient<Item: Decodable>: Decodable {
    var items: [Item] = []
    /// How many could not be read.
    var unreadable = 0

    private struct One: Decodable {
        var item: Item?
        init(from decoder: any Decoder) throws { item = try? Item(from: decoder) }
    }

    init(from decoder: any Decoder) throws {
        let all = try [One](from: decoder)
        items = all.compactMap(\.item)
        unreadable = all.count - items.count
    }
}
