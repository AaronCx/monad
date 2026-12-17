import Foundation

/// One event of a `text/event-stream`.
public struct ServerSentEvent: Equatable, Sendable {
    public var id: String?
    public var name: String
    public var data: String

    public init(id: String? = nil, name: String = "message", data: String) {
        self.id = id
        self.name = name
        self.data = data
    }
}

/// Reads a `text/event-stream` as the HTML standard describes it, from bytes that can be cut anywhere, also inside a
/// character or between the two halves of a line end. It holds one event at a time and refuses one that never ends.
public struct SSEParser: Sendable {
    public enum Failure: Error, Equatable { case tooLong }

    /// More than any event of monad's log, whose largest is a prompt with a picture.
    public static let defaultLimit = 32 * 1024 * 1024

    private let limit: Int
    private var line: [UInt8] = []
    private var skipLineFeed = false
    private var atStart = true
    private var id: String?
    private var name = ""
    private var data: [UInt8] = []
    private var hasData = false

    public init(limit: Int = SSEParser.defaultLimit) {
        self.limit = limit
    }

    /// Takes the next bytes and gives the events they complete. A comment line completes none.
    public mutating func feed(_ bytes: some Sequence<UInt8>) throws(Failure) -> [ServerSentEvent] {
        var events: [ServerSentEvent] = []
        for byte in bytes {
            if skipLineFeed {
                skipLineFeed = false
                if byte == 0x0A { continue }
            }
            switch byte {
            case 0x0D:
                skipLineFeed = true
                endLine(into: &events)
            case 0x0A:
                endLine(into: &events)
            default:
                line.append(byte)
                if line.count + data.count > limit { throw .tooLong }
            }
        }
        return events
    }

    private mutating func endLine(into events: inout [ServerSentEvent]) {
        defer { line.removeAll(keepingCapacity: true) }
        if atStart {
            atStart = false
            if line.starts(with: [0xEF, 0xBB, 0xBF]) { line.removeFirst(3) }
        }
        if line.isEmpty {
            if hasData {
                events.append(ServerSentEvent(id: id, name: name.isEmpty ? "message" : name, data: text(data)))
            }
            name = ""
            data.removeAll(keepingCapacity: data.capacity < 1 << 20)
            hasData = false
            return
        }
        let colon = line.firstIndex(of: 0x3A)
        if colon == line.startIndex { return }
        let field = text(line[..<(colon ?? line.endIndex)])
        var value = colon.map { line[line.index(after: $0)...] } ?? []
        if value.first == 0x20 { value = value.dropFirst() }
        switch field {
        case "data":
            if hasData { data.append(0x0A) }
            data.append(contentsOf: value)
            hasData = true
        case "event":
            name = text(value)
        case "id" where !value.contains(0):
            // Stays for the events after it, as the standard says.
            id = text(value)
        default:
            break
        }
    }

    private func text(_ bytes: some Collection<UInt8>) -> String {
        String(decoding: bytes, as: UTF8.self)
    }
}
