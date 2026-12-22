import Foundation

/// What the phone reads at most before it gives up, in bytes.
enum ProofLimit {
    /// Of an answer's body, and of the text of one event, before they are sealed.
    static let plain = 32 * 1024 * 1024
    static let sealedAnswer = plain + SealKeys.tagLength
    /// From `data: ` to the empty line, that included.
    static let sealedEvent = 44_739_272
    /// Every stream begins with an event of exactly this length.
    static let firstEvent = 185
}

/// What the first event of a stream says. Its proof covers the text of `AnswerFields.streamProofText`.
struct StreamProof: Hashable, Sendable, KeptFromLogs {
    let door: String
    let answerNumber: String
    let proof: String

    /// What stands before each value, and how many characters that one has.
    static let form = [("event: proof\ndata: {\"door\":\"", 22), ("\",\"answer\":\"", 22), ("\",\"proof\":\"", 86), ("\"}\n\n", 0)]

    /// Nil for an event with any other byte in it.
    init?(_ event: Data) {
        var rest = event
        var values: [String] = []
        for (before, count) in Self.form {
            guard rest.starts(with: before.utf8) else { return nil }
            rest = rest.dropFirst(before.utf8.count)
            values.append(String(decoding: rest.prefix(count), as: UTF8.self))
            rest = rest.dropFirst(count)
        }
        guard rest.isEmpty, ProofForm.isBytes(values[0], 16), ProofForm.isBytes(values[1], 16), ProofForm.isBytes(values[2], 64) else { return nil }
        (door, answerNumber, proof) = (values[0], values[1], values[2])
    }
}

/// Cuts the bytes of a stream at every two line feeds and changes nothing in them. `SSEParser` would pass over a comment, an `id`
/// or an empty piece that somebody put in between. Here each is a piece, which does not open and so ends the stream. For
/// `StreamOpener` alone.
struct StreamSplitter: Sendable {
    /// A piece is longer than any that monadd sends.
    struct TooLong: Error, Equatable {}

    private static let end = Data([0x0A, 0x0A])

    /// What is here of the piece that has begun, and until more comes also what was given already.
    private(set) var bytes = Data()
    /// Where the next piece begins.
    private var start = 0
    /// Up to here it has no end, so nothing is looked at again with every chunk.
    private var looked = 0
    private var limit = ProofLimit.firstEvent

    /// Whether a piece behind the first event has begun and is not all here. Asked once `next` gave nil.
    var isInsidePiece: Bool { limit != ProofLimit.firstEvent && start < bytes.count }

    mutating func append(_ more: Data) {
        // Once for each chunk and not for each piece, or a chunk of many small ones would be moved over and over.
        if start > 0 {
            bytes = Data(bytes[start...])
            looked -= start
            start = 0
        }
        bytes.append(more)
    }

    /// The next piece with its empty line, the stream's first event first, or nil until more has come. Once it threw it throws
    /// again.
    mutating func next() throws(TooLong) -> Data? {
        let last = min(bytes.count, start + limit)
        guard let found = bytes.range(of: Self.end, in: max(start, looked - 1)..<last) else {
            looked = last
            if last == start + limit { throw TooLong() }
            return nil
        }
        defer {
            start = found.upperBound
            looked = start
            limit = ProofLimit.sealedEvent
        }
        return Data(bytes[start..<found.upperBound])
    }
}

/// The phone's end of one stream: the bytes go in as they come, and the texts of its events come out. Only these may go to
/// `SSEParser`. It is an object and not a value, or a copy of it would not know that the stream is over, and it is no `Sendable`, so it
/// stays in the task that reads.
final class StreamOpener: KeptFromLogs {
    /// Whoever sends is not the computer, or an event was left out, repeated, moved, changed or invented.
    struct Ended: Error, Equatable {}

    private enum State {
        /// Nobody has shown anything yet.
        case asked(SealedRequest)
        case proven(SealKeys, next: UInt64)
        case ended
    }

    private var splitter = StreamSplitter()
    private var state: State

    init(_ request: SealedRequest) { state = .asked(request) }

    /// Whether the first event was right, and nothing was wrong since.
    var isProven: Bool { if case .proven = state { true } else { false } }

    /// From where the phone counts the time that it waits: from the last byte while this is true, because a large event takes long on
    /// a slow line, and otherwise from the last event, or from the sending of the request. So it is false for all of the first event,
    /// which anybody could send byte by byte. Asked once `next` gave nil.
    var isInsidePiece: Bool { splitter.isInsidePiece }

    func append(_ more: Data) { splitter.append(more) }

    /// The text of the next event with its empty line, or nil until more has come. Once it threw it throws again, whatever comes.
    func next() throws(Ended) -> Data? {
        do {
            if case .asked(let request) = state {
                guard let first = try splitter.next() else { return nil }
                guard let keys = StreamProof(first).flatMap(request.keys(ofStream:)) else { throw Ended() }
                state = .proven(keys, next: 0)
            }
            guard case .proven(let keys, let index) = state else { throw Ended() }
            guard let piece = try splitter.next() else { return nil }
            // The splitter cut it behind its empty line.
            guard piece.starts(with: "data: ".utf8), let sealed = Self.decoded(piece.dropFirst(6).dropLast(2)),
                let event = keys.open(sealed, at: index)
            else { throw Ended() }
            state = .proven(keys, next: index + 1)
            return event
        } catch {
            state = .ended
            throw Ended()
        }
    }

    /// As `Base64URL.decode`, but without a String of it. The largest event has 44 MB, and that way took ten times as long.
    static func decoded(_ text: Data) -> Data? {
        var bytes = Data(text)
        let isRight = bytes.withUnsafeMutableBytes { bytes in
            for place in bytes.indices {
                switch bytes[place] {
                case UInt8(ascii: "-"): bytes[place] = UInt8(ascii: "+")
                case UInt8(ascii: "_"): bytes[place] = UInt8(ascii: "/")
                case UInt8(ascii: "+"), UInt8(ascii: "/"), UInt8(ascii: "="): return false
                default: break
                }
            }
            return true
        }
        guard isRight else { return nil }
        bytes.append(contentsOf: repeatElement(UInt8(ascii: "="), count: (4 - text.count % 4) % 4))
        // Foundation refuses every other character, and takes bits at the end that belong to no byte.
        guard let data = Data(base64Encoded: bytes),
            Base64URL.encode(data.suffix(data.count % 3)).utf8.elementsEqual(text.suffix(text.count % 4))
        else { return nil }
        return data
    }
}
