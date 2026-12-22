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
/// or an empty piece that somebody put in between. Here each is a piece, which does not open and so ends the stream.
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

    /// Whether a piece has begun and is not all here: the phone gives it more time than the wait for the next one. Asked once
    /// `next` gave nil.
    var isInsidePiece: Bool { start < bytes.count }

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

/// Opens what follows the first event of a stream, one piece after the other. Only what comes out of here may go to `SSEParser`.
struct StreamOpener: Sendable, KeptFromLogs {
    /// Gone after the first piece that did not open: one was left out, repeated, moved or made by somebody else.
    private var keys: SealKeys?
    private var index: UInt64 = 0

    /// Nil when a field is not of its form or the status is not 200.
    init?(_ exchange: SealExchange, _ stream: AnswerFields) {
        guard stream.status == 200, let keys = exchange.keys(stream.sealText) else { return nil }
        self.keys = keys
    }

    /// The text of the next event with its empty line. Nil ends the stream, and nothing opens any more.
    mutating func open(_ piece: Data) -> Data? {
        guard let sealed = Self.sealed(in: piece), let event = keys?.open(sealed, at: index) else {
            keys = nil
            return nil
        }
        index += 1
        return event
    }

    private static func sealed(in piece: Data) -> Data? {
        let (before, behind) = ("data: ".utf8, "\n\n".utf8)
        guard piece.count > before.count + behind.count, piece.starts(with: before), piece.suffix(behind.count).elementsEqual(behind)
        else { return nil }
        return decoded(piece.dropFirst(before.count).dropLast(behind.count))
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
