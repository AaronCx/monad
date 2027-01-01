#if DEBUG
import Foundation
import Synchronization

/// A model that is not there, in the place of Apple's: it says what it is told, and keeps what it was asked. For tests, for pictures, and for looking at a
/// chat where there is no model.
///
/// As with Apple's, each piece has all of the text so far, and what has no room is cut off at the beginning. Not as there: a token is a word, and an
/// answer needs no room.
public final class FakeAnswers: PhoneAnswers {
    /// What comes for a message.
    public enum Step: Sendable {
        /// Word by word. With `thenMisses` it breaks off behind the last one.
        case says(String, thenMisses: PhoneMiss? = nil)
        /// Without a word.
        case misses(PhoneMiss)
    }

    private struct State {
        var door: PhoneDoor
        var script: @Sendable (String) -> Step
        var asked: [[PhoneSaid]] = []
        /// How many answers are under way.
        var writing = 0
        /// After how many pieces an answer waits.
        var gate: Int?
        var held: [UUID: AsyncStream<Void>.Continuation] = [:]
    }

    public let id = "apple"
    public let name = "Apple's model"
    private let room: Int?
    private let pace: Duration
    private let state: Mutex<State>

    /// `room`: how many words it holds, and nil is all. `pace`: how long it takes for a word. Tests have no time.
    public init(
        door: PhoneDoor = .open, room: Int? = nil, pace: Duration = .zero, script: @escaping @Sendable (String) -> Step = { .says("You said: \($0)") }
    ) {
        (self.room, self.pace) = (room, pace)
        state = Mutex(State(door: door, script: script))
    }

    public var door: PhoneDoor {
        get { state.withLock { $0.door } }
        set { state.withLock { $0.door = newValue } }
    }
    /// What it says to a message. A message that is asked again can get something else.
    public var script: @Sendable (String) -> Step {
        get { state.withLock { $0.script } }
        set { state.withLock { $0.script = newValue } }
    }

    /// What each call got.
    public var asked: [[PhoneSaid]] { state.withLock { $0.asked } }
    /// Whether it still writes for somebody.
    public var isWriting: Bool { state.withLock { $0.writing > 0 } }
    /// Whether an answer waits for `letGo`.
    public var isHeld: Bool { state.withLock { !$0.held.isEmpty } }

    /// Each answer waits after so many pieces, the first of which says from where on the chat is known. With 0 nothing comes at all.
    public func hold(after pieces: Int) { state.withLock { $0.gate = pieces } }

    /// Those that wait go on, and no other is held. `isHeld` is false at once, or whoever holds the next answer would take one of these for it.
    public func letGo() {
        let held = state.withLock { state in
            defer { (state.gate, state.held) = (nil, [:]) }
            return Array(state.held.values)
        }
        held.forEach { $0.finish() }
    }

    public func answer(_ turns: [PhoneSaid]) -> AsyncThrowingStream<PhonePiece, any Error> {
        let (stream, out) = AsyncThrowingStream<PhonePiece, any Error>.makeStream()
        state.withLock { state in
            state.asked.append(turns)
            state.writing += 1
        }
        let writing = Task {
            var miss: (any Error)?
            do { try await write(turns, to: out) } catch { miss = error }
            // Before whoever listens hears of the end.
            state.withLock { $0.writing -= 1 }
            out.finish(throwing: miss)
        }
        out.onTermination = { _ in writing.cancel() }
        return stream
    }

    private func write(_ turns: [PhoneSaid], to out: AsyncThrowingStream<PhonePiece, any Error>.Continuation) async throws {
        guard door == .open else { throw PhoneMiss.notReady }
        try await pass(0)
        let first = await PhoneSaid.fitting(turns, in: room ?? .max) { $0.reduce(0) { $0 + Self.tokens($1.said) + Self.tokens($1.answered ?? "") } }
        guard let first, let message = turns.last else { throw PhoneMiss.tooLong }
        out.yield(.knows(from: turns[first].turn))
        try await pass(1)
        switch script(message.said) {
        case .misses(let miss): throw miss
        case .says(let text, let miss):
            var (end, pieces) = (text.startIndex, 1)
            while end < text.endIndex {
                if pace > .zero { try await Task.sleep(for: pace) }
                end = text[end...].dropFirst().firstIndex { $0 == " " || $0 == "\n" } ?? text.endIndex
                out.yield(.text(String(text[..<end])))
                pieces += 1
                try await pass(pieces)
            }
            if let miss { throw miss }
        }
    }

    private static func tokens(_ text: String) -> Int { text.split(whereSeparator: \.isWhitespace).count }

    /// Waits where the gate is, until it opens or nobody listens any more.
    private func pass(_ pieces: Int) async throws {
        let id = UUID(), (opens, out) = AsyncStream<Void>.makeStream()
        let isHeld = state.withLock { state in
            if state.gate == pieces { state.held[id] = out }
            return state.gate == pieces
        }
        if isHeld {
            for await _ in opens {}
            state.withLock { $0.held[id] = nil }
        }
        try Task.checkCancellation()
    }
}
#endif
