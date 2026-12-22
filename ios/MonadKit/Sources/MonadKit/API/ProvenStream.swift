import Foundation

/// What one connection of a stream says of itself, in the order in which it comes.
public enum StreamPart: Equatable, Sendable {
    /// A request goes out for it. That happens twice when the first one is refused in a way that says to ask again.
    case sent
    /// The computer that this phone knows is the one that sends it. Nothing before this says so, not the headers either.
    case proven
    /// The whole text of one event, up to its empty line.
    case event(Data)
    /// More has come of an event that is not whole yet.
    case progress
}

/// The body of one stream. It gives what the computer sealed into its place, and ends with the first thing that is something else.
///
/// It opens the events itself, so a large one keeps nobody else waiting. It takes from the line only when somebody asks for more, and
/// what waits there has a limit.
actor ProvenStream {
    private let chunks: AsyncThrowingStream<Data, any Error>
    private let opener: StreamOpener
    /// What there is of the first event, while it is not whole.
    private var beginning = Data()
    private var isProven = false
    /// Whether something came that was not looked through yet.
    private var hasMore = false

    init(_ request: SealedRequest, _ chunks: AsyncThrowingStream<Data, any Error>) {
        self.chunks = chunks
        opener = StreamOpener(request)
    }

    /// Nil at the end. An event that does not open is one too: whoever can change a stream can also cut it, so it is not worth a word.
    /// Throws what the line says when it broke, and that somebody else is there when the stream did not begin as it has to.
    func next() async throws -> StreamPart? {
        while true {
            if hasMore {
                do {
                    if let event = try opener.next() { return .event(event) }
                } catch {
                    return nil
                }
                hasMore = false
                if opener.isInsidePiece { return .progress }
            }
            var reader = chunks.makeAsyncIterator()
            guard let chunk = try await reader.next() else {
                // Whoever leaves gets an end as well, and that says nothing about the other side.
                try Task.checkCancellation()
                if isProven { return nil }
                throw Self.stranger
            }
            if isProven {
                opener.append(chunk)
                hasMore = true
            } else if try begins(with: chunk) {
                return .proven
            }
        }
    }

    /// Whether the first event is whole now. It goes to the opener by itself, or nobody could tell a stream that began well from one that
    /// did not when the piece behind it is wrong.
    private func begins(with chunk: Data) throws -> Bool {
        beginning.append(chunk)
        guard beginning.count >= ProofLimit.firstEvent else { return false }
        opener.append(beginning.prefix(ProofLimit.firstEvent))
        do {
            _ = try opener.next()
        } catch {
            throw Self.stranger
        }
        opener.append(beginning.dropFirst(ProofLimit.firstEvent))
        (beginning, isProven, hasMore) = (Data(), true, true)
        return true
    }

    /// Its headers were those of a stream, and one without its proof is an answer that nobody signed.
    private static let stranger = MachineFailure.stranger(status: 200)
}
