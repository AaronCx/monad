import Foundation

/// A model that runs on this iPhone. The chats know nothing else of it, so that another one can come.
public protocol PhoneAnswers: Sendable {
    /// What a chat keeps of it: `PhoneAnswer.model`.
    var id: String { get }
    /// For a person.
    var name: String { get }
    /// Whether it can be asked now.
    var door: PhoneDoor { get }
    /// What was said so far, the oldest first. The last one is the message to answer, and never has an answer.
    ///
    /// The stream ends when the answer is whole, and throws a `PhoneMiss` when there is no more of it. The model stops when nobody listens any more.
    func answer(_ turns: [PhoneSaid]) -> AsyncThrowingStream<PhonePiece, any Error>
}

/// Whether a model can be asked, and why not.
public enum PhoneDoor: Sendable {
    case open
    /// The person has to switch something on first.
    case off
    /// It comes, and nobody has to do anything.
    case notReady
    /// Nobody knows why.
    case unknown
    /// Not on this iPhone.
    case never
}

/// What comes of an answer.
public enum PhonePiece: Equatable, Sendable {
    /// The turn from which on the model knows the chat: what is before it had no room.
    case knows(from: Int)
    /// All of it so far.
    case text(String)
}

/// Why no more of an answer comes.
public enum PhoneMiss: Error, Equatable, Sendable {
    /// The message alone is more than the model holds.
    case tooLong
    /// In the middle of the answer the model held no more.
    case full
    /// iOS does not let it answer now.
    case busy(until: Date?)
    case declined
    case language
    case notReady
    /// Anything else, in the words of iOS.
    case failed(String)
}

/// A turn as a model gets it.
public struct PhoneSaid: Equatable, Sendable {
    public var said: String
    /// Nil where no word of an answer came, and for the message that is asked now.
    public var answered: String?
    /// Its place in the chat.
    public var turn: Int

    public init(said: String, answered: String? = nil, turn: Int) { (self.said, self.answered, self.turn) = (said, answered, turn) }
}

extension PhoneSaid {
    /// What of a chat goes along when its last message is asked. That one has no answer here: where it is asked again, the old one is no part of the question.
    /// A message that a model declined, or whose language it does not know, stays out from then on, or it would have the next one refused too.
    public static func of(_ turns: [PhoneTurn]) -> [PhoneSaid] {
        turns.indices.compactMap { place -> PhoneSaid? in
            let turn = turns[place]
            guard place < turns.count - 1, let answer = turn.answer else { return PhoneSaid(said: turn.said, turn: place) }
            if answer.end == .declined || answer.end == .language { return nil }
            return PhoneSaid(said: turn.said, answered: answer.text.allSatisfy(\.isWhitespace) ? nil : answer.text, turn: place)
        }
    }

    /// For each engine, after the cut: a model wants an answer behind each message. So one without an answer is the beginning of the next one.
    public static func joined(_ turns: some Sequence<PhoneSaid>) -> [PhoneSaid] {
        turns.reduce(into: []) { all, next in
            if let last = all.last, last.answered == nil {
                all[all.count - 1] = PhoneSaid(said: "\(last.said)\n\n\(next.said)", answered: next.answered, turn: last.turn)
            } else {
                all.append(next)
            }
        }
    }

    /// The place of the first one that goes along: as much of the end as fits. Nil: not even the last one fits.
    ///
    /// `count` takes time, so it is asked seldom: for the last one, two, four and so on until that is too much, and then in the middle of what is left.
    public static func fitting(
        _ all: [PhoneSaid], in room: Int, count: (ArraySlice<PhoneSaid>) async throws -> Int
    ) async rethrows -> Int? {
        var (fits, tooMany) = (0, all.count + 1)
        while fits + 1 < tooMany {
            let some = tooMany > all.count ? min(max(1, fits * 2), all.count) : (fits + tooMany) / 2
            if try await count(all.suffix(some)) <= room { fits = some } else { tooMany = some }
        }
        return fits == 0 ? nil : all.count - fits
    }
}
